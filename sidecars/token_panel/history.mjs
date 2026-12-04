import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { calcBucketCost, calcModelCost, defaultPricingConfig, isOffPeakForModel, isSafeModelKey } from './pricing.mjs';
import {
  extractCodexRolloutModel,
  parseCodexToolCall,
  parseToolCallDescriptor,
  sniffExternalMcpResult,
  unwrapJsonString,
} from './providers.mjs';
import {
  ANCHOR_BYTES,
  calcHitRate,
  createFullTranscriptResolver,
  extractCodexSessionId,
  extractJsonObject,
  extractPrompt,
  ID_RE,
  isStepContentTruncated,
  locateTranscript,
  num,
  parseCodexStepPayload,
  readExact,
  readLatestCodexRateLimits,
  readSwarmMembers,
  safeReaddir,
} from './transcript.mjs';

const SCHEMA_VERSION = 2;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_SCAN_AGE_DAYS = 32;
const DAILY_RETENTION_DAYS = 90;
const HOURLY_RETENTION_HOURS = 48;
const SAVE_DEBOUNCE_MS = 5_000;

const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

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

function resolveDataDir(env = process.env) {
  return (
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    env.ANTIGRAVITY_PLUGIN_DATA ||
    env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-meter')
  );
}

/**
 * Resolve the legacy v1 persistent index file location (preserved for rollback/compatibility).
 */
export function getIndexFilePath(env = process.env) {
  return join(resolveDataDir(env), 'usage-index.v1.json');
}

/**
 * Resolve the v2 persistent index file location (model-aware hourly buckets & MCP history).
 */
export function getIndexV2FilePath(env = process.env) {
  return join(resolveDataDir(env), 'usage-index.v2.json');
}

function emptyIndex() {
  return {
    schemaVersion: SCHEMA_VERSION,
    conversations: Object.create(null),
    codex: Object.create(null),
  };
}

function emptyConvEntry(filePath) {
  return {
    filePath,
    ino: 0,
    size: 0,
    offset: 0,
    lineCount: 0,
    mtimeMs: 0,
    headHex: '',
    tailHex: '',
    title: '',
    firstTs: 0,
    lastTs: 0,
    membersMtimeMs: 0,
    subagentIds: [],
    swarmIds: [],
    pendingTools: [],
    daily: Object.create(null),
    hourly: Object.create(null),
    mcpEvents: [],
    codexEvents: [],
    codexJobs: Object.create(null),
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
    currentModel: null,
    lastTs: 0,
    prevTotal: { input: 0, cached: 0, output: 0 },
    daily: {},
    hourly: {},
  };
}

function safeKey(raw) {
  if (typeof raw !== 'string') return '未知模型';
  const t = raw.trim();
  if (!t || !isSafeModelKey(t)) return '未知模型';
  return t;
}

function addOffPeak(bucket, inTok, cacheTok, outTok) {
  if (!bucket.offPeak) {
    bucket.offPeak = { input: 0, cache: 0, output: 0 };
  }
  bucket.offPeak.input += inTok ?? 0;
  bucket.offPeak.cache += cacheTok ?? 0;
  bucket.offPeak.output += outTok ?? 0;
}

function validateModelBuckets(modelsObj, cachedField = 'cache', includeCacheWrite = false) {
  if (!isPlainObj(modelsObj)) return null;
  const out = Object.create(null);
  for (const [k, mv] of Object.entries(modelsObj)) {
    if (!isPlainObj(mv)) return null;
    if (!isFiniteNonNeg(mv.input) || !isFiniteNonNeg(mv[cachedField]) || !isFiniteNonNeg(mv.output)) {
      return null;
    }
    const key = safeKey(k);
    const prev = out[key] || { input: 0, [cachedField]: 0, output: 0, ...(includeCacheWrite ? { cacheWrite: 0 } : {}) };
    prev.input += mv.input;
    prev[cachedField] += mv[cachedField];
    prev.output += mv.output;
    if (includeCacheWrite && isFiniteNonNeg(mv.cacheWrite)) {
      prev.cacheWrite += mv.cacheWrite;
    }
    if (mv.offPeak !== undefined) {
      if (!isPlainObj(mv.offPeak)) return null;
      const opCached = mv.offPeak[cachedField] ?? mv.offPeak.cache;
      if (!isFiniteNonNeg(mv.offPeak.input) || !isFiniteNonNeg(opCached) || !isFiniteNonNeg(mv.offPeak.output)) {
        return null;
      }
      addOffPeak(prev, mv.offPeak.input, opCached, mv.offPeak.output);
    }
    out[key] = prev;
  }
  return out;
}

function validateMcpEvent(ev) {
  if (!isPlainObj(ev)) return false;
  if (!isSafeModelKey(ev.providerId) || typeof ev.dateKey !== 'string') return false;
  if (!isFiniteNonNeg(ev.ts) || !isFiniteNonNeg(ev.uncachedInput) || !isFiniteNonNeg(ev.cached) || !isFiniteNonNeg(ev.output)) {
    return false;
  }
  if (ev.cacheWrite !== undefined && !isFiniteNonNeg(ev.cacheWrite)) return false;
  return true;
}

