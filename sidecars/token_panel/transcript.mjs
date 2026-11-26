import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const CODEX_TOOLS = new Set(['codex_exec', 'codex_reply', 'codex_review']);
const DIRECT_CODEX_RE = /(?:^|_)(codex_exec|codex_reply|codex_review)$/i;
export const ANCHOR_BYTES = 64;
const ACTIVE_STALE_MS = 120_000;
const RATE_LIMIT_TTL_MS = 30_000;

const rateLimitsCache = new Map(); // sessionsDir -> { cachedAt, value }

export const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

function addTok(bucket, inTok, cacheTok, outTok) {
  bucket.hasData = true;
  bucket.input += inTok ?? 0;
  bucket.cache += cacheTok ?? 0;
  bucket.output += outTok ?? 0;
}

export function safeReaddir(dir, pattern = null) {
  try {
    const entries = readdirSync(dir);
    return pattern ? entries.filter((name) => pattern.test(name)) : entries;
  } catch {
    return [];
  }
}

function unwrapJsonString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function parseToolArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

/**
 * Normalize a tool call into `{ tool, args }` when it targets a Codex CLI tool.
 * Supports both `call_mcp_tool` wrappers (with optional JSON-encoded args) and direct tool names.
 */
export function parseCodexToolCall(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const name = unwrapJsonString(tool.name);
  const args = parseToolArgs(tool.args);

  if (name === 'call_mcp_tool') {
    const serverName = unwrapJsonString(args.ServerName);
    const toolName = unwrapJsonString(args.ToolName).toLowerCase();
    if (CODEX_TOOLS.has(toolName) && (!serverName || /codex/i.test(serverName))) {
      return { tool: toolName, args: parseToolArgs(args.Arguments) };
    }
    return null;
  }

  const m = DIRECT_CODEX_RE.exec(name);
  if (m) {
    return { tool: m[1].toLowerCase(), args };
  }
  return null;
}

/**
 * Infer a default context window limit (in tokens) from a model identifier.
 */
export function inferContextLimit(model) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!m) return 1_000_000;
  if (/(?:claude|gpt|o[134](?:-|$)|codex)/.test(m)) return 200_000;
  if (/gemini[-_\s]?[234]/.test(m)) return 1_000_000;
  return 1_000_000;
}

/**
 * Extract a concise single-line user prompt summary from a USER_INPUT step.
 */
export function extractPrompt(content) {
  if (typeof content !== 'string' || !content.trim()) return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  const raw = (m ? m[1] : content.replace(/<[^>]+>/g, ' ')).trim();
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) || '';
  return firstLine.trim().slice(0, 64);
}

function freshState() {
  return {
    main: { input: 0, cache: 0, output: 0, hasData: false },
    timeline: [],
    currentTurn: null,
    firstPrompt: '',
    lastContextTokens: null,
    compactedSinceLastPlanner: false,
    lastModel: null,
    lastStepMs: 0,
    hasRunningStep: false,
    subagentIds: new Set(),
    subagentHints: new Map(),
    codexCalls: [],
    codexMisses: [],
    pendingTools: [],
    byModel: {},
  };
}

function addModelUsage(state, step, inTok, cacheTok, outTok) {
  const model = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : '未知模型';
  if (!state.byModel[model]) {
    state.byModel[model] = { input: 0, cache: 0, output: 0, hasData: false };
  }
  addTok(state.byModel[model], inTok, cacheTok, outTok);
}

