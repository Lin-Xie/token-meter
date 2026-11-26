import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ANCHOR_BYTES,
  calcHitRate,
  extractCodexSessionId,
  extractJsonObject,
  extractPrompt,
  ID_RE,
  locateTranscript,
  num,
  readExact,
  readLatestCodexRateLimits,
  readSwarmMembers,
  safeReaddir,
} from './transcript.mjs';

const SCHEMA_VERSION = 1;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_SCAN_AGE_DAYS = 32;
const DAILY_RETENTION_DAYS = 90;
const HOURLY_RETENTION_HOURS = 48;
const SAVE_DEBOUNCE_MS = 5_000;

/**
 * Format an epoch timestamp as local `YYYY-MM-DD`.
 */
export function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Format an epoch timestamp as local `YYYY-MM-DDTHH`.
 */
export function localHourKey(ms) {
  const d = new Date(ms);
  return `${localDateKey(ms)}T${String(d.getHours()).padStart(2, '0')}`;
}

/**
 * Resolve the persistent index file location for Token Meter.
 */
export function getIndexFilePath(env = process.env) {
  const dir =
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    env.ANTIGRAVITY_PLUGIN_DATA ||
    env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-meter');
  return join(dir, 'usage-index.v1.json');
}

function emptyIndex() {
  return { schemaVersion: SCHEMA_VERSION, conversations: {}, codex: {} };
}

function emptyConvEntry(filePath) {
  return {
    filePath,
    ino: 0,
    size: 0,
    offset: 0,
    mtimeMs: 0,
    headHex: '',
    tailHex: '',
    title: '',
    firstTs: 0,
    lastTs: 0,
    membersMtimeMs: 0,
    subagentIds: [],
    swarmIds: [],
    daily: {},
    hourly: {},
  };
}

function emptyCodexEntry(filePath) {
  return {
    filePath,
    ino: 0,
    size: 0,
    offset: 0,
    mtimeMs: 0,
    headHex: '',
    tailHex: '',
    sessionId: null,
    lastTs: 0,
    prevTotal: { input: 0, cached: 0, output: 0 },
    daily: {},
    hourly: {},
  };
}

function addModelDay(convEntry, dateKey, model, inTok, cacheTok, outTok) {
  if (!convEntry.daily[dateKey]) {
    convEntry.daily[dateKey] = { turns: 0, models: {} };
  }
  const day = convEntry.daily[dateKey];
  if (!day.models[model]) {
    day.models[model] = { input: 0, cache: 0, output: 0 };
  }
  day.models[model].input += inTok;
  day.models[model].cache += cacheTok;
  day.models[model].output += outTok;
}

function addHourBucket(hourlyMap, hourKey, inTok, cacheTok, outTok) {
  if (!hourlyMap[hourKey]) {
    hourlyMap[hourKey] = { input: 0, cache: 0, output: 0 };
  }
  hourlyMap[hourKey].input += inTok;
  hourlyMap[hourKey].cache += cacheTok;
  hourlyMap[hourKey].output += outTok;
}

