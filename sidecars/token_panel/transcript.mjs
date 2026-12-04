import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { calcBucketCost, calcModelCost, defaultPricingConfig, isOffPeakForModel, isSafeModelKey } from './pricing.mjs';
import {
  extractCodexRolloutModel,
  parseCodexToolCall,
  parseToolArgs,
  parseToolCallDescriptor,
  sniffExternalMcpResult,
  unwrapJsonString,
} from './providers.mjs';

export { parseCodexToolCall };

export const ID_RE = /^[0-9a-f-]{8,}$/i;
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

function addOffPeak(bucket, inTok, cacheTok, outTok) {
  if (!bucket.offPeak) {
    bucket.offPeak = { input: 0, cache: 0, output: 0 };
  }
  bucket.offPeak.input += inTok ?? 0;
  bucket.offPeak.cache += cacheTok ?? 0;
  bucket.offPeak.output += outTok ?? 0;
}

function addTokMap(mapObj, model, inTok, cacheTok, outTok, stepMs = 0) {
  const raw = typeof model === 'string' && model.trim() ? model.trim() : '未知模型';
  const key = isSafeModelKey(raw) ? raw : '未知模型';
  if (!Object.prototype.hasOwnProperty.call(mapObj, key)) {
    mapObj[key] = { input: 0, cache: 0, output: 0, hasData: false };
  }
  addTok(mapObj[key], inTok, cacheTok, outTok);
  if (isOffPeakForModel(key, stepMs)) {
    addOffPeak(mapObj[key], inTok, cacheTok, outTok);
  }
}

export function safeReaddir(dir, pattern = null) {
  try {
    const entries = readdirSync(dir);
    return pattern ? entries.filter((name) => pattern.test(name)) : entries;
  } catch {
    return [];
  }
}

/**
 * Infer a default context window limit (in tokens) from a model identifier.
 */
export function inferContextLimit(model) {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!m) return 1_000_000;
  if (/(?:claude-(?:opus|sonnet|fable|mythos)-5|claude-opus-4-8|gpt-5\.[456]|gpt-6)/.test(m)) return 1_000_000;
  if (/grok-4\.[567](?:-|$)/.test(m)) return 500_000;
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
    codexJobs: new Map(),
    externalCalls: [],
    pendingTools: [],
    byModel: Object.create(null),
  };
}

function addModelUsage(state, step, inTok, cacheTok, outTok, stepMs = 0) {
  addTokMap(state.byModel, step.model, inTok, cacheTok, outTok, stepMs);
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

export function isStepContentTruncated(step) {
  if (!step || typeof step !== 'object') return false;
  if (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content')) return true;
  return typeof step.content === 'string' && /<truncated \d+ bytes>/i.test(step.content);
}

/**
 * Lazily resolve full step objects from a sibling `transcript_full.jsonl` when `transcript.jsonl` is truncated.
 */
export function createFullTranscriptResolver(transcriptPath) {
  let indexCache = undefined;
  return (step, lineIndex = null) => {
    if (indexCache === undefined) {
      indexCache = null;
      if (typeof transcriptPath === 'string' && basename(transcriptPath) === 'transcript.jsonl') {
        const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
        if (existsSync(fullPath)) {
          try {
            const raw = readFileSync(fullPath, 'utf-8');
            const byStepIndex = new Map();
            const byLineIndex = new Map();
            let idx = 0;
            for (const line of raw.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object') {
                  byLineIndex.set(idx, parsed);
                  if (Number.isInteger(parsed.step_index)) {
                    byStepIndex.set(parsed.step_index, parsed);
                  }
                }
              } catch {
                // Skip malformed line in transcript_full.jsonl
              }
              idx += 1;
            }
            indexCache = { byStepIndex, byLineIndex };
          } catch {
            indexCache = null;
          }
        }
      }
    }
    if (!indexCache) return null;
    if (Number.isInteger(step?.step_index) && indexCache.byStepIndex.has(step.step_index)) {
      return indexCache.byStepIndex.get(step.step_index);
    }
    if (Number.isInteger(lineIndex) && indexCache.byLineIndex.has(lineIndex)) {
      return indexCache.byLineIndex.get(lineIndex);
    }
    return null;
  };
}

/**
 * Salvage Codex metadata and usage from middle-truncated tool output when full transcript is unavailable.
 */