function validateCodexEvent(ev) {
  if (!isPlainObj(ev)) return false;
  if (typeof ev.dateKey !== 'string') return false;
  if (!isFiniteNonNeg(ev.ts) || !isFiniteNonNeg(ev.input) || !isFiniteNonNeg(ev.cached) || !isFiniteNonNeg(ev.output)) {
    return false;
  }
  return true;
}

function validateConvEntry(entry) {
  if (!isPlainObj(entry) || typeof entry.filePath !== 'string') return false;
  if (!isFiniteNonNeg(entry.offset) || !isFiniteNonNeg(entry.size) || !isFiniteNonNeg(entry.mtimeMs)) return false;
  if (!isPlainObj(entry.daily) || !isPlainObj(entry.hourly)) return false;

  for (const day of Object.values(entry.daily)) {
    if (!isPlainObj(day) || !isFiniteNonNeg(day.turns ?? 0)) return false;
    if (!isPlainObj(day.models)) return false;
    const validModels = validateModelBuckets(day.models, 'cache', false);
    if (!validModels) return false;
    day.models = validModels;
  }

  for (const hour of Object.values(entry.hourly)) {
    if (!isPlainObj(hour)) return false;
    if (hour.models !== undefined) {
      if (!isPlainObj(hour.models)) return false;
      const validModels = validateModelBuckets(hour.models, 'cache', false);
      if (!validModels) return false;
      hour.models = validModels;
    } else if (!isFiniteNonNeg(hour.input) || !isFiniteNonNeg(hour.cache) || !isFiniteNonNeg(hour.output)) {
      return false;
    }
  }

  if (!Array.isArray(entry.mcpEvents)) return false;
  for (const ev of entry.mcpEvents) {
    if (!validateMcpEvent(ev)) return false;
  }

  if (!Array.isArray(entry.codexEvents)) return false;
  for (const ev of entry.codexEvents) {
    if (!validateCodexEvent(ev)) return false;
  }

  entry.lineCount = isFiniteNonNeg(entry.lineCount) ? entry.lineCount : 0;
  if (!isPlainObj(entry.codexJobs)) entry.codexJobs = Object.create(null);
  if (!Array.isArray(entry.pendingTools)) entry.pendingTools = [];
  if (!Array.isArray(entry.subagentIds)) entry.subagentIds = [];
  if (!Array.isArray(entry.swarmIds)) entry.swarmIds = [];
  return true;
}

function validateCodexEntry(entry) {
  if (!isPlainObj(entry) || typeof entry.filePath !== 'string') return false;
  if (!isFiniteNonNeg(entry.offset) || !isFiniteNonNeg(entry.size) || !isFiniteNonNeg(entry.mtimeMs)) return false;
  if (!isPlainObj(entry.daily) || !isPlainObj(entry.hourly)) return false;
  if (!isPlainObj(entry.prevTotal) || !isFiniteNonNeg(entry.prevTotal.input) || !isFiniteNonNeg(entry.prevTotal.cached) || !isFiniteNonNeg(entry.prevTotal.output)) {
    return false;
  }

  for (const bucketMap of [entry.daily, entry.hourly]) {
    for (const d of Object.values(bucketMap)) {
      if (!isPlainObj(d)) return false;
      if (d.models !== undefined) {
        const validModels = validateModelBuckets(d.models, 'cached', false);
        if (!validModels) return false;
        d.models = validModels;
      } else if (!isFiniteNonNeg(d.input) || !isFiniteNonNeg(d.cached) || !isFiniteNonNeg(d.output)) {
        return false;
      }
    }
  }
  return true;
}

function addModelDay(convEntry, dateKey, model, inTok, cacheTok, outTok, stepMs = 0) {
  if (!Object.prototype.hasOwnProperty.call(convEntry.daily, dateKey)) {
    convEntry.daily[dateKey] = { turns: 0, models: Object.create(null) };
  }
  const day = convEntry.daily[dateKey];
  if (!day.models) day.models = Object.create(null);
  const mKey = safeKey(model);
  if (!Object.prototype.hasOwnProperty.call(day.models, mKey)) {
    day.models[mKey] = { input: 0, cache: 0, output: 0 };
  }
  day.models[mKey].input += inTok;
  day.models[mKey].cache += cacheTok;
  day.models[mKey].output += outTok;
  if (isOffPeakForModel(mKey, stepMs)) {
    addOffPeak(day.models[mKey], inTok, cacheTok, outTok);
  }
}

function addHourModelBucket(hourlyMap, hourKey, model, inTok, cacheTok, outTok, stepMs = 0) {
  if (!Object.prototype.hasOwnProperty.call(hourlyMap, hourKey)) {
    hourlyMap[hourKey] = { models: Object.create(null) };
  }
  const bucket = hourlyMap[hourKey];
  if (!bucket.models) bucket.models = Object.create(null);
  const mKey = safeKey(model);
  if (!Object.prototype.hasOwnProperty.call(bucket.models, mKey)) {
    bucket.models[mKey] = { input: 0, cache: 0, output: 0 };
  }
  bucket.models[mKey].input += inTok;
  bucket.models[mKey].cache += cacheTok;
  bucket.models[mKey].output += outTok;
  if (isOffPeakForModel(mKey, stepMs)) {
    addOffPeak(bucket.models[mKey], inTok, cacheTok, outTok);
  }
}