function readIncrementalLines(filePath, entry, onReset, onLine) {
  let fd;
  let changed = false;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    const ino = Number(st.ino || 0);

    if (
      entry.filePath === filePath &&
      entry.ino === ino &&
      entry.mtimeMs === st.mtimeMs &&
      entry.size === st.size
    ) {
      return { ok: true, changed: false, mtimeMs: st.mtimeMs };
    }

    let canResume = Boolean(
      entry.filePath === filePath &&
      entry.ino === ino &&
      st.size >= entry.offset &&
      entry.offset > 0,
    );

    if (canResume && entry.headHex) {
      const expected = Buffer.from(entry.headHex, 'hex');
      const actual = readExact(fd, expected.length, 0);
      if (!actual.equals(expected)) canResume = false;
    }
    if (canResume && entry.tailHex) {
      const expected = Buffer.from(entry.tailHex, 'hex');
      const actual = readExact(fd, expected.length, entry.offset - expected.length);
      if (!actual.equals(expected)) canResume = false;
    }

    if (!canResume) {
      onReset(entry, filePath, ino);
      changed = true;
    }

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
              onLine(JSON.parse(line), st.mtimeMs);
            } catch {
              // Skip malformed JSON line.
            }
          }
          start = nl + 1;
        } else {
          const tailStr = chunk.subarray(start).toString('utf-8').trim();
          if (tailStr) {
            try {
              onLine(JSON.parse(tailStr), st.mtimeMs);
              start = chunk.length;
            } catch {
              // Partial write at EOF; retry on next sync.
              break;
            }
          } else {
            start = chunk.length;
          }
        }
      }

      if (start > 0) {
        changed = true;
        const committed = chunk.subarray(0, start);
        const headBuf = entry.headHex ? Buffer.from(entry.headHex, 'hex') : Buffer.alloc(0);
        if (headBuf.length < ANCHOR_BYTES) {
          const nextHead = Buffer.concat([headBuf, committed]);
          entry.headHex = nextHead.subarray(0, Math.min(ANCHOR_BYTES, nextHead.length)).toString('hex');
        }
        if (committed.length >= ANCHOR_BYTES) {
          entry.tailHex = committed.subarray(committed.length - ANCHOR_BYTES).toString('hex');
        } else {
          const tailBuf = entry.tailHex ? Buffer.from(entry.tailHex, 'hex') : Buffer.alloc(0);
          const nextTail = Buffer.concat([tailBuf, committed]);
          entry.tailHex = nextTail.subarray(Math.max(0, nextTail.length - ANCHOR_BYTES)).toString('hex');
        }
        entry.offset += start;
      }
    }

    entry.filePath = filePath;
    entry.ino = ino;
    entry.mtimeMs = st.mtimeMs;
    entry.size = st.size;
    return { ok: true, changed, mtimeMs: st.mtimeMs };
  } catch {
    return { ok: false, changed: false, mtimeMs: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function listRecentCodexFiles(sessionsDir, nowMs) {
  if (!existsSync(sessionsDir)) return [];
  const dayDirs = new Set();
  const startMs = nowMs - MAX_SCAN_AGE_DAYS * DAY_MS;
  const endMs = nowMs + DAY_MS;
  for (let t = startMs; t <= endMs; t += DAY_MS / 2) {
    const d = new Date(t);
    const lKey = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    const uKey = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
    dayDirs.add(lKey);
    dayDirs.add(uKey);
  }

  const files = [];
  for (const key of dayDirs) {
    const dir = join(sessionsDir, ...key.split('/'));
    for (const name of safeReaddir(dir)) {
      if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
        files.push(join(dir, name));
      }
    }
  }
  return files;
}

/**
 * Persistent incremental index for cross-conversation and Codex historical usage.
 */
export class HistoryIndex {
  constructor(indexPath = null) {
    this.indexPath = indexPath || getIndexFilePath();
    this.dirty = false;
    this.lastSavedAt = 0;
    this.data = this._load();
  }

  _load() {
    try {
      if (!existsSync(this.indexPath)) return emptyIndex();
      const parsed = JSON.parse(readFileSync(this.indexPath, 'utf-8'));
      if (
        !parsed ||
        parsed.schemaVersion !== SCHEMA_VERSION ||
        typeof parsed.conversations !== 'object' ||
        typeof parsed.codex !== 'object'
      ) {
        return emptyIndex();
      }
      return {
        schemaVersion: SCHEMA_VERSION,
        conversations: parsed.conversations || {},
        codex: parsed.codex || {},
      };
    } catch {
      return emptyIndex();
    }
  }

  _prune(nowMs) {
    const minDateKey = localDateKey(nowMs - DAILY_RETENTION_DAYS * DAY_MS);
    const minHourKey = localHourKey(nowMs - HOURLY_RETENTION_HOURS * HOUR_MS);

    for (const bucketMap of [this.data.conversations, this.data.codex]) {
      for (const entry of Object.values(bucketMap)) {
        if (entry.daily) {
          for (const k of Object.keys(entry.daily)) {
            if (k < minDateKey) delete entry.daily[k];
          }
        }
        if (entry.hourly) {
          for (const k of Object.keys(entry.hourly)) {
            if (k < minHourKey) delete entry.hourly[k];
          }
        }
      }
    }
  }

  save(force = false, nowMs = Date.now()) {
    if (!this.dirty && !force) return false;
    if (!force && nowMs - this.lastSavedAt < SAVE_DEBOUNCE_MS) return false;

    this._prune(nowMs);
    const tmpPath = `${this.indexPath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.indexPath), { recursive: true });
      writeFileSync(tmpPath, JSON.stringify(this.data), 'utf-8');
      try {
        renameSync(tmpPath, this.indexPath);
      } catch {
        copyFileSync(tmpPath, this.indexPath);
      }
      this.dirty = false;
      this.lastSavedAt = nowMs;
      return true;
    } catch {
      return false;
    } finally {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore tmp cleanup failure
      }
    }
  }

  sync(appDataDirs, env = process.env, nowMs = Date.now()) {
    const cutoffMs = nowMs - MAX_SCAN_AGE_DAYS * DAY_MS;
    const minHourMs = nowMs - HOURLY_RETENTION_HOURS * HOUR_MS;
    const seenConvs = new Set();

    for (const appData of appDataDirs || []) {
      const brainDir = join(appData, 'brain');
      for (const convId of safeReaddir(brainDir)) {
        if (!ID_RE.test(convId) || seenConvs.has(convId)) continue;
        const loc = locateTranscript(convId, [appData]);
        if (!loc) continue;
        seenConvs.add(convId);

        let st;
        try {
          st = statSync(loc.transcriptPath);
        } catch {
          continue;
        }
        if (st.mtimeMs < cutoffMs) continue;

        let entry = this.data.conversations[convId];
        if (!entry) {
          entry = emptyConvEntry(loc.transcriptPath);
          this.data.conversations[convId] = entry;
          this.dirty = true;
        }

        const res = readIncrementalLines(
          loc.transcriptPath,
          entry,
          (e, fp, ino) => {
            Object.assign(e, emptyConvEntry(fp), { ino });
          },
          (step, fileMtime) => {
            if (!step || typeof step !== 'object') return;
            const rawTs = Date.parse(step.created_at || '');
            const stepMs = Number.isFinite(rawTs) ? rawTs : (entry.lastTs || fileMtime);
            if (Number.isFinite(stepMs) && stepMs > 0) {
              if (!entry.firstTs || stepMs < entry.firstTs) entry.firstTs = stepMs;
              if (stepMs > entry.lastTs) entry.lastTs = stepMs;
            }

            const dKey = localDateKey(stepMs);
            const hKey = stepMs >= minHourMs ? localHourKey(stepMs) : null;

            if (step.type === 'USER_INPUT') {
              if (!entry.title) {
                const p = extractPrompt(step.content);
                if (p) entry.title = p;
              }
              if (!entry.daily[dKey]) entry.daily[dKey] = { turns: 0, models: {} };
              entry.daily[dKey].turns += 1;
              return;
            }

            if (step.type === 'GENERIC' && typeof step.content === 'string') {
              const marker = 'Created the following subagent:';
              const idx = step.content.indexOf(marker);
              if (idx >= 0) {
                const obj = extractJsonObject(step.content, idx + marker.length);
                const cid = obj?.conversationId;
                if (typeof cid === 'string' && ID_RE.test(cid) && cid !== convId && !entry.subagentIds.includes(cid)) {
                  entry.subagentIds.push(cid);
                }
              }
            }

            const inTok = num(step.input_tokens);
            const cacheTok = num(step.cache_read_tokens);
            const outTok = num(step.output_tokens);
            if (inTok !== null || cacheTok !== null || outTok !== null) {
              const model = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : '未知模型';
              addModelDay(entry, dKey, model, inTok ?? 0, cacheTok ?? 0, outTok ?? 0);
              if (hKey) addHourBucket(entry.hourly, hKey, inTok ?? 0, cacheTok ?? 0, outTok ?? 0);
            }
          },
        );
        if (res.changed) this.dirty = true;

        const membersPath = join(loc.convDir, '.system_generated', 'swarm', 'members.json');
        if (existsSync(membersPath)) {
          try {
            const mst = statSync(membersPath);
            if (mst.mtimeMs !== entry.membersMtimeMs) {
              entry.swarmIds = readSwarmMembers(loc.convDir)
                .map((m) => m.id)
                .filter((id) => id !== convId);
              entry.membersMtimeMs = mst.mtimeMs;
              this.dirty = true;
            }
          } catch {
            // ignore unreadable members.json
          }
        } else if (entry.swarmIds?.length) {
          entry.swarmIds = [];
          entry.membersMtimeMs = 0;
          this.dirty = true;
        }
      }
    }

    for (const convId of Object.keys(this.data.conversations)) {
      const entry = this.data.conversations[convId];
      if (!seenConvs.has(convId) && (!entry?.filePath || !existsSync(entry.filePath))) {
        delete this.data.conversations[convId];
        this.dirty = true;
      }
    }

    const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
    const sessionsDir = join(codexHome, 'sessions');
    const codexFiles = listRecentCodexFiles(sessionsDir, nowMs);
    const seenCodex = new Set(codexFiles);

    for (const fp of codexFiles) {
      let entry = this.data.codex[fp];
      if (!entry) {
        entry = emptyCodexEntry(fp);
        this.data.codex[fp] = entry;
        this.dirty = true;
      }

      const res = readIncrementalLines(
        fp,
        entry,
        (e, filePath, ino) => {
          Object.assign(e, emptyCodexEntry(filePath), { ino });
        },
        (step, fileMtime) => {
          if (!step || typeof step !== 'object') return;
          const rawTs = Date.parse(step.payload?.timestamp || step.timestamp || '');
          const stepMs = Number.isFinite(rawTs) ? rawTs : (entry.lastTs || fileMtime);
          if (Number.isFinite(stepMs) && stepMs > entry.lastTs) entry.lastTs = stepMs;

          if (step.type === 'session_meta' && step.payload) {
            const sid = extractCodexSessionId(step.payload);
            if (sid) entry.sessionId = sid;
            return;
          }

          if (step.type === 'event_msg' && step.payload?.type === 'token_count') {
            const u = step.payload.info?.total_token_usage;
            if (!u || typeof u !== 'object') return;
            const curIn = num(u.input_tokens);
            const curCached = num(u.cached_input_tokens);
            const curOut = num(u.output_tokens);
            if (curIn === null && curCached === null && curOut === null) return;

            const prev = entry.prevTotal || { input: 0, cached: 0, output: 0 };
            const nIn = curIn ?? prev.input;
            const nCached = curCached ?? prev.cached;
            const nOut = curOut ?? prev.output;

            const dIn = Math.max(0, nIn - prev.input);
            const dCached = Math.max(0, nCached - prev.cached);
            const dOut = Math.max(0, nOut - prev.output);

            entry.prevTotal = {
              input: Math.max(prev.input, nIn),
              cached: Math.max(prev.cached, nCached),
              output: Math.max(prev.output, nOut),
            };

            if (dIn > 0 || dCached > 0 || dOut > 0) {
              const dKey = localDateKey(stepMs);
              if (!entry.daily[dKey]) entry.daily[dKey] = { input: 0, cached: 0, output: 0 };
              entry.daily[dKey].input += dIn;
              entry.daily[dKey].cached += dCached;
              entry.daily[dKey].output += dOut;

              if (stepMs >= minHourMs) {
                const hKey = localHourKey(stepMs);
                if (!entry.hourly[hKey]) entry.hourly[hKey] = { input: 0, cached: 0, output: 0 };
                entry.hourly[hKey].input += dIn;
                entry.hourly[hKey].cached += dCached;
                entry.hourly[hKey].output += dOut;
              }
            }
          }
        },
      );
      if (res.changed) this.dirty = true;
    }

    for (const fp of Object.keys(this.data.codex)) {
      if (!seenCodex.has(fp) && !existsSync(fp)) {
        delete this.data.codex[fp];
        this.dirty = true;
      }
    }

    this.save(false, nowMs);
  }
}

function buildParentResolver(conversations) {
  const parentOf = new Map();
  for (const [convId, entry] of Object.entries(conversations)) {
    const children = [...(entry.subagentIds || []), ...(entry.swarmIds || [])];
    for (const childId of children) {
      if (!childId || childId === convId) continue;
      if (!parentOf.has(childId)) parentOf.set(childId, convId);
    }
  }
  const cache = new Map();
  return (convId) => {
    if (cache.has(convId)) return cache.get(convId);
    const path = [];
    const indexByNode = new Map();
    let cur = convId;
    while (cur && !indexByNode.has(cur)) {
      indexByNode.set(cur, path.length);
      path.push(cur);
      cur = parentOf.get(cur) || null;
    }

    let root;
    if (!cur) {
      root = path[path.length - 1];
    } else {
      // Cycle detected: pick a deterministic canonical root (earliest firstTs, tie-break by ID).
      const cycleNodes = path.slice(indexByNode.get(cur));
      root = cycleNodes.reduce((best, id) => {
        const bestTs = conversations[best]?.firstTs || Number.MAX_SAFE_INTEGER;
        const idTs = conversations[id]?.firstTs || Number.MAX_SAFE_INTEGER;
        if (idTs !== bestTs) return idTs < bestTs ? id : best;
        return id < best ? id : best;
      });
    }
    for (const node of path) cache.set(node, root);
    return root;
  };
}

/**
 * Aggregate historical Antigravity & Codex token usage for `1d`, `7d`, or `30d`.
 */
export function computeHistory(rangeInput, historyIndex, appDataDirs, env = process.env, nowMs = Date.now()) {
  const range = rangeInput === '1d' || rangeInput === '30d' ? rangeInput : '7d';
  historyIndex.sync(appDataDirs, env, nowMs);

  const todayKey = localDateKey(nowMs);
  const nowHour = new Date(nowMs).getHours();
  const daysCount = range === '1d' ? 1 : range === '30d' ? 30 : 7;

  const baseDate = new Date(nowMs);
  const dateKeys = [];
  const dateSet = new Set();
  for (let i = daysCount - 1; i >= 0; i -= 1) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() - i);
    const k = localDateKey(d.getTime());
    dateKeys.push(k);
    dateSet.add(k);
  }

  const seriesMap = new Map();
  const series = [];
  if (range === '1d') {
    for (let h = 0; h < 24; h += 1) {
      const hStr = String(h).padStart(2, '0');
      const key = `${todayKey}T${hStr}`;
      const slot = {
        key,
        label: hStr,
        isCurrent: h === nowHour,
        input: 0,
        cache: 0,
        output: 0,
        total: 0,
        hitRate: null,
        conversations: 0,
      };
      series.push(slot);
      seriesMap.set(key, slot);
    }
  } else {
    for (const dKey of dateKeys) {
      const slot = {
        key: dKey,
        label: dKey.slice(5),
        isCurrent: dKey === todayKey,
        input: 0,
        cache: 0,
        output: 0,
        total: 0,
        hitRate: null,
        conversations: 0,
        _convIds: new Set(),
      };
      series.push(slot);
      seriesMap.set(dKey, slot);
    }
  }

  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalTurns = 0;
  const modelAgg = new Map();
  const convWindowTotals = new Map();

  const conversations = historyIndex.data.conversations || {};
  const rootOf = buildParentResolver(conversations);

  for (const [convId, entry] of Object.entries(conversations)) {
    let convIn = 0;
    let convCache = 0;
    let convOut = 0;
    let convTurns = 0;
    const convModels = new Map();

    for (const dKey of dateKeys) {
      const day = entry.daily?.[dKey];
      if (!day) continue;
      convTurns += day.turns || 0;
      let dayHasTok = false;
      for (const [model, m] of Object.entries(day.models || {})) {
        const mi = m.input || 0;
        const mc = m.cache || 0;
        const mo = m.output || 0;
        const mt = mi + mc + mo;
        if (mt <= 0) continue;
        dayHasTok = true;
        convIn += mi;
        convCache += mc;
        convOut += mo;

        convModels.set(model, (convModels.get(model) || 0) + mt);
        if (!modelAgg.has(model)) modelAgg.set(model, { input: 0, cache: 0, output: 0 });
        const acc = modelAgg.get(model);
        acc.input += mi;
        acc.cache += mc;
        acc.output += mo;

        if (range !== '1d') {
          const slot = seriesMap.get(dKey);
          if (slot) {
            slot.input += mi;
            slot.cache += mc;
            slot.output += mo;
          }
        }
      }
      if (range !== '1d' && dayHasTok) {
        seriesMap.get(dKey)?._convIds.add(rootOf(convId));
      }
    }

    if (range === '1d') {
      for (let h = 0; h < 24; h += 1) {
        const hKey = `${todayKey}T${String(h).padStart(2, '0')}`;
        const hb = entry.hourly?.[hKey];
        if (!hb) continue;
        const slot = seriesMap.get(hKey);
        if (slot) {
          slot.input += hb.input || 0;
          slot.cache += hb.cache || 0;
          slot.output += hb.output || 0;
        }
      }
    }

    totalInput += convIn;
    totalCache += convCache;
    totalOutput += convOut;
    totalTurns += convTurns;

    if (convIn + convCache + convOut > 0) {
      convWindowTotals.set(convId, {
        input: convIn,
        cache: convCache,
        output: convOut,
        turns: convTurns,
        models: convModels,
        title: entry.title || '',
        lastTs: entry.lastTs || 0,
      });
    }
  }

  for (const slot of series) {
    slot.total = slot.input + slot.cache + slot.output;
    slot.hitRate = slot.total > 0 ? calcHitRate(slot.cache, slot.input) : null;
    if (slot._convIds) {
      slot.conversations = slot._convIds.size;
      delete slot._convIds;
    }
  }

  const totalTokens = totalInput + totalCache + totalOutput;
  const hasData = totalTokens > 0;

  const knownModelEntries = [...modelAgg.entries()].filter(([m]) => m !== '未知模型');
  const effectiveModelEntries = knownModelEntries.length > 0 ? knownModelEntries : [...modelAgg.entries()];
  const modelDenominator = Math.max(
    1,
    effectiveModelEntries.reduce((acc, [, m]) => acc + m.input + m.cache + m.output, 0),
  );
  const models = effectiveModelEntries
    .map(([model, m]) => {
      const total = m.input + m.cache + m.output;
      return {
        model,
        input: m.input,
        cache: m.cache,
        output: m.output,
        total,
        share: (total / modelDenominator) * 100,
        hitRate: calcHitRate(m.cache, m.input),
      };
    })
    .filter((m) => m.total > 0)
    .sort((a, b) => b.total - a.total);

  const rootGroups = new Map();
  for (const [convId, stats] of convWindowTotals.entries()) {
    const rootId = rootOf(convId);
    if (!rootGroups.has(rootId)) {
      const rootEntry = conversations[rootId];
      rootGroups.set(rootId, {
        id: rootId,
        title: rootEntry?.title || '',
        input: 0,
        cache: 0,
        output: 0,
        models: new Map(),
        children: new Set(),
        lastTs: rootEntry?.lastTs || 0,
      });
    }
    const g = rootGroups.get(rootId);
    g.input += stats.input;
    g.cache += stats.cache;
    g.output += stats.output;
    if (!g.title && stats.title) g.title = stats.title;
    if (stats.lastTs > g.lastTs) g.lastTs = stats.lastTs;
    if (convId !== rootId) g.children.add(convId);
    for (const [model, mt] of stats.models.entries()) {
      g.models.set(model, (g.models.get(model) || 0) + mt);
    }
  }

  const topConversations = [...rootGroups.values()]
    .map((g) => {
      const total = g.input + g.cache + g.output;
      const topModels = [...g.models.entries()]
        .filter(([m]) => m !== '未知模型')
        .sort((a, b) => b[1] - a[1])
        .map(([m]) => m);
      return {
        id: g.id,
        title: g.title || g.id.slice(0, 8),
        input: g.input,
        cache: g.cache,
        output: g.output,
        total,
        hitRate: calcHitRate(g.cache, g.input),
        models: topModels,
        childCount: g.children.size,
        lastTs: g.lastTs,
      };
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, 10);

  const codexByKey = new Map();
  for (const [fp, entry] of Object.entries(historyIndex.data.codex || {})) {
    const key = entry.sessionId || fp;
    const prev = codexByKey.get(key);
    const score = entry.prevTotal?.input || 0;
    if (!prev || score >= (prev.prevTotal?.input || 0)) {
      codexByKey.set(key, entry);
    }
  }

  let codexSessions = 0;
  let codexTotalIn = 0;
  let codexCached = 0;
  let codexOutput = 0;
  for (const entry of codexByKey.values()) {
    let sIn = 0;
    let sCached = 0;
    let sOut = 0;
    for (const dKey of dateSet) {
      const d = entry.daily?.[dKey];
      if (!d) continue;
      sIn += d.input || 0;
      sCached += d.cached || 0;
      sOut += d.output || 0;
    }
    if (sIn + sCached + sOut > 0) {
      codexSessions += 1;
      codexTotalIn += sIn;
      codexCached += sCached;
      codexOutput += sOut;
    }
  }
  const codexUncached = Math.max(0, codexTotalIn - codexCached);
  const codexTotal = codexTotalIn + codexOutput;
  const codexHitRate = codexTotalIn > 0 ? (codexCached / codexTotalIn) * 100 : null;
  const rateLimits = readLatestCodexRateLimits(env, { nowMs });

  const divisor = range === '1d' ? Math.max(1, nowHour + 1) : daysCount;
  const summary = {
    hasData,
    total: hasData ? totalTokens : 0,
    input: hasData ? totalInput : 0,
    cache: hasData ? totalCache : 0,
    output: hasData ? totalOutput : 0,
    hitRate: hasData ? calcHitRate(totalCache, totalInput) : null,
    conversationCount: rootGroups.size,
    turnCount: totalTurns,
    avgPerUnit: hasData ? totalTokens / divisor : 0,
    unitLabel: range === '1d' ? '时均' : '日均',
  };

  const codex = {
    sessions: codexSessions,
    uncachedInput: codexUncached,
    cached: codexCached,
    output: codexOutput,
    total: codexTotal,
    hitRate: codexHitRate,
    rateLimits,
  };

  const etag = [
    range,
    todayKey,
    nowHour,
    summary.total,
    summary.conversationCount,
    codex.total,
    codex.sessions,
    rateLimits?.capturedAt ?? 'none',
    rateLimits?.usedPercent ?? 'none',
    topConversations[0]?.id ?? 'none',
    topConversations[0]?.total ?? 0,
  ].join('|');

  return {
    range,
    available: true,
    etag,
    summary,
    series,
    models,
    codex,
    topConversations,
    updatedAt: new Date(nowMs).toISOString(),
  };
}