export function extractCodexFieldsFromTruncated(content) {
  if (typeof content !== 'string' || !content) return null;

  const sidMatch = /"session_id"\s*:\s*"([^"\r\n]+)"/.exec(content);
  const modelMatch = /"model"\s*:\s*"([^"\r\n]+)"/.exec(content);

  let jobId = null;
  for (const m of content.matchAll(/"job_id"\s*:\s*"([^"\r\n]+)"/g)) {
    jobId = m[1];
  }
  let status = null;
  for (const m of content.matchAll(/"status"\s*:\s*"([^"\r\n]+)"/g)) {
    status = m[1];
  }

  let usage = null;
  const usageStarts = [...content.matchAll(/"usage"\s*:\s*\{/g)];
  for (let i = usageStarts.length - 1; i >= 0; i -= 1) {
    const m = usageStarts[i];
    const braceIdx = m.index + m[0].length - 1;
    const candidate = extractJsonObject(content, braceIdx);
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      (num(candidate.input_tokens) !== null ||
        num(candidate.cached_input_tokens) !== null ||
        num(candidate.output_tokens) !== null)
    ) {
      usage = candidate;
      break;
    }
  }

  const session_id = sidMatch ? sidMatch[1].trim() : null;
  const model = modelMatch ? modelMatch[1].trim() : null;
  if (!session_id && !jobId && !status && !model && !usage) return null;
  return { session_id, job_id: jobId, status, model, usage };
}

/**
 * Parse a Codex step payload, falling back to sibling `transcript_full.jsonl` and truncated field salvage.
 */
export function parseCodexStepPayload(step, lineIndex = null, resolveFullStep = null) {
  let effectiveStep = step;
  let content = typeof step?.content === 'string' ? step.content : '';
  let obj = extractJsonObject(content);

  if (!obj && isStepContentTruncated(step) && typeof resolveFullStep === 'function') {
    const fullStep = resolveFullStep(step, lineIndex);
    if (fullStep && typeof fullStep.content === 'string') {
      effectiveStep = fullStep;
      content = fullStep.content;
      obj = extractJsonObject(content);
    }
  }

  if (!obj) {
    obj = extractCodexFieldsFromTruncated(content);
  }
  return { obj, content, effectiveStep };
}

function popMatchingPendingTool(pendingTools, step) {
  if (!Array.isArray(pendingTools) || pendingTools.length === 0) return null;
  const stepCallId = unwrapJsonString(step?.tool_call_id || step?.call_id || '');
  if (stepCallId) {
    const idx = pendingTools.findIndex((t) => {
      const tid = unwrapJsonString(t?.id || t?.call_id || t?.tool_call_id || '');
      return tid && tid === stepCallId;
    });
    return idx >= 0 ? pendingTools.splice(idx, 1)[0] : null;
  }
  if (step?.status === 'CANCELED' && pendingTools.length > 1) {
    return null;
  }
  return pendingTools.shift();
}