function addCodexModelDay(dailyMap, dateKey, model, dIn, dCached, dOut) {
  if (!Object.prototype.hasOwnProperty.call(dailyMap, dateKey)) {
    dailyMap[dateKey] = { models: Object.create(null) };
  }
  const day = dailyMap[dateKey];
  if (!day.models) day.models = Object.create(null);
  const mKey = safeKey(model);
  if (!Object.prototype.hasOwnProperty.call(day.models, mKey)) {
    day.models[mKey] = { input: 0, cached: 0, output: 0 };
  }
  day.models[mKey].input += dIn;
  day.models[mKey].cached += dCached;
  day.models[mKey].output += dOut;
}

function popPendingTool(pendingTools, step) {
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

function recordMcpEvent(entry, dateKey, stepMs, ext) {
  if (!isSafeModelKey(ext.providerId)) return;
  if (!Array.isArray(entry.mcpEvents)) entry.mcpEvents = [];
  entry.mcpEvents.push({
    ts: Number.isFinite(stepMs) ? stepMs : 0,
    seq: entry.mcpEvents.length,
    dateKey,
    providerId: ext.providerId,
    displayName: ext.displayName,
    model: safeKey(ext.model),
    sessionId: typeof ext.sessionId === 'string' && ext.sessionId ? ext.sessionId : null,
    respKey: ext.respKey || null,
    callKey: ext.callKey || null,
    isCumulative: Boolean(ext.isCumulative),
    uncachedInput: ext.uncachedInput,
    cached: ext.cached,
    output: ext.output,
    cacheWrite: ext.cacheWrite || 0,
  });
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
      entry.lineCount = 0;
      changed = true;
    } else if (!isFiniteNonNeg(entry.lineCount)) {
      entry.lineCount = 0;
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
              onLine(JSON.parse(line), st.mtimeMs, entry.lineCount);
            } catch {
              // Skip malformed JSON line.
            }
            entry.lineCount += 1;
          }
          start = nl + 1;
        } else {
          const tailStr = chunk.subarray(start).toString('utf-8').trim();
          if (tailStr) {
            try {
              onLine(JSON.parse(tailStr), st.mtimeMs, entry.lineCount);
              entry.lineCount += 1;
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

function listRecentCodexFiles(sessionsDir, nowMs, existingCodex = {}) {
  if (!existsSync(sessionsDir)) return [];
  const cutoffMs = nowMs - MAX_SCAN_AGE_DAYS * DAY_MS;
  const recentDayDirs = new Set();
  const endMs = nowMs + DAY_MS;
  for (let t = cutoffMs; t <= endMs; t += DAY_MS / 2) {
    const d = new Date(t);
    recentDayDirs.add(`${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`);
    recentDayDirs.add(`${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`);
  }

  const fileSet = new Set();
  for (const key of recentDayDirs) {
    const dir = join(sessionsDir, ...key.split('/'));
    for (const name of safeReaddir(dir)) {
      if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
        fileSet.add(join(dir, name));
      }
    }
  }

  // Also keep already-indexed files and check older day directories whose directory mtime is recent
  for (const fp of Object.keys(existingCodex || {})) {
    if (existsSync(fp)) fileSet.add(fp);
  }
  for (const y of safeReaddir(sessionsDir, /^\d{4}$/)) {
    for (const m of safeReaddir(join(sessionsDir, y), /^\d{2}$/)) {
      for (const day of safeReaddir(join(sessionsDir, y, m), /^\d{2}$/)) {
        const key = `${y}/${m}/${day}`;
        if (recentDayDirs.has(key)) continue;
        const dir = join(sessionsDir, y, m, day);
        try {
          if (statSync(dir).mtimeMs < cutoffMs) {
            // Even if dir mtime didn't change on file content append, check files inside only if dir exists?
            // Note: on Windows/POSIX appending to an existing file updates file mtime, not always dir mtime.
            // Scanning rollout file stats in existing years/months is small; check file mtime when outside recentDayDirs.
          }
        } catch {
          continue;
        }
        for (const name of safeReaddir(dir)) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
          const fp = join(dir, name);
          if (fileSet.has(fp)) continue;
          try {
            if (statSync(fp).mtimeMs >= cutoffMs) fileSet.add(fp);
          } catch {
            // ignore unreadable file
          }
        }
      }
    }
  }

  return [...fileSet];
}

/**
 * Persistent incremental index for cross-conversation, external MCP, and Codex historical usage.
 */
export class HistoryIndex {
  constructor(indexPath = null) {
    this.indexPath = indexPath || getIndexV2FilePath();
    this.dirty = false;
    this.lastSavedAt = 0;
    this._writeSeq = 0;
    this.data = this._load();
  }

  _load() {
    try {
      if (!existsSync(this.indexPath)) return emptyIndex();
      const parsed = JSON.parse(readFileSync(this.indexPath, 'utf-8'));
      if (
        !isPlainObj(parsed) ||
        parsed.schemaVersion !== SCHEMA_VERSION ||
        !isPlainObj(parsed.conversations) ||
        !isPlainObj(parsed.codex)
      ) {
        return emptyIndex();
      }

      const out = emptyIndex();
      for (const [cid, entry] of Object.entries(parsed.conversations)) {
        if (ID_RE.test(cid) && validateConvEntry(entry)) {
          out.conversations[cid] = entry;
        }
      }
      for (const [fp, entry] of Object.entries(parsed.codex)) {
        if (validateCodexEntry(entry)) {
          out.codex[fp] = entry;
        }
      }
      return out;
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
        if (Array.isArray(entry.mcpEvents)) {
          entry.mcpEvents = entry.mcpEvents.filter((ev) => ev && ev.dateKey >= minDateKey);
        }
        if (Array.isArray(entry.codexEvents)) {
          entry.codexEvents = entry.codexEvents.filter((ev) => ev && ev.dateKey >= minDateKey);
        }
      }
    }
  }

  save(force = false, nowMs = Date.now()) {
    if (!this.dirty && !force) return false;
    if (!force && nowMs - this.lastSavedAt < SAVE_DEBOUNCE_MS) return false;

    this._prune(nowMs);
    this._writeSeq += 1;
    const tmpPath = `${this.indexPath}.${process.pid}.${this._writeSeq}.tmp`;
    let fd;
    try {
      mkdirSync(dirname(this.indexPath), { recursive: true });
      const buf = Buffer.from(JSON.stringify(this.data), 'utf-8');
      fd = openSync(tmpPath, 'w');
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written);
      }
      try {
        fsyncSync(fd);
      } catch {
        // ignore fsync unsupported
      }
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, this.indexPath);
      this.dirty = false;
      this.lastSavedAt = nowMs;
      return true;
    } catch {
      // Preserve previous intact index and keep dirty=true so next save retries atomically.
      return false;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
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

        const resolveFullStep = createFullTranscriptResolver(loc.transcriptPath);
        const res = readIncrementalLines(
          loc.transcriptPath,
          entry,
          (e, fp, ino) => {
            Object.assign(e, emptyConvEntry(fp), { ino });
          },
          (step, fileMtime, lineIndex) => {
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
              entry.pendingTools = [];
              return;
            }

            if (step.type === 'PLANNER_RESPONSE') {
              entry.pendingTools = Array.isArray(step.tool_calls) ? step.tool_calls.slice() : [];
            } else if (step.type === 'CHECKPOINT' || step.type === 'ERROR_MESSAGE' || (step.type !== 'GENERIC' && step.status === 'CANCELED')) {
              entry.pendingTools = [];
            }

            if (step.type === 'GENERIC') {
              const tool = popPendingTool(entry.pendingTools, step);
              if (step.status === 'CANCELED' || step.status === 'ERROR') {
                return;
              }
              const content = typeof step.content === 'string' ? step.content : '';
              const marker = 'Created the following subagent:';
              const idx = content.indexOf(marker);
              const toolName = unwrapJsonString(tool?.name);
              if (toolName === 'invoke_subagent' || idx >= 0) {
                const obj = extractJsonObject(content, idx >= 0 ? idx + marker.length : 0);
                const cid = obj?.conversationId;
                if (typeof cid === 'string' && ID_RE.test(cid) && cid !== convId && !entry.subagentIds.includes(cid)) {
                  entry.subagentIds.push(cid);
                }
              } else {
                const codexCall = parseCodexToolCall(tool);
                if (codexCall) {
                  const { obj } = parseCodexStepPayload(step, lineIndex, resolveFullStep);
                  const args = codexCall.args || {};
                  const jobId =
                    (typeof obj?.job_id === 'string' && obj.job_id.trim()) ||
                    unwrapJsonString(args.job_id) ||
                    null;
                  if (!isPlainObj(entry.codexJobs)) entry.codexJobs = Object.create(null);
                  const jobMeta = jobId && isSafeModelKey(jobId) ? entry.codexJobs[jobId] || null : null;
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

                  if (obj?.status === 'running' && jobId && isSafeModelKey(jobId)) {
                    const keys = Object.keys(entry.codexJobs);
                    if (keys.length >= 128 && !Object.prototype.hasOwnProperty.call(entry.codexJobs, jobId)) {
                      delete entry.codexJobs[keys[0]];
                    }
                    entry.codexJobs[jobId] = {
                      tool: jobMeta?.tool || codexCall.tool,
                      model: respModel,
                      sessionId,
                    };
                  }

                  const u = obj?.usage;
                  if (u && typeof u === 'object') {
                    const ci = num(u.input_tokens);
                    const cc = num(u.cached_input_tokens);
                    const co = num(u.output_tokens);
                    if ((ci !== null || cc !== null || co !== null) && ((ci ?? 0) + (cc ?? 0) + (co ?? 0) > 0)) {
                      const stepCallId =
                        unwrapJsonString(step.tool_call_id || step.call_id) ||
                        unwrapJsonString(tool?.id || tool?.call_id || tool?.tool_call_id) ||
                        null;
                      if (!Array.isArray(entry.codexEvents)) entry.codexEvents = [];
                      entry.codexEvents.push({
                        ts: Number.isFinite(stepMs) ? stepMs : 0,
                        seq: entry.codexEvents.length,
                        dateKey: dKey,
                        sessionId,
                        callKey: stepCallId ? `call:${stepCallId}` : null,
                        model: safeKey(respModel),
                        input: ci ?? 0,
                        cached: cc ?? 0,
                        output: co ?? 0,
                      });
                    }
                  }
                } else {
                  let ext = sniffExternalMcpResult(tool, step);
                  if (!ext && isStepContentTruncated(step)) {
                    const desc = parseToolCallDescriptor(tool);
                    if (desc?.isMcp) {
                      const fullStep = resolveFullStep(step, lineIndex);
                      if (fullStep) ext = sniffExternalMcpResult(tool, fullStep, desc);
                    }
                  }
                  if (ext) {
                    recordMcpEvent(entry, dKey, stepMs, ext);
                  }
                }
              }
            }

            const inTok = num(step.input_tokens);
            const cacheTok = num(step.cache_read_tokens);
            const outTok = num(step.output_tokens);
            if (inTok !== null || cacheTok !== null || outTok !== null) {
              const model = safeKey(step.model);
              addModelDay(entry, dKey, model, inTok ?? 0, cacheTok ?? 0, outTok ?? 0, stepMs);
              if (hKey) addHourModelBucket(entry.hourly, hKey, model, inTok ?? 0, cacheTok ?? 0, outTok ?? 0, stepMs);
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
    const codexFiles = listRecentCodexFiles(sessionsDir, nowMs, this.data.codex);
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

          const foundModel = extractCodexRolloutModel(step);
          if (foundModel) entry.currentModel = foundModel;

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
              addCodexModelDay(entry.daily, dKey, entry.currentModel, dIn, dCached, dOut);

              if (stepMs >= minHourMs) {
                const hKey = localHourKey(stepMs);
                addCodexModelDay(entry.hourly, hKey, entry.currentModel, dIn, dCached, dOut);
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

function addToModelAcc(map, model, inTok, cacheTok, outTok, cacheWriteTok = 0, offPeak = null) {
  const key = safeKey(model);
  if (!map.has(key)) map.set(key, { input: 0, cache: 0, output: 0, cacheWrite: 0 });
  const acc = map.get(key);
  acc.input += inTok;
  acc.cache += cacheTok;
  acc.output += outTok;
  acc.cacheWrite += cacheWriteTok;
  if (offPeak) {
    addOffPeak(acc, offPeak.input, offPeak.cache, offPeak.output);
  }
}

function codexEntryHasKnownModel(entry) {
  if (!entry) return false;
  if (entry.currentModel && entry.currentModel !== '未知模型') return true;
  for (const d of Object.values(entry.daily || {})) {
    if (d?.models && Object.keys(d.models).some((k) => k && k !== '未知模型')) return true;
  }
  return false;
}

function isBetterCodexEntry(cand, prev) {
  if (!prev) return true;
  const cTotal = (cand.prevTotal?.input || 0) + (cand.prevTotal?.output || 0);
  const pTotal = (prev.prevTotal?.input || 0) + (prev.prevTotal?.output || 0);
  if (cTotal !== pTotal) return cTotal > pTotal;
  if ((cand.prevTotal?.output || 0) !== (prev.prevTotal?.output || 0)) {
    return (cand.prevTotal?.output || 0) > (prev.prevTotal?.output || 0);
  }
  if ((cand.prevTotal?.cached || 0) !== (prev.prevTotal?.cached || 0)) {
    return (cand.prevTotal?.cached || 0) > (prev.prevTotal?.cached || 0);
  }
  const cRich = codexEntryHasKnownModel(cand) ? 1 : 0;
  const pRich = codexEntryHasKnownModel(prev) ? 1 : 0;
  if (cRich !== pRich) return cRich > pRich;
  return (cand.lastTs || 0) > (prev.lastTs || 0);
}

/**
 * Aggregate historical Antigravity, external MCP & Codex token usage and estimated costs for `1d`, `7d`, or `30d`.
 */
export function computeHistory(rangeInput, historyIndex, appDataDirs, env = process.env, nowMs = Date.now(), pricingConfig = null) {
  const cfg = pricingConfig || defaultPricingConfig();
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
        _models: new Map(),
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
        _models: new Map(),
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
    const convModelUsage = new Map();

    for (const dKey of dateKeys) {
      const day = entry.daily?.[dKey];
      if (!day) continue;
      convTurns += day.turns || 0;
      let dayHasTok = false;
      for (const [rawModel, m] of Object.entries(day.models || {})) {
        const model = safeKey(rawModel);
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
        addToModelAcc(convModelUsage, model, mi, mc, mo, 0, m.offPeak);
        addToModelAcc(modelAgg, model, mi, mc, mo, 0, m.offPeak);

        if (range !== '1d') {
          const slot = seriesMap.get(dKey);
          if (slot) {
            slot.input += mi;
            slot.cache += mc;
            slot.output += mo;
            addToModelAcc(slot._models, model, mi, mc, mo, 0, m.offPeak);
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
        if (!slot) continue;
        if (hb.models && typeof hb.models === 'object') {
          for (const [rawModel, m] of Object.entries(hb.models)) {
            const model = safeKey(rawModel);
            const mi = m.input || 0;
            const mc = m.cache || 0;
            const mo = m.output || 0;
            if (mi + mc + mo <= 0) continue;
            slot.input += mi;
            slot.cache += mc;
            slot.output += mo;
            addToModelAcc(slot._models, model, mi, mc, mo, 0, m.offPeak);
          }
        } else {
          const mi = hb.input || 0;
          const mc = hb.cache || 0;
          const mo = hb.output || 0;
          if (mi + mc + mo > 0) {
            slot.input += mi;
            slot.cache += mc;
            slot.output += mo;
            addToModelAcc(slot._models, '未知模型', mi, mc, mo);
          }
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
        modelUsage: convModelUsage,
        title: entry.title || '',
        lastTs: entry.lastTs || 0,
      });
    }
  }

  for (const slot of series) {
    slot.total = slot.input + slot.cache + slot.output;
    slot.hitRate = slot.total > 0 ? calcHitRate(slot.cache, slot.input) : null;
    slot.cost = calcBucketCost(slot._models, cfg);
    delete slot._models;
    if (slot._convIds) {
      slot.conversations = slot._convIds.size;
      delete slot._convIds;
    }
  }

  const totalTokens = totalInput + totalCache + totalOutput;
  const hasData = totalTokens > 0;
  const summaryCost = hasData ? calcBucketCost(modelAgg, cfg) : calcBucketCost({}, cfg);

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
        cost: calcModelCost(model, m, cfg),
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
        modelUsage: new Map(),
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
    for (const [model, mv] of stats.modelUsage.entries()) {
      addToModelAcc(g.modelUsage, model, mv.input, mv.cache, mv.output, 0, mv.offPeak);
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
        cost: calcBucketCost(g.modelUsage, cfg),
        models: topModels,
        childCount: g.children.size,
        lastTs: g.lastTs,
      };
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, 10);

  // External Provider: Codex (native rollout logs + ephemeral transcript fallback)
  const codexByKey = new Map();
  for (const [fp, entry] of Object.entries(historyIndex.data.codex || {})) {
    const key = entry.sessionId || fp;
    const prev = codexByKey.get(key);
    if (isBetterCodexEntry(entry, prev)) {
      codexByKey.set(key, entry);
    }
  }

  let codexSessions = 0;
  let codexTotalIn = 0;
  let codexCached = 0;
  let codexOutput = 0;
  const codexByModel = new Map();
  let codexHasUnknownModel = false;
  const rolloutSessionIds = new Set();

  for (const entry of codexByKey.values()) {
    if (entry.sessionId && ((entry.prevTotal?.input || 0) + (entry.prevTotal?.output || 0) > 0)) {
      rolloutSessionIds.add(entry.sessionId);
    }
    let sIn = 0;
    let sCached = 0;
    let sOut = 0;
    for (const dKey of dateSet) {
      const d = entry.daily?.[dKey];
      if (!d) continue;
      if (d.models && typeof d.models === 'object') {
        for (const [rawName, mv] of Object.entries(d.models)) {
          const mName = safeKey(rawName);
          const mi = mv.input || 0;
          const mc = mv.cached || 0;
          const mo = mv.output || 0;
          if (mi + mc + mo <= 0) continue;
          sIn += mi;
          sCached += mc;
          sOut += mo;
          if (mName === '未知模型') codexHasUnknownModel = true;
          addToModelAcc(codexByModel, mName, Math.max(0, mi - mc), mc, mo);
        }
      } else {
        const mi = d.input || 0;
        const mc = d.cached || 0;
        const mo = d.output || 0;
        if (mi + mc + mo > 0) {
          sIn += mi;
          sCached += mc;
          sOut += mo;
          codexHasUnknownModel = true;
          addToModelAcc(codexByModel, '未知模型', Math.max(0, mi - mc), mc, mo);
        }
      }
    }
    if (sIn + sCached + sOut > 0) {
      codexSessions += 1;
      codexTotalIn += sIn;
      codexCached += sCached;
      codexOutput += sOut;
    }
  }

  const allCodexTranscriptEvents = [];
  for (const [convId, entry] of Object.entries(conversations)) {
    if (!Array.isArray(entry.codexEvents)) continue;
    for (const ev of entry.codexEvents) {
      if (ev.sessionId && rolloutSessionIds.has(ev.sessionId)) continue;
      allCodexTranscriptEvents.push({ convId, ev });
    }
  }
  allCodexTranscriptEvents.sort((a, b) => {
    const ta = a.ev.ts > 0 ? a.ev.ts : Number.MAX_SAFE_INTEGER;
    const tb = b.ev.ts > 0 ? b.ev.ts : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    if ((a.ev.seq || 0) !== (b.ev.seq || 0)) return (a.ev.seq || 0) - (b.ev.seq || 0);
    return a.convId < b.convId ? -1 : a.convId > b.convId ? 1 : 0;
  });

  const ephemeralCumBySid = new Map();
  const seenAnonCodexKeys = new Set();
  const ephemeralSessionsInRange = new Set();

  for (const { convId, ev } of allCodexTranscriptEvents) {
    let dIn = ev.input;
    let dCached = ev.cached;
    let dOut = ev.output;
    let sessionKey;

    if (ev.sessionId) {
      const prev = ephemeralCumBySid.get(ev.sessionId) || { input: 0, cached: 0, output: 0 };
      dIn = Math.max(0, ev.input - prev.input);
      dCached = Math.max(0, ev.cached - prev.cached);
      dOut = Math.max(0, ev.output - prev.output);
      ephemeralCumBySid.set(ev.sessionId, {
        input: Math.max(prev.input, ev.input),
        cached: Math.max(prev.cached, ev.cached),
        output: Math.max(prev.output, ev.output),
      });
      sessionKey = `sid:${ev.sessionId}`;
    } else if (ev.callKey) {
      const scoped = `${convId}:${ev.callKey}`;
      if (seenAnonCodexKeys.has(scoped)) continue;
      seenAnonCodexKeys.add(scoped);
      sessionKey = `anon:${scoped}`;
    } else {
      sessionKey = `anon:${convId}:${ev.seq}`;
    }

    if (!dateSet.has(ev.dateKey)) continue;
    if (dIn + dCached + dOut <= 0) continue;

    ephemeralSessionsInRange.add(sessionKey);
    codexTotalIn += dIn;
    codexCached += dCached;
    codexOutput += dOut;
    const mName = safeKey(ev.model);
    if (mName === '未知模型') codexHasUnknownModel = true;
    addToModelAcc(codexByModel, mName, Math.max(0, dIn - dCached), dCached, dOut);
  }
  codexSessions += ephemeralSessionsInRange.size;
  const codexUncached = Math.max(0, codexTotalIn - codexCached);
  const codexTotal = codexTotalIn + codexOutput;
  const codexHitRate = codexTotalIn > 0 ? (codexCached / codexTotalIn) * 100 : null;
  const rateLimits = readLatestCodexRateLimits(env, { nowMs });
  const codexDefaultModel = cfg?.providerDefaultModels?.codex || null;
  const codexCost = calcBucketCost(codexByModel, cfg, { fallbackModel: codexDefaultModel });
  const codexModels = [...codexByModel.entries()]
    .filter(([m]) => m !== '未知模型')
    .map(([model, mv]) => ({
      model,
      input: mv.input,
      cache: mv.cache,
      output: mv.output,
      total: mv.input + mv.cache + mv.output,
      hitRate: calcHitRate(mv.cache, mv.input),
      cost: calcModelCost(model, mv, cfg),
    }))
    .filter((m) => m.total > 0)
    .sort((a, b) => b.total - a.total);

  const codex = {
    id: 'codex',
    displayName: 'Codex',
    kind: 'builtin',
    sessions: codexSessions,
    uncachedInput: codexUncached,
    cached: codexCached,
    output: codexOutput,
    total: codexTotal,
    hitRate: codexHitRate,
    models: codexModels,
    defaultModel: codexDefaultModel,
    needsDefaultModel: codexSessions > 0 && codexHasUnknownModel && !codexDefaultModel,
    cost: codexCost,
    rateLimits,
  };

  // External Providers: Generic sniffed MCP usage aggregated in chronological event order across all conversations
  const allMcpEvents = [];
  for (const [convId, entry] of Object.entries(conversations)) {
    if (!Array.isArray(entry.mcpEvents)) continue;
    for (const ev of entry.mcpEvents) {
      allMcpEvents.push({ convId, ev });
    }
  }
  allMcpEvents.sort((a, b) => {
    const ta = a.ev.ts > 0 ? a.ev.ts : Number.MAX_SAFE_INTEGER;
    const tb = b.ev.ts > 0 ? b.ev.ts : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    if ((a.ev.seq || 0) !== (b.ev.seq || 0)) return (a.ev.seq || 0) - (b.ev.seq || 0);
    return a.convId < b.convId ? -1 : a.convId > b.convId ? 1 : 0;
  });

  const mcpAgg = new Map();
  for (const { convId, ev } of allMcpEvents) {
    if (!isSafeModelKey(ev.providerId)) continue;
    if (!mcpAgg.has(ev.providerId)) {
      mcpAgg.set(ev.providerId, {
        id: ev.providerId,
        displayName: ev.displayName || ev.providerId.replace(/^mcp:/, ''),
        calls: 0,
        convRoots: new Set(),
        uncachedInput: 0,
        cached: 0,
        output: 0,
        cacheWrite: 0,
        byModel: new Map(),
        hasUnknownModel: false,
        seenRespKeys: new Set(),
        seenCallKeys: new Set(),
        cumPrevBySid: new Map(),
      });
    }
    const g = mcpAgg.get(ev.providerId);
    if (ev.displayName) g.displayName = ev.displayName;

    // Shared upstream response deduplication: advance cumulative watermark even if respKey was already billed
    if (ev.respKey && g.seenRespKeys.has(ev.respKey)) {
      if (ev.isCumulative && ev.sessionId) {
        const prev = g.cumPrevBySid.get(ev.sessionId) || { input: 0, cached: 0, output: 0, cacheWrite: 0 };
        g.cumPrevBySid.set(ev.sessionId, {
          input: Math.max(prev.input, ev.uncachedInput),
          cached: Math.max(prev.cached, ev.cached),
          output: Math.max(prev.output, ev.output),
          cacheWrite: Math.max(prev.cacheWrite, ev.cacheWrite || 0),
        });
      }
      continue;
    }
    if (ev.respKey) g.seenRespKeys.add(ev.respKey);

    let addIn = ev.uncachedInput;
    let addCached = ev.cached;
    let addOut = ev.output;
    let addCacheWrite = ev.cacheWrite || 0;

    if (ev.isCumulative && ev.sessionId) {
      const prev = g.cumPrevBySid.get(ev.sessionId) || { input: 0, cached: 0, output: 0, cacheWrite: 0 };
      addIn = Math.max(0, ev.uncachedInput - prev.input);
      addCached = Math.max(0, ev.cached - prev.cached);
      addOut = Math.max(0, ev.output - prev.output);
      addCacheWrite = Math.max(0, (ev.cacheWrite || 0) - prev.cacheWrite);
      g.cumPrevBySid.set(ev.sessionId, {
        input: Math.max(prev.input, ev.uncachedInput),
        cached: Math.max(prev.cached, ev.cached),
        output: Math.max(prev.output, ev.output),
        cacheWrite: Math.max(prev.cacheWrite, ev.cacheWrite || 0),
      });
    } else if (ev.callKey) {
      const scoped = `${convId}:${ev.callKey}`;
      if (g.seenCallKeys.has(scoped)) continue;
      g.seenCallKeys.add(scoped);
      if (ev.sessionId) {
        const prev = g.cumPrevBySid.get(ev.sessionId) || { input: 0, cached: 0, output: 0, cacheWrite: 0 };
        g.cumPrevBySid.set(ev.sessionId, {
          input: Math.max(prev.input, ev.uncachedInput),
          cached: Math.max(prev.cached, ev.cached),
          output: Math.max(prev.output, ev.output),
          cacheWrite: Math.max(prev.cacheWrite, ev.cacheWrite || 0),
        });
      }
    } else if (ev.sessionId) {
      const prev = g.cumPrevBySid.get(ev.sessionId) || { input: 0, cached: 0, output: 0, cacheWrite: 0 };
      g.cumPrevBySid.set(ev.sessionId, {
        input: Math.max(prev.input, ev.uncachedInput),
        cached: Math.max(prev.cached, ev.cached),
        output: Math.max(prev.output, ev.output),
        cacheWrite: Math.max(prev.cacheWrite, ev.cacheWrite || 0),
      });
    }

    if (!dateSet.has(ev.dateKey)) continue;

    g.calls += 1;
    g.convRoots.add(rootOf(convId));
    if (addIn + addCached + addOut + addCacheWrite <= 0) continue;

    g.uncachedInput += addIn;
    g.cached += addCached;
    g.output += addOut;
    g.cacheWrite += addCacheWrite;

    const mName = safeKey(ev.model);
    if (mName === '未知模型') g.hasUnknownModel = true;
    const effectiveModel = mName === '未知模型' ? (cfg?.providerDefaultModels?.[g.id] || null) : mName;
    const evOffPeak = isOffPeakForModel(effectiveModel, ev.ts)
      ? { input: addIn, cache: addCached, output: addOut }
      : null;
    addToModelAcc(g.byModel, mName, addIn, addCached, addOut, addCacheWrite, evOffPeak);
  }

  const mcpExternalProviders = [...mcpAgg.values()]
    .filter((g) => g.uncachedInput + g.cached + g.output + g.cacheWrite > 0)
    .map((g) => {
      const defaultModel = cfg?.providerDefaultModels?.[g.id] || null;
      const total = g.uncachedInput + g.cached + g.output + g.cacheWrite;
      const pModels = [...g.byModel.entries()]
        .filter(([m]) => m !== '未知模型')
        .map(([model, mv]) => {
          const cost = calcModelCost(model, mv, cfg);
          if (mv.cacheWrite > 0) {
            cost.hasCacheWrite = true;
            if (cost.priced) cost.status = 'partial';
          }
          return {
            model,
            input: mv.input,
            cache: mv.cache,
            output: mv.output,
            cacheWrite: mv.cacheWrite,
            total: mv.input + mv.cache + mv.output + mv.cacheWrite,
            hitRate: calcHitRate(mv.cache, mv.input),
            cost,
          };
        })
        .filter((m) => m.total > 0)
        .sort((a, b) => b.total - a.total);
      return {
        id: g.id,
        displayName: g.displayName,
        kind: 'mcp',
        sessions: g.convRoots.size,
        calls: g.calls,
        uncachedInput: g.uncachedInput,
        cached: g.cached,
        output: g.output,
        cacheWrite: g.cacheWrite,
        total,
        hitRate: calcHitRate(g.cached, g.uncachedInput),
        models: pModels,
        defaultModel,
        needsDefaultModel: g.hasUnknownModel && !defaultModel,
        hasCacheWrite: g.cacheWrite > 0,
        cost: calcBucketCost(g.byModel, cfg, { fallbackModel: defaultModel }),
        rateLimits: null,
      };
    })
    .sort((a, b) => b.total - a.total);

  const externalProviders = [];
  if (codex.sessions > 0 || typeof codex.rateLimits?.usedPercent === 'number') {
    externalProviders.push(codex);
  }
  externalProviders.push(...mcpExternalProviders);

  const divisor = range === '1d' ? Math.max(1, nowHour + 1) : daysCount;
  const summary = {
    hasData,
    total: hasData ? totalTokens : 0,
    input: hasData ? totalInput : 0,
    cache: hasData ? totalCache : 0,
    output: hasData ? totalOutput : 0,
    hitRate: hasData ? calcHitRate(totalCache, totalInput) : null,
    cost: summaryCost,
    conversationCount: rootGroups.size,
    turnCount: totalTurns,
    avgPerUnit: hasData ? totalTokens / divisor : 0,
    avgCostPerUnit: hasData && typeof summaryCost.usd === 'number' ? summaryCost.usd / divisor : null,
    unitLabel: range === '1d' ? '时均' : '日均',
  };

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

  const etag = createHash('sha256')
    .update(JSON.stringify({
      range,
      todayKey,
      nowHour,
      summary,
      series,
      models,
      codex,
      externalProviders,
      topConversations,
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
    range,
    available: true,
    etag,
    summary,
    series,
    models,
    codex,
    externalProviders,
    unpricedModels,
    unboundProviders,
    topConversations,
    updatedAt: new Date(nowMs).toISOString(),
  };
}