export function extractJsonObject(content, fromIndex = 0) {
  if (typeof content !== 'string') return null;
  const start = content.indexOf('{', fromIndex);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < content.length; i += 1) {
    const ch = content[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(content.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function applyStep(state, step) {
  if (!step || typeof step !== 'object') return;
  const type = step.type;
  const stepMs = Date.parse(step.created_at || '');
  if (Number.isFinite(stepMs)) state.lastStepMs = stepMs;
  state.hasRunningStep = step.status === 'RUNNING';

  const inTok = num(step.input_tokens);
  const cacheTok = num(step.cache_read_tokens);
  const outTok = num(step.output_tokens);
  const hasTok = inTok !== null || cacheTok !== null || outTok !== null;

  if (type === 'USER_INPUT') {
    if (state.currentTurn) state.currentTurn.active = false;
    const prompt = extractPrompt(step.content);
    if (!state.firstPrompt && prompt) state.firstPrompt = prompt;
    const turn = {
      kind: 'turn',
      prompt,
      input: 0,
      cache: 0,
      output: 0,
      hasData: false,
      hasPlanner: false,
      active: false,
      models: new Set(),
      contextPeak: null,
      contextEnd: null,
      createdAt: step.created_at || null,
    };
    state.timeline.push(turn);
    state.currentTurn = turn;
    state.pendingTools = [];
    return;
  }

  if (type === 'PLANNER_RESPONSE') {
    const modelName = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : null;
    if (modelName) state.lastModel = modelName;

    let ctxNow = null;
    if (hasTok) {
      addTok(state.main, inTok, cacheTok, outTok);
      addModelUsage(state, step, inTok, cacheTok, outTok);
      ctxNow = (inTok ?? 0) + (cacheTok ?? 0);
      if (state.compactedSinceLastPlanner) {
        for (let i = state.timeline.length - 1; i >= 0; i -= 1) {
          if (state.timeline[i].kind === 'compact') {
            if (state.timeline[i].postContext === null) {
              state.timeline[i].postContext = ctxNow;
            }
            break;
          }
        }
      }
      state.lastContextTokens = ctxNow;
      state.compactedSinceLastPlanner = false;
    }

    const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    state.pendingTools = tcs.slice();

    if (state.currentTurn) {
      state.currentTurn.hasPlanner = true;
      state.currentTurn.active = tcs.length > 0 && !['CANCELED', 'ERROR'].includes(step.status);
      if (modelName) state.currentTurn.models.add(modelName);
      if (hasTok) {
        addTok(state.currentTurn, inTok, cacheTok, outTok);
        state.currentTurn.contextEnd = ctxNow;
        state.currentTurn.contextPeak = state.currentTurn.contextPeak === null
          ? ctxNow
          : Math.max(state.currentTurn.contextPeak, ctxNow);
      }
    }
    return;
  }

  if (hasTok) {
    addTok(state.main, inTok, cacheTok, outTok);
    addModelUsage(state, step, inTok, cacheTok, outTok);
  }

  if (type === 'CHECKPOINT') {
    if (state.currentTurn) state.currentTurn.active = false;
    state.pendingTools = [];
    state.compactedSinceLastPlanner = true;
    const total = (inTok ?? 0) + (cacheTok ?? 0) + (outTok ?? 0);
    state.timeline.push({
      kind: 'compact',
      hasData: hasTok,
      total: hasTok ? total : null,
      input: hasTok ? (inTok ?? 0) : null,
      cache: hasTok ? (cacheTok ?? 0) : null,
      output: hasTok ? (outTok ?? 0) : null,
      prevContext: state.lastContextTokens,
      postContext: null,
      createdAt: step.created_at || null,
    });
    return;
  }

  if (type === 'ERROR_MESSAGE' || step.status === 'CANCELED') {
    if (state.currentTurn) state.currentTurn.active = false;
    state.pendingTools = [];
    return;
  }

  if (type === 'GENERIC') {
    const tool = state.pendingTools.length > 0 ? state.pendingTools.shift() : null;
    if (state.currentTurn && state.pendingTools.length === 0 && step.status !== 'RUNNING') {
      state.currentTurn.active = false;
    }
    const content = typeof step.content === 'string' ? step.content : '';
    const codexCall = parseCodexToolCall(tool);

    if (codexCall) {
      const obj = extractJsonObject(content);
      const u = obj?.usage;
      let recorded = false;
      if (u && typeof u === 'object') {
        const ci = num(u.input_tokens);
        const cc = num(u.cached_input_tokens);
        const co = num(u.output_tokens);
        if (ci !== null || cc !== null || co !== null) {
          const sid = typeof obj?.session_id === 'string' && obj.session_id.trim()
            ? obj.session_id.trim()
            : null;
          state.codexCalls.push({
            tool: codexCall.tool,
            sessionId: sid,
            input: ci ?? 0,
            cached: cc ?? 0,
            output: co ?? 0,
          });
          recorded = true;
        }
      }
      if (!recorded) {
        const args = codexCall.args;
        const startMs = Date.parse(step.created_at || '');
        const completedMatch = /^Completed At:\s*(.+)$/m.exec(content);
        const endMs = completedMatch ? Date.parse(completedMatch[1].trim()) : NaN;
        const rawSid = unwrapJsonString(args.session_id);
        state.codexMisses.push({
          tool: codexCall.tool,
          sessionId: rawSid && ID_RE.test(rawSid) ? rawSid : null,
          cwd: unwrapJsonString(args.cwd),
          prompt: unwrapJsonString(args.prompt),
          startMs: Number.isFinite(startMs) ? startMs : null,
          endMs: Number.isFinite(endMs) ? endMs : null,
        });
      }
      return;
    }

    const marker = 'Created the following subagent:';
    const markerIdx = content.indexOf(marker);
    const toolName = unwrapJsonString(tool?.name);
    if (toolName === 'invoke_subagent' || markerIdx >= 0) {
      const obj = extractJsonObject(content, markerIdx >= 0 ? markerIdx + marker.length : 0);
      const cid = obj?.conversationId;
      if (typeof cid === 'string' && ID_RE.test(cid)) {
        state.subagentIds.add(cid);
        const toolArgs = parseToolArgs(tool?.args);
        const role = unwrapJsonString(toolArgs.Role);
        if (role && !state.subagentHints.has(cid)) {
          state.subagentHints.set(cid, { label: role });
        }
      }
    }
  }
}

export function readExact(fd, len, pos) {
  if (len <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

/**
 * Incremental JSONL transcript reader with LRU eviction, inode checks, and head/tail anchors.
 */
export class TranscriptStore {
  constructor(maxEntries = 32) {
    this.maxEntries = Math.max(1, maxEntries);
    this.cache = new Map(); // path -> { mtimeMs, size, ino, offset, headAnchor, tailAnchor, state }
  }

  _touch(filePath, entry) {
    this.cache.delete(filePath);
    this.cache.set(filePath, entry);
    while (this.cache.size > this.maxEntries) {
      this.cache.delete(this.cache.keys().next().value);
    }
  }

  readIncremental(filePath) {
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const st = fstatSync(fd);
      const existing = this.cache.get(filePath);
      const ino = Number(st.ino || 0);

      if (
        existing &&
        existing.ino === ino &&
        existing.mtimeMs === st.mtimeMs &&
        existing.size === st.size
      ) {
        this._touch(filePath, existing);
        return { state: existing.state, meta: { ino, size: st.size, mtimeMs: st.mtimeMs } };
      }

      let canResume = Boolean(
        existing &&
        existing.ino === ino &&
        st.size >= existing.offset &&
        existing.offset > 0,
      );
      if (canResume && existing.headAnchor.length > 0) {
        const head = readExact(fd, existing.headAnchor.length, 0);
        if (!head.equals(existing.headAnchor)) canResume = false;
      }
      if (canResume && existing.tailAnchor.length > 0) {
        const tail = readExact(fd, existing.tailAnchor.length, existing.offset - existing.tailAnchor.length);
        if (!tail.equals(existing.tailAnchor)) canResume = false;
      }

      const entry = canResume
        ? existing
        : {
            mtimeMs: 0,
            size: 0,
            ino,
            offset: 0,
            headAnchor: Buffer.alloc(0),
            tailAnchor: Buffer.alloc(0),
            state: freshState(),
          };

      const toRead = st.size - entry.offset;
      if (toRead > 0) {
        const chunk = readExact(fd, toRead, entry.offset);
        let start = 0;
        while (start < chunk.length) {
          const nl = chunk.indexOf(0x0a, start);
          if (nl >= 0) {
            const line = chunk.subarray(start, nl).toString('utf-8').trim();
            if (line) {
              try {
                applyStep(entry.state, JSON.parse(line));
              } catch {
                // Skip malformed line so one bad record never breaks stats.
              }
            }
            start = nl + 1;
          } else {
            const tailStr = chunk.subarray(start).toString('utf-8').trim();
            if (tailStr) {
              try {
                applyStep(entry.state, JSON.parse(tailStr));
                start = chunk.length;
              } catch {
                // Torn write at EOF; rewind committed offset to retry on next poll.
                break;
              }
            } else {
              start = chunk.length;
            }
          }
        }

        if (start > 0) {
          const committed = chunk.subarray(0, start);
          if (entry.headAnchor.length < ANCHOR_BYTES) {
            const combinedHead = Buffer.concat([entry.headAnchor, committed]);
            entry.headAnchor = Buffer.from(combinedHead.subarray(0, Math.min(ANCHOR_BYTES, combinedHead.length)));
          }
          if (committed.length >= ANCHOR_BYTES) {
            entry.tailAnchor = Buffer.from(committed.subarray(committed.length - ANCHOR_BYTES));
          } else {
            const combinedTail = Buffer.concat([entry.tailAnchor, committed]);
            entry.tailAnchor = Buffer.from(combinedTail.subarray(Math.max(0, combinedTail.length - ANCHOR_BYTES)));
          }
          entry.offset += start;
        }
      }

      entry.ino = ino;
      entry.mtimeMs = st.mtimeMs;
      entry.size = st.size;
      this._touch(filePath, entry);
      return { state: entry.state, meta: { ino, size: st.size, mtimeMs: st.mtimeMs } };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/**
 * Locate Antigravity app data directories containing a `brain/` folder.
 */
export function findAppDataDirs(env = process.env) {
  const dataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR && existsSync(join(env.ANTIGRAVITY_APP_DATA_DIR, 'brain'))) {
    return [env.ANTIGRAVITY_APP_DATA_DIR];
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, 'brain')));
}

/**
 * Locate the transcript file for a conversation ID, preferring compact `transcript.jsonl`.
 */
export function locateTranscript(conv, appDataDirs) {
  if (!conv || !ID_RE.test(conv)) return null;
  for (const appData of appDataDirs) {
    const convDir = join(appData, 'brain', conv);
    const compactPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(compactPath)) return { appData, convDir, transcriptPath: compactPath };
    const fullPath = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (existsSync(fullPath)) return { appData, convDir, transcriptPath: fullPath };
  }
  return null;
}

export function readSwarmMembers(convDir) {
  const membersPath = join(convDir, '.system_generated', 'swarm', 'members.json');
  if (!existsSync(membersPath)) return [];
  try {
    const data = JSON.parse(readFileSync(membersPath, 'utf-8'));
    const members = data?.members;
    if (!members || typeof members !== 'object') return [];
    const out = [];
    for (const [name, m] of Object.entries(members)) {
      if (typeof m?.conversation_id === 'string' && ID_RE.test(m.conversation_id)) {
        out.push({
          id: m.conversation_id,
          name: name || null,
          role: typeof m.role === 'string' ? m.role : null,
          model: typeof m.model === 'string' ? m.model : null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function calcHitRate(cache, uncachedInput) {
  const denom = uncachedInput + cache;
  return denom > 0 ? (cache / denom) * 100 : null;
}

export function normalizePath(p, platform = process.platform) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim().replace(/\\/g, '/');
  if (!trimmed) return '';
  const unified = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
  return platform === 'win32' || /^[a-z]:(?:\/|$)/i.test(unified)
    ? unified.toLowerCase()
    : unified;
}

function formatDateKey(ms, utc = false) {
  const d = new Date(ms);
  const y = utc ? d.getUTCFullYear() : d.getFullYear();
  const m = String((utc ? d.getUTCMonth() : d.getMonth()) + 1).padStart(2, '0');
  const day = String(utc ? d.getUTCDate() : d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

function listCodexRolloutFiles(sessionsDir, dateKeys = null) {
  const files = [];
  if (dateKeys && dateKeys.size > 0) {
    for (const key of dateKeys) {
      const dayDir = join(sessionsDir, ...key.split('/'));
      for (const name of safeReaddir(dayDir)) {
        if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
          files.push(join(dayDir, name));
        }
      }
    }
    return files;
  }

  for (const y of safeReaddir(sessionsDir, /^\d{4}$/)) {
    for (const m of safeReaddir(join(sessionsDir, y), /^\d{2}$/)) {
      for (const day of safeReaddir(join(sessionsDir, y, m), /^\d{2}$/)) {
        const dayDir = join(sessionsDir, y, m, day);
        for (const name of safeReaddir(dayDir)) {
          if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
            files.push(join(dayDir, name));
          }
        }
      }
    }
  }
  return files;
}

export function extractCodexSessionId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
    return payload.session_id.trim();
  }
  if (typeof payload.id === 'string' && payload.id.trim()) {
    return payload.id.trim();
  }
  return null;
}

function readCodexRollout(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
  let sessionId = null;
  let timestampMs = null;
  let cwd = '';
  const prompts = [];
  let lastUsage = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'session_meta' && entry.payload) {
      const sid = extractCodexSessionId(entry.payload);
      if (sid) sessionId = sid;
      const ts = Date.parse(entry.payload.timestamp || entry.timestamp || '');
      if (Number.isFinite(ts)) timestampMs = ts;
      if (typeof entry.payload.cwd === 'string') cwd = entry.payload.cwd;
    } else if (
      entry?.type === 'response_item' &&
      entry.payload?.type === 'message' &&
      entry.payload?.role === 'user' &&
      Array.isArray(entry.payload.content)
    ) {
      for (const item of entry.payload.content) {
        if (item?.type !== 'input_text' || typeof item.text !== 'string') continue;
        const text = item.text.trim();
        if (!text || text.startsWith('# AGENTS.md instructions') || text.startsWith('<environment_context>')) continue;
        prompts.push(text.replace(/\r\n/g, '\n'));
      }
    } else if (entry?.type === 'event_msg' && entry.payload?.type === 'token_count') {
      const u = entry.payload.info?.total_token_usage;
      if (u && typeof u === 'object') {
        const ci = num(u.input_tokens);
        const cc = num(u.cached_input_tokens);
        const co = num(u.output_tokens);
        if (ci !== null || cc !== null || co !== null) {
          lastUsage = { input: ci ?? 0, cached: cc ?? 0, output: co ?? 0 };
        }
      }
    }
  }
  return { sessionId, timestampMs, cwd, prompts, lastUsage };
}

function resolveCodexMisses(misses, existingCalls, env = process.env) {
  if (!misses || misses.length === 0) return [];
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const sessionsDir = join(codexHome, 'sessions');
  if (!existsSync(sessionsDir)) return [];

  const usedSessionIds = new Set(existingCalls.map((c) => c.sessionId).filter(Boolean));
  const dateKeys = new Set();
  for (const m of misses) {
    if (m.sessionId || m.startMs === null) continue;
    const end = m.endMs ?? m.startMs;
    for (let t = m.startMs - 86_400_000; t <= end + 86_400_000; t += 86_400_000) {
      dateKeys.add(formatDateKey(t, false));
      dateKeys.add(formatDateKey(t, true));
    }
  }

  const hasSidMiss = misses.some((m) => Boolean(m.sessionId));
  const allFiles = hasSidMiss ? listCodexRolloutFiles(sessionsDir, null) : [];
  const dateFiles = dateKeys.size > 0
    ? (hasSidMiss
        ? allFiles.filter((fp) => {
            const norm = fp.replace(/\\/g, '/');
            for (const key of dateKeys) {
              if (norm.includes(`/${key}/`)) return true;
            }
            return false;
          })
        : listCodexRolloutFiles(sessionsDir, dateKeys))
    : [];

  const parsedCache = new Map();
  const getParsed = (fp) => {
    if (!parsedCache.has(fp)) parsedCache.set(fp, readCodexRollout(fp));
    return parsedCache.get(fp);
  };

  const resolved = [];
  for (const miss of misses) {
    if (miss.sessionId) {
      const targetFile = allFiles.find((fp) => fp.endsWith(`-${miss.sessionId}.jsonl`));
      const data = targetFile ? getParsed(targetFile) : null;
      if (data?.lastUsage) {
        usedSessionIds.add(miss.sessionId);
        resolved.push({ tool: miss.tool, sessionId: miss.sessionId, ...data.lastUsage });
      }
      continue;
    }

    if (miss.startMs === null) continue;
    const winStart = miss.startMs - 15_000;
    const winEnd = (miss.endMs ?? miss.startMs + 1_800_000) + 15_000;
    const missCwd = normalizePath(miss.cwd);
    const missPrompt = miss.prompt.replace(/\r\n/g, '\n');

    const candidates = [];
    for (const fp of dateFiles) {
      const data = getParsed(fp);
      if (!data?.lastUsage || !data.sessionId) continue;
      if (miss.tool !== 'codex_reply' && usedSessionIds.has(data.sessionId)) continue;
      if (data.timestampMs !== null && (data.timestampMs < winStart || data.timestampMs > winEnd)) continue;
      if (missCwd && data.cwd && normalizePath(data.cwd) !== missCwd) continue;
      if (missPrompt && !data.prompts.some((p) => p === missPrompt || p.startsWith(missPrompt))) continue;
      candidates.push(data);
    }

    if (candidates.length === 1) {
      const match = candidates[0];
      usedSessionIds.add(match.sessionId);
      resolved.push({ tool: miss.tool, sessionId: match.sessionId, ...match.lastUsage });
    }
  }
  return resolved;
}

/** Clear the in-memory Codex rate-limits cache (primarily for tests). */
export function resetRateLimitsCache() {
  rateLimitsCache.clear();
}

/**
 * Read the latest Codex rate limits from recent rollout logs, cached with a TTL.
 */
export function readLatestCodexRateLimits(env = process.env, { nowMs = Date.now(), ttlMs = RATE_LIMIT_TTL_MS } = {}) {
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const sessionsDir = join(codexHome, 'sessions');

  const cached = rateLimitsCache.get(sessionsDir);
  if (cached && nowMs - cached.cachedAt < ttlMs) {
    return cached.value;
  }

  if (!existsSync(sessionsDir)) {
    rateLimitsCache.set(sessionsDir, { cachedAt: nowMs, value: null });
    return null;
  }

  const candidateFiles = [];
  let nonEmptyDays = 0;
  const years = safeReaddir(sessionsDir, /^\d{4}$/).sort().reverse();
  outer: for (const y of years) {
    const months = safeReaddir(join(sessionsDir, y), /^\d{2}$/).sort().reverse();
    for (const m of months) {
      const days = safeReaddir(join(sessionsDir, y, m), /^\d{2}$/).sort().reverse();
      for (const d of days) {
        const dayDir = join(sessionsDir, y, m, d);
        const dayFiles = safeReaddir(dayDir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
        if (dayFiles.length === 0) continue;
        nonEmptyDays += 1;
        for (const name of dayFiles) {
          const fp = join(dayDir, name);
          try {
            candidateFiles.push({ fp, mtimeMs: statSync(fp).mtimeMs });
          } catch {
            // ignore
          }
        }
        if (nonEmptyDays >= 3 && candidateFiles.length >= 6) break outer;
      }
    }
  }

  if (candidateFiles.length === 0) {
    rateLimitsCache.set(sessionsDir, { cachedAt: nowMs, value: null });
    return null;
  }
  candidateFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let best = null;
  let bestTs = -1;
  for (const { fp } of candidateFiles.slice(0, 6)) {
    let raw;
    try {
      raw = readFileSync(fp, 'utf-8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type !== 'event_msg' || entry.payload?.type !== 'token_count') continue;
      const rl = entry.payload.rate_limits;
      const primary = rl?.primary;
      const usedPct = num(primary?.used_percent);
      if (usedPct === null) continue;
      const ts = Date.parse(entry.timestamp || '');
      const tsVal = Number.isFinite(ts) ? ts : 0;
      if (tsVal >= bestTs) {
        bestTs = tsVal;
        best = {
          usedPercent: usedPct,
          resetsAt: num(primary?.resets_at),
          windowMinutes: num(primary?.window_minutes),
          planType: typeof rl?.plan_type === 'string' ? rl.plan_type : null,
          capturedAt: entry.timestamp || null,
        };
      }
    }
  }

  rateLimitsCache.set(sessionsDir, { cachedAt: nowMs, value: best });
  return best;
}

function mergeModelMap(target, src) {
  if (!src || typeof src !== 'object') return;
  for (const [model, m] of Object.entries(src)) {
    if (!target.has(model)) {
      target.set(model, { input: 0, cache: 0, output: 0 });
    }
    const acc = target.get(model);
    acc.input += m.input || 0;
    acc.cache += m.cache || 0;
    acc.output += m.output || 0;
  }
}

/**
 * Compute live token usage, model breakdown, subagent details, Codex totals, and turn timeline for a conversation.
 */
export function computeUsage(conv, store, appDataDirs, env = process.env, nowMs = Date.now()) {
  if (!conv || !ID_RE.test(conv)) {
    return { conversationId: conv || null, available: false };
  }
  const rootLoc = locateTranscript(conv, appDataDirs);
  if (!rootLoc) {
    return { conversationId: conv, available: false };
  }
  const rootRead = store.readIncremental(rootLoc.transcriptPath);
  if (!rootRead) {
    return { conversationId: conv, available: false };
  }
  const rootState = rootRead.state;

  const fileSigs = [`${rootRead.meta.ino}:${rootRead.meta.size}:${rootRead.meta.mtimeMs}`];
  const visited = new Set([conv]);
  const childMeta = new Map(); // id -> { kind, name, role, model, hint }
  const queue = [];

  const enqueueChild = (id, info) => {
    if (!id || visited.has(id)) return;
    if (!childMeta.has(id)) {
      childMeta.set(id, info);
      queue.push(id);
    } else if (info.kind === 'swarm') {
      childMeta.set(id, { ...childMeta.get(id), ...info });
    }
  };

  for (const id of rootState.subagentIds) {
    enqueueChild(id, { kind: 'subagent', hint: rootState.subagentHints.get(id)?.label || null });
  }
  for (const sm of readSwarmMembers(rootLoc.convDir)) {
    enqueueChild(sm.id, { kind: 'swarm', name: sm.name, role: sm.role, model: sm.model });
  }

  const subagentAgg = { count: 0, input: 0, cache: 0, output: 0, hasData: false };
  const subagents = [];
  const allCodexCalls = [...rootState.codexCalls];
  const allCodexMisses = [...rootState.codexMisses];
  const modelMap = new Map();
  mergeModelMap(modelMap, rootState.byModel);

  while (queue.length > 0) {
    const childId = queue.shift();
    if (!childId || visited.has(childId)) continue;
    visited.add(childId);

    const childLoc = locateTranscript(childId, appDataDirs);
    if (!childLoc) continue;
    const childRead = store.readIncremental(childLoc.transcriptPath);
    if (!childRead) continue;
    const childState = childRead.state;
    fileSigs.push(`${childRead.meta.ino}:${childRead.meta.size}:${childRead.meta.mtimeMs}`);

    subagentAgg.count += 1;
    if (childState.main.hasData) {
      addTok(subagentAgg, childState.main.input, childState.main.cache, childState.main.output);
    }

    const info = childMeta.get(childId) || { kind: 'subagent' };
    const label =
      (info.name && info.role && info.role !== 'worker' ? `${info.name} (${info.role})` : info.name) ||
      info.hint ||
      childState.firstPrompt ||
      childId.slice(0, 8);
    const childTotal = childState.main.input + childState.main.cache + childState.main.output;
    subagents.push({
      id: childId,
      label,
      kind: info.kind === 'swarm' ? 'swarm' : 'subagent',
      model: childState.lastModel || info.model || null,
      hasData: childState.main.hasData,
      input: childState.main.hasData ? childState.main.input : null,
      cache: childState.main.hasData ? childState.main.cache : null,
      output: childState.main.hasData ? childState.main.output : null,
      total: childState.main.hasData ? childTotal : null,
      hitRate: childState.main.hasData ? calcHitRate(childState.main.cache, childState.main.input) : null,
    });

    mergeModelMap(modelMap, childState.byModel);
    allCodexCalls.push(...childState.codexCalls);
    allCodexMisses.push(...childState.codexMisses);

    for (const nextId of childState.subagentIds) {
      enqueueChild(nextId, { kind: 'subagent', hint: childState.subagentHints.get(nextId)?.label || null });
    }
    for (const sm of readSwarmMembers(childLoc.convDir)) {
      enqueueChild(sm.id, { kind: 'swarm', name: sm.name, role: sm.role, model: sm.model });
    }
  }

  subagents.sort((a, b) => (b.total ?? -1) - (a.total ?? -1));

  if (allCodexMisses.length > 0) {
    allCodexCalls.push(...resolveCodexMisses(allCodexMisses, allCodexCalls, env));
  }

  const hasAnyToken = rootState.main.hasData || subagentAgg.hasData;
  const totalInput = rootState.main.input + subagentAgg.input;
  const totalCache = rootState.main.cache + subagentAgg.cache;
  const totalOutput = rootState.main.output + subagentAgg.output;
  const totalTokens = totalInput + totalCache + totalOutput;
  const subagentTotal = subagentAgg.input + subagentAgg.cache + subagentAgg.output;

  const codexBySession = new Map();
  for (let i = 0; i < allCodexCalls.length; i += 1) {
    const c = allCodexCalls[i];
    const key = c.sessionId || `__anon_${i}`;
    const prev = codexBySession.get(key);
    if (!prev || c.input >= prev.input) {
      codexBySession.set(key, c);
    }
  }
  let codexTotalIn = 0;
  let codexCached = 0;
  let codexOutput = 0;
  for (const c of codexBySession.values()) {
    codexTotalIn += c.input;
    codexCached += c.cached;
    codexOutput += c.output;
  }
  const codexUncached = Math.max(0, codexTotalIn - codexCached);
  const codexHitRate = codexTotalIn > 0 ? (codexCached / codexTotalIn) * 100 : null;

  let turnNum = 0;
  let compactCount = 0;
  const timeline = [];
  for (const item of rootState.timeline) {
    if (item.kind === 'compact') {
      compactCount += 1;
      timeline.push({
        kind: 'compact',
        compactIndex: compactCount,
        hasData: item.hasData,
        total: item.total,
        input: item.input,
        cache: item.cache,
        output: item.output,
        prevContext: item.prevContext,
        postContext: item.postContext ?? null,
        createdAt: item.createdAt,
      });
    } else if (item.hasPlanner) {
      turnNum += 1;
      const total = item.input + item.cache + item.output;
      timeline.push({
        kind: 'turn',
        turn: turnNum,
        prompt: item.prompt || `第 ${turnNum} 轮`,
        hasData: item.hasData,
        total: item.hasData ? total : null,
        input: item.hasData ? item.input : null,
        cache: item.hasData ? item.cache : null,
        output: item.hasData ? item.output : null,
        hitRate: item.hasData ? calcHitRate(item.cache, item.input) : null,
        models: [...item.models],
        contextPeak: item.contextPeak,
        contextEnd: item.contextEnd,
        active: false,
        isPeak: false,
        createdAt: item.createdAt,
      });
    }
  }

  // Only mark the newest turn active if the session itself is still live.
  const isFreshActivity =
    rootState.hasRunningStep ||
    rootState.pendingTools.length > 0 ||
    (rootState.lastStepMs > 0 && nowMs - rootState.lastStepMs < ACTIVE_STALE_MS);
  let lastTurnIdx = -1;
  let lastRawTurn = null;
  for (let i = rootState.timeline.length - 1; i >= 0; i -= 1) {
    if (rootState.timeline[i].kind === 'turn' && rootState.timeline[i].hasPlanner) {
      lastRawTurn = rootState.timeline[i];
      break;
    }
  }
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    if (timeline[i].kind === 'turn') {
      lastTurnIdx = i;
      break;
    }
  }
  if (lastTurnIdx >= 0 && lastRawTurn?.active && isFreshActivity) {
    timeline[lastTurnIdx].active = true;
  }

  const dataTurns = timeline.filter((t) => t.kind === 'turn' && t.hasData && typeof t.total === 'number' && t.total > 0);
  if (dataTurns.length >= 2) {
    let peak = dataTurns[0];
    for (const t of dataTurns) {
      if (t.total > peak.total) peak = t;
    }
    peak.isPeak = true;
  }

  const turns = timeline.reverse();
  const latestTurn = turns.find((t) => t.kind === 'turn');

  const models = [...modelMap.entries()]
    .filter(([model]) => model !== '未知模型')
    .map(([model, m]) => ({
      model,
      input: m.input,
      cache: m.cache,
      output: m.output,
      total: m.input + m.cache + m.output,
      hitRate: calcHitRate(m.cache, m.input),
    }))
    .sort((a, b) => b.total - a.total);

  const activeModel = rootState.lastModel || models[0]?.model || null;
  const recommendedContextLimit = inferContextLimit(activeModel);

  const summary = {
    hasData: hasAnyToken,
    total: hasAnyToken ? totalTokens : null,
    input: hasAnyToken ? totalInput : null,
    cache: hasAnyToken ? totalCache : null,
    output: hasAnyToken ? totalOutput : null,
    hitRate: hasAnyToken ? calcHitRate(totalCache, totalInput) : null,
    contextTokens: rootState.lastContextTokens,
    contextCompacted: rootState.compactedSinceLastPlanner,
    recommendedContextLimit,
    activeModel,
    compactCount,
    turnCount: turnNum,
    subagentCount: subagentAgg.count,
    subagentHasData: subagentAgg.hasData,
    subagentTotal: subagentAgg.hasData ? subagentTotal : (subagentAgg.count > 0 ? null : 0),
    subagents,
    models,
  };

  const rateLimits = readLatestCodexRateLimits(env, { nowMs });
  const codex = {
    calls: allCodexCalls.length,
    uncachedInput: codexUncached,
    cached: codexCached,
    output: codexOutput,
    total: codexTotalIn + codexOutput,
    hitRate: codexHitRate,
    rateLimits,
  };

  const etag = [
    conv,
    fileSigs.join(','),
    rateLimits?.capturedAt ?? 'none',
    rateLimits?.usedPercent ?? 'none',
    latestTurn?.active ? 1 : 0,
  ].join('|');

  return {
    conversationId: conv,
    available: true,
    etag,
    summary,
    codex,
    turns,
    updatedAt: new Date(nowMs).toISOString(),
  };
}