function applyStep(state, step, { lineIndex = null, resolveFullStep = null } = {}) {
  if (!step || typeof step !== 'object') return;
  const type = step.type;
  const stepMs = Date.parse(step.created_at || '');
  if (Number.isFinite(stepMs)) state.lastStepMs = stepMs;
  const effectiveMs = Number.isFinite(stepMs) ? stepMs : state.lastStepMs;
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
      byModel: Object.create(null),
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
      addModelUsage(state, step, inTok, cacheTok, outTok, effectiveMs);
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
        addTokMap(state.currentTurn.byModel, modelName || '未知模型', inTok, cacheTok, outTok, effectiveMs);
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
    addModelUsage(state, step, inTok, cacheTok, outTok, effectiveMs);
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

  if (type === 'ERROR_MESSAGE' || (type !== 'GENERIC' && step.status === 'CANCELED')) {
    if (state.currentTurn) state.currentTurn.active = false;
    state.pendingTools = [];
    return;
  }

  if (type === 'GENERIC') {
    const tool = popMatchingPendingTool(state.pendingTools, step);
    if (state.currentTurn && state.pendingTools.length === 0 && step.status !== 'RUNNING') {
      state.currentTurn.active = false;
    }
    if (step.status === 'CANCELED' || step.status === 'ERROR') {
      return;
    }
    const content = typeof step.content === 'string' ? step.content : '';
    const codexCall = parseCodexToolCall(tool);

    if (codexCall) {
      const { obj, content: resolvedContent } = parseCodexStepPayload(step, lineIndex, resolveFullStep);
      const args = codexCall.args || {};
      const jobId =
        (typeof obj?.job_id === 'string' && obj.job_id.trim()) ||
        unwrapJsonString(args.job_id) ||
        null;
      const jobMeta = jobId ? state.codexJobs.get(jobId) || null : null;

      const argModel = unwrapJsonString(args.model) || jobMeta?.model || null;
      const respModel =
        (typeof obj?.model === 'string' && obj.model.trim()) ||
        (typeof obj?.response?.model === 'string' && obj.response.model.trim()) ||
        argModel ||
        null;

      const respSid = typeof obj?.session_id === 'string' && obj.session_id.trim()
        ? obj.session_id.trim()
        : null;
      const rawArgSid = unwrapJsonString(args.session_id);
      const sessionId =
        respSid ||
        jobMeta?.sessionId ||
        (rawArgSid && ID_RE.test(rawArgSid) ? rawArgSid : null);

      const isRunning = obj?.status === 'running';
      const effectiveTool = jobMeta?.tool || codexCall.tool;
      const effectiveCwd = unwrapJsonString(args.cwd) || jobMeta?.cwd || '';
      const effectivePrompt = unwrapJsonString(args.prompt) || jobMeta?.prompt || '';

      if (isRunning && jobId && !state.codexJobs.has(jobId)) {
        state.codexJobs.set(jobId, {
          tool: effectiveTool,
          model: respModel,
          cwd: effectiveCwd,
          prompt: effectivePrompt,
          sessionId,
        });
      }

      const u = obj?.usage;
      let recorded = false;
      if (u && typeof u === 'object') {
        const ci = num(u.input_tokens);
        const cc = num(u.cached_input_tokens);
        const co = num(u.output_tokens);
        if ((ci !== null || cc !== null || co !== null) && ((ci ?? 0) + (cc ?? 0) + (co ?? 0) > 0)) {
          state.codexCalls.push({
            tool: effectiveTool,
            sessionId,
            jobId,
            model: respModel,
            input: ci ?? 0,
            cached: cc ?? 0,
            output: co ?? 0,
          });
          recorded = true;
        }
      }
      if (!recorded) {
        if (isRunning && jobId) {
          const existingMiss = state.codexMisses.find((m) => m.jobId === jobId && m.isRunning);
          if (existingMiss) {
            if (!existingMiss.sessionId && sessionId) existingMiss.sessionId = sessionId;
            if (!existingMiss.model && respModel) existingMiss.model = respModel;
            return;
          }
        }
        const startMs = Date.parse(step.created_at || '');
        const completedMatch = /^Completed At:\s*(.+)$/m.exec(resolvedContent);
        const endMs = completedMatch ? Date.parse(completedMatch[1].trim()) : NaN;
        state.codexMisses.push({
          tool: effectiveTool,
          sessionId,
          jobId,
          isRunning,
          model: respModel,
          cwd: effectiveCwd,
          prompt: effectivePrompt,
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
        return;
      }
    }

    let ext = sniffExternalMcpResult(tool, step);
    if (!ext && isStepContentTruncated(step) && typeof resolveFullStep === 'function') {
      const desc = parseToolCallDescriptor(tool);
      if (desc?.isMcp) {
        const fullStep = resolveFullStep(step, lineIndex);
        if (fullStep) {
          ext = sniffExternalMcpResult(tool, fullStep, desc);
        }
      }
    }
    if (ext) {
      state.externalCalls.push({
        ...ext,
        ts: Number.isFinite(stepMs) ? stepMs : 0,
      });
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
            lineCount: 0,
            headAnchor: Buffer.alloc(0),
            tailAnchor: Buffer.alloc(0),
            state: freshState(),
          };
      if (typeof entry.lineCount !== 'number') entry.lineCount = 0;

      const toRead = st.size - entry.offset;
      if (toRead > 0) {
        const resolveFullStep = createFullTranscriptResolver(filePath);
        const chunk = readExact(fd, toRead, entry.offset);
        let start = 0;
        while (start < chunk.length) {
          const nl = chunk.indexOf(0x0a, start);
          if (nl >= 0) {
            const line = chunk.subarray(start, nl).toString('utf-8').trim();
            if (line) {
              try {
                applyStep(entry.state, JSON.parse(line), { lineIndex: entry.lineCount, resolveFullStep });
              } catch {
                // Skip malformed line so one bad record never breaks stats.
              }
              entry.lineCount += 1;
            }
            start = nl + 1;
          } else {
            const tailStr = chunk.subarray(start).toString('utf-8').trim();
            if (tailStr) {
              try {
                applyStep(entry.state, JSON.parse(tailStr), { lineIndex: entry.lineCount, resolveFullStep });
                entry.lineCount += 1;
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
  let currentModel = null;
  let prevTotal = { input: 0, cached: 0, output: 0 };
  const byModel = Object.create(null);

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const foundModel = extractCodexRolloutModel(entry);
    if (foundModel) currentModel = foundModel;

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
          const nIn = ci ?? prevTotal.input;
          const nCached = cc ?? prevTotal.cached;
          const nOut = co ?? prevTotal.output;
          const dIn = Math.max(0, nIn - prevTotal.input);
          const dCached = Math.max(0, nCached - prevTotal.cached);
          const dOut = Math.max(0, nOut - prevTotal.output);
          prevTotal = {
            input: Math.max(prevTotal.input, nIn),
            cached: Math.max(prevTotal.cached, nCached),
            output: Math.max(prevTotal.output, nOut),
          };
          if (dIn > 0 || dCached > 0 || dOut > 0) {
            const mKey = currentModel && isSafeModelKey(currentModel) ? currentModel.trim() : '未知模型';
            if (!Object.prototype.hasOwnProperty.call(byModel, mKey)) {
              byModel[mKey] = { input: 0, cached: 0, output: 0 };
            }
            byModel[mKey].input += dIn;
            byModel[mKey].cached += dCached;
            byModel[mKey].output += dOut;
          }
          lastUsage = { input: prevTotal.input, cached: prevTotal.cached, output: prevTotal.output };
        }
      }
    }
  }
  return { sessionId, timestampMs, cwd, prompts, lastUsage, model: currentModel, byModel };
}

function resolveCodexMisses(misses, existingCalls, env = process.env) {
  if (!misses || misses.length === 0) return [];
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const sessionsDir = join(codexHome, 'sessions');
  if (!existsSync(sessionsDir)) return [];

  const usedSessionIds = new Set(existingCalls.map((c) => c.sessionId).filter(Boolean));
  const completedJobIds = new Set(existingCalls.map((c) => c.jobId).filter(Boolean));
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
    if (
      miss.isRunning &&
      ((miss.sessionId && usedSessionIds.has(miss.sessionId)) ||
        (miss.jobId && completedJobIds.has(miss.jobId)))
    ) {
      continue;
    }
    if (miss.sessionId) {
      if (miss.tool !== 'codex_reply' && usedSessionIds.has(miss.sessionId)) continue;
      const matchingFiles = allFiles.filter((fp) => fp.endsWith(`-${miss.sessionId}.jsonl`));
      let bestData = null;
      for (const fp of matchingFiles) {
        const d = getParsed(fp);
        if (!d?.lastUsage) continue;
        if (!bestData || isBetterCodexSnapshot(d.lastUsage, bestData.lastUsage)) {
          bestData = d;
        }
      }
      if (bestData?.lastUsage) {
        usedSessionIds.add(miss.sessionId);
        resolved.push({
          tool: miss.tool,
          sessionId: miss.sessionId,
          model: bestData.model || miss.model || null,
          byModel: bestData.byModel,
          ...bestData.lastUsage,
        });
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

    if (candidates.length > 0) {
      const bySid = new Map();
      for (const c of candidates) {
        const prev = bySid.get(c.sessionId);
        if (!prev || isBetterCodexSnapshot({ ...c.lastUsage, model: c.model, byModel: c.byModel }, { ...prev.lastUsage, model: prev.model, byModel: prev.byModel })) {
          bySid.set(c.sessionId, c);
        }
      }
      if (bySid.size === 1) {
        const match = [...bySid.values()][0];
        usedSessionIds.add(match.sessionId);
        resolved.push({
          tool: miss.tool,
          sessionId: match.sessionId,
          model: match.model || miss.model || null,
          byModel: match.byModel,
          ...match.lastUsage,
        });
      }
    }
  }
  return resolved;
}

/**
 * Return cloned Codex calls with missing `model` populated from rollout logs (without mutating cached state or altering call token totals).
 */
function enrichCodexModelsFromRollouts(calls, env = process.env) {
  const missing = calls.filter((c) => c.sessionId && !c.model && !c.byModel);
  if (missing.length === 0) return calls.map((c) => ({ ...c }));
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const sessionsDir = join(codexHome, 'sessions');
  if (!existsSync(sessionsDir)) return calls.map((c) => ({ ...c }));
  const allFiles = listCodexRolloutFiles(sessionsDir, null);
  const bySid = new Map();
  for (const c of missing) {
    if (bySid.has(c.sessionId)) continue;
    const fp = allFiles.find((f) => f.endsWith(`-${c.sessionId}.jsonl`));
    bySid.set(c.sessionId, fp ? readCodexRollout(fp) : null);
  }
  return calls.map((c) => {
    if (c.sessionId && !c.model && !c.byModel) {
      const info = bySid.get(c.sessionId);
      if (info?.model) {
        return { ...c, model: info.model };
      }
    }
    return { ...c };
  });
}

function codexModelRichness(snap) {
  if (!snap) return 0;
  const hasKnownByModel =
    snap.byModel &&
    Object.keys(snap.byModel).some((k) => k && k !== '未知模型');
  if (hasKnownByModel) return 2;
  if (snap.model && snap.model !== '未知模型') return 1;
  return 0;
}

function isBetterCodexSnapshot(candidate, current) {
  if (!current) return true;
  const candScore = (candidate.input || 0) + (candidate.output || 0);
  const curScore = (current.input || 0) + (current.output || 0);
  if (candScore !== curScore) return candScore > curScore;
  if ((candidate.output || 0) !== (current.output || 0)) return (candidate.output || 0) > (current.output || 0);
  if ((candidate.cached || 0) !== (current.cached || 0)) return (candidate.cached || 0) > (current.cached || 0);
  return codexModelRichness(candidate) > codexModelRichness(current);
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
    if (m.offPeak) {
      addOffPeak(acc, m.offPeak.input, m.offPeak.cache, m.offPeak.output);
    }
  }
}

function buildModelsList(modelMapOrObj, pricingCfg) {
  const entries = modelMapOrObj instanceof Map ? [...modelMapOrObj.entries()] : Object.entries(modelMapOrObj || {});
  return entries
    .filter(([model]) => model !== '未知模型')
    .map(([model, m]) => {
      const input = m.input ?? m.uncachedInput ?? 0;
      const cache = m.cache ?? m.cached ?? 0;
      const output = m.output ?? 0;
      const cacheWrite = m.cacheWrite ?? 0;
      const cost = calcModelCost(model, { input, cache, output, offPeak: m.offPeak }, pricingCfg);
      if (cacheWrite > 0) {
        cost.hasCacheWrite = true;
        if (cost.priced) cost.status = 'partial';
      }
      return {
        model,
        input,
        cache,
        output,
        cacheWrite,
        total: input + cache + output + cacheWrite,
        hitRate: calcHitRate(cache, input),
        cost,
      };
    })
    .filter((m) => m.total > 0)
    .sort((a, b) => b.total - a.total);
}

function aggregateExternalMcpCalls(externalCalls, pricingCfg) {
  // Strict total order: valid timestamps first in ascending order, missing timestamps last, tie-broken by original index
  const ordered = externalCalls
    .map((c, idx) => ({ c, idx }))
    .sort((a, b) => {
      const ta = a.c.ts > 0 ? a.c.ts : Number.MAX_SAFE_INTEGER;
      const tb = b.c.ts > 0 ? b.c.ts : Number.MAX_SAFE_INTEGER;
      return ta !== tb ? ta - tb : a.idx - b.idx;
    })
    .map((x) => x.c);

  const byProvider = new Map();
  for (const call of ordered) {
    if (!byProvider.has(call.providerId)) {
      byProvider.set(call.providerId, {
        id: call.providerId,
        displayName: call.displayName,
        kind: 'mcp',
        calls: 0,
        cumPrevBySid: new Map(),
        seenRespKeys: new Set(),
        seenCallKeys: new Set(),
        uncachedInput: 0,
        cached: 0,
        output: 0,
        cacheWrite: 0,
        byModel: new Map(),
        hasUnknownModel: false,
        hasCacheWrite: false,
      });
    }
    const g = byProvider.get(call.providerId);

    // Separate cumulative watermark updates from duplicate-bill prevention when sharing respKey
    if (call.respKey && g.seenRespKeys.has(call.respKey)) {
      if (call.isCumulative && call.sessionId) {
        const prev = g.cumPrevBySid.get(call.sessionId) || { uncachedInput: 0, cached: 0, output: 0, cacheWrite: 0 };
        g.cumPrevBySid.set(call.sessionId, {
          uncachedInput: Math.max(prev.uncachedInput, call.uncachedInput),
          cached: Math.max(prev.cached, call.cached),
          output: Math.max(prev.output, call.output),
          cacheWrite: Math.max(prev.cacheWrite, call.cacheWrite || 0),
        });
      }
      continue;
    }
    if (call.respKey) g.seenRespKeys.add(call.respKey);

    let addIn = call.uncachedInput;
    let addCached = call.cached;
    let addOut = call.output;
    let addCacheWrite = call.cacheWrite || 0;

    if (call.isCumulative && call.sessionId) {
      const prev = g.cumPrevBySid.get(call.sessionId) || { uncachedInput: 0, cached: 0, output: 0, cacheWrite: 0 };
      addIn = Math.max(0, call.uncachedInput - prev.uncachedInput);
      addCached = Math.max(0, call.cached - prev.cached);
      addOut = Math.max(0, call.output - prev.output);
      addCacheWrite = Math.max(0, (call.cacheWrite || 0) - prev.cacheWrite);
      g.cumPrevBySid.set(call.sessionId, {
        uncachedInput: Math.max(prev.uncachedInput, call.uncachedInput),
        cached: Math.max(prev.cached, call.cached),
        output: Math.max(prev.output, call.output),
        cacheWrite: Math.max(prev.cacheWrite, call.cacheWrite || 0),
      });
      g.calls += 1;
    } else if (call.callKey) {
      if (g.seenCallKeys.has(call.callKey)) continue;
      g.seenCallKeys.add(call.callKey);
      if (call.sessionId) {
        const prev = g.cumPrevBySid.get(call.sessionId) || { uncachedInput: 0, cached: 0, output: 0, cacheWrite: 0 };
        g.cumPrevBySid.set(call.sessionId, {
          uncachedInput: Math.max(prev.uncachedInput, call.uncachedInput),
          cached: Math.max(prev.cached, call.cached),
          output: Math.max(prev.output, call.output),
          cacheWrite: Math.max(prev.cacheWrite, call.cacheWrite || 0),
        });
      }
      g.calls += 1;
    } else {
      if (call.sessionId) {
        const prev = g.cumPrevBySid.get(call.sessionId) || { uncachedInput: 0, cached: 0, output: 0, cacheWrite: 0 };
        g.cumPrevBySid.set(call.sessionId, {
          uncachedInput: Math.max(prev.uncachedInput, call.uncachedInput),
          cached: Math.max(prev.cached, call.cached),
          output: Math.max(prev.output, call.output),
          cacheWrite: Math.max(prev.cacheWrite, call.cacheWrite || 0),
        });
      }
      g.calls += 1;
    }

    if (addCacheWrite > 0) g.hasCacheWrite = true;
    g.uncachedInput += addIn;
    g.cached += addCached;
    g.output += addOut;
    g.cacheWrite += addCacheWrite;

    if (addIn + addCached + addOut + addCacheWrite > 0) {
      const rawModel = call.model || '未知模型';
      const mKey = isSafeModelKey(rawModel) ? rawModel : '未知模型';
      if (mKey === '未知模型') g.hasUnknownModel = true;
      if (!g.byModel.has(mKey)) {
        g.byModel.set(mKey, { input: 0, cache: 0, output: 0, cacheWrite: 0 });
      }
      const mb = g.byModel.get(mKey);
      mb.input += addIn;
      mb.cache += addCached;
      mb.output += addOut;
      mb.cacheWrite += addCacheWrite;
      const effectiveModel = mKey === '未知模型' ? (pricingCfg?.providerDefaultModels?.[g.id] || null) : mKey;
      if (isOffPeakForModel(effectiveModel, call.ts)) {
        addOffPeak(mb, addIn, addCached, addOut);
      }
    }
  }

  const out = [];
  for (const g of byProvider.values()) {
    const total = g.uncachedInput + g.cached + g.output + g.cacheWrite;
    if (total <= 0) continue;

    const defaultModel = pricingCfg?.providerDefaultModels?.[g.id] || null;
    const cost = calcBucketCost(g.byModel, pricingCfg, { fallbackModel: defaultModel });
    const models = buildModelsList(g.byModel, pricingCfg);

    out.push({
      id: g.id,
      displayName: g.displayName,
      kind: 'mcp',
      calls: g.calls,
      uncachedInput: g.uncachedInput,
      cached: g.cached,
      output: g.output,
      cacheWrite: g.cacheWrite,
      total,
      hitRate: calcHitRate(g.cached, g.uncachedInput),
      models,
      defaultModel,
      needsDefaultModel: g.hasUnknownModel && !defaultModel,
      hasCacheWrite: g.hasCacheWrite,
      cost,
      rateLimits: null,
    });
  }

  return out.sort((a, b) => b.total - a.total);
}

/**
 * Compute live token usage, estimated cost, model breakdown, subagent details,
 * external CLI/MCP provider totals, and turn timeline for a conversation.
 */
export function computeUsage(conv, store, appDataDirs, env = process.env, nowMs = Date.now(), pricingConfig = null) {
  const cfg = pricingConfig || defaultPricingConfig();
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
  const subagentModelMap = new Map();
  const subagents = [];
  const allCodexCalls = [...rootState.codexCalls];
  const allCodexMisses = [...rootState.codexMisses];
  const allExternalCalls = [...rootState.externalCalls];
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
    const childCost = childState.main.hasData ? calcBucketCost(childState.byModel, cfg) : null;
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
      cost: childCost,
    });

    mergeModelMap(modelMap, childState.byModel);
    mergeModelMap(subagentModelMap, childState.byModel);
    allCodexCalls.push(...childState.codexCalls);
    allCodexMisses.push(...childState.codexMisses);
    allExternalCalls.push(...childState.externalCalls);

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
  const enrichedCodexCalls = enrichCodexModelsFromRollouts(allCodexCalls, env);

  const hasAnyToken = rootState.main.hasData || subagentAgg.hasData;
  const totalInput = rootState.main.input + subagentAgg.input;
  const totalCache = rootState.main.cache + subagentAgg.cache;
  const totalOutput = rootState.main.output + subagentAgg.output;
  const totalTokens = totalInput + totalCache + totalOutput;
  const subagentTotal = subagentAgg.input + subagentAgg.cache + subagentAgg.output;

  const codexBySession = new Map();
  for (let i = 0; i < enrichedCodexCalls.length; i += 1) {
    const c = enrichedCodexCalls[i];
    const key = c.sessionId || `__anon_${i}`;
    const prev = codexBySession.get(key);
    if (isBetterCodexSnapshot(c, prev)) {
      codexBySession.set(key, c);
    }
  }
  let codexTotalIn = 0;
  let codexCached = 0;
  let codexOutput = 0;
  const codexByModel = new Map();
  let codexHasUnknownModel = false;

  for (const c of codexBySession.values()) {
    codexTotalIn += c.input;
    codexCached += c.cached;
    codexOutput += c.output;
    if (c.byModel && Object.keys(c.byModel).length > 0) {
      for (const [rawName, mv] of Object.entries(c.byModel)) {
        const mName = isSafeModelKey(rawName) ? rawName : '未知模型';
        const uncached = Math.max(0, (mv.input || 0) - (mv.cached || 0));
        if (mName === '未知模型') codexHasUnknownModel = true;
        if (!codexByModel.has(mName)) codexByModel.set(mName, { input: 0, cache: 0, output: 0 });
        const acc = codexByModel.get(mName);
        acc.input += uncached;
        acc.cache += mv.cached || 0;
        acc.output += mv.output || 0;
      }
    } else if (c.input + c.output > 0) {
      const rawName = c.model || '未知模型';
      const mName = isSafeModelKey(rawName) ? rawName : '未知模型';
      if (mName === '未知模型') codexHasUnknownModel = true;
      const uncached = Math.max(0, c.input - c.cached);
      if (!codexByModel.has(mName)) codexByModel.set(mName, { input: 0, cache: 0, output: 0 });
      const acc = codexByModel.get(mName);
      acc.input += uncached;
      acc.cache += c.cached;
      acc.output += c.output;
    }
  }
  const codexUncached = Math.max(0, codexTotalIn - codexCached);
  const codexHitRate = codexTotalIn > 0 ? (codexCached / codexTotalIn) * 100 : null;
  const codexDefaultModel = cfg?.providerDefaultModels?.codex || null;
  const codexCost = calcBucketCost(codexByModel, cfg, { fallbackModel: codexDefaultModel });
  const codexModels = buildModelsList(codexByModel, cfg);
  const rateLimits = readLatestCodexRateLimits(env, { nowMs });

  const codex = {
    id: 'codex',
    displayName: 'Codex',
    kind: 'builtin',
    calls: enrichedCodexCalls.length,
    uncachedInput: codexUncached,
    cached: codexCached,
    output: codexOutput,
    total: codexTotalIn + codexOutput,
    hitRate: codexHitRate,
    models: codexModels,
    defaultModel: codexDefaultModel,
    needsDefaultModel: enrichedCodexCalls.length > 0 && codexHasUnknownModel && !codexDefaultModel,
    cost: codexCost,
    rateLimits,
  };

  const mcpProviders = aggregateExternalMcpCalls(allExternalCalls, cfg);
  const externalProviders = [];
  if (codex.calls > 0 || typeof codex.rateLimits?.usedPercent === 'number') {
    externalProviders.push(codex);
  }
  externalProviders.push(...mcpProviders);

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
        cost: item.hasData ? calcBucketCost(item.byModel, cfg) : null,
        contextPeak: item.contextPeak,
        contextEnd: item.contextEnd,
        active: false,
        isPeak: false,
        isCostPeak: false,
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
  const costTurns = dataTurns.filter((t) => typeof t.cost?.usd === 'number' && t.cost.usd > 0);
  if (costTurns.length >= 2) {
    let costPeak = costTurns[0];
    for (const t of costTurns) {
      if (t.cost.usd > costPeak.cost.usd) costPeak = t;
    }
    costPeak.isCostPeak = true;
  }

  const turns = timeline.reverse();
  const models = buildModelsList(modelMap, cfg);
  const summaryCost = hasAnyToken ? calcBucketCost(modelMap, cfg) : calcBucketCost({}, cfg);
  const subagentCost = subagentAgg.hasData ? calcBucketCost(subagentModelMap, cfg) : calcBucketCost({}, cfg);

  const activeModel = rootState.lastModel || models[0]?.model || null;
  const recommendedContextLimit = inferContextLimit(activeModel);

  const unpricedSet = new Set();
  for (const m of summaryCost.unpricedModels || []) {
    if (m && m !== '未知模型') unpricedSet.add(m);
  }
  for (const ep of externalProviders) {
    for (const m of ep.cost?.unpricedModels || []) {
      if (m && m !== '未知模型') unpricedSet.add(m);
    }
  }
  const unpricedModels = [...unpricedSet].sort();
  const unboundProviders = externalProviders
    .filter((ep) => ep.needsDefaultModel)
    .map((ep) => ({ id: ep.id, displayName: ep.displayName }));

  const summary = {
    hasData: hasAnyToken,
    total: hasAnyToken ? totalTokens : null,
    input: hasAnyToken ? totalInput : null,
    cache: hasAnyToken ? totalCache : null,
    output: hasAnyToken ? totalOutput : null,
    hitRate: hasAnyToken ? calcHitRate(totalCache, totalInput) : null,
    cost: summaryCost,
    contextTokens: rootState.lastContextTokens,
    contextCompacted: rootState.compactedSinceLastPlanner,
    recommendedContextLimit,
    activeModel,
    compactCount,
    turnCount: turnNum,
    subagentCount: subagentAgg.count,
    subagentHasData: subagentAgg.hasData,
    subagentTotal: subagentAgg.hasData ? subagentTotal : (subagentAgg.count > 0 ? null : 0),
    subagentCost,
    subagents,
    models,
  };

  const etag = createHash('sha256')
    .update(JSON.stringify({
      conv,
      fileSigs,
      summary,
      codex,
      externalProviders,
      turns,
      unpricedModels,
      unboundProviders,
      pricing: {
        currency: cfg.currency,
        exchangeRate: cfg.exchangeRate,
        revision: cfg.revision,
      },
    }))
    .digest('hex')
    .slice(0, 32);

  return {
    conversationId: conv,
    available: true,
    etag,
    summary,
    codex,
    externalProviders,
    unpricedModels,
    unboundProviders,
    turns,
    updatedAt: new Date(nowMs).toISOString(),
  };
}
