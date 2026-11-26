import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { computeHistory, HistoryIndex, localDateKey, localHourKey } from '../sidecars/token_panel/history.mjs';
import { resetRateLimitsCache } from '../sidecars/token_panel/transcript.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tm-hist-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetRateLimitsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
});

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
}

describe('HistoryIndex & computeHistory', () => {
  it('splits cross-midnight conversation steps into exact local dates & hours', () => {
    const appData = makeTempDir();
    const indexDir = makeTempDir();
    const indexPath = join(indexDir, 'usage-index.v1.json');
    const convId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    // Local timestamps: 2026-11-25 23:30 and 2026-11-26 00:30
    const tsDay1 = new Date(2026, 10, 25, 23, 30, 0).toISOString();
    const tsDay2 = new Date(2026, 10, 26, 0, 30, 0).toISOString();
    const nowMs = new Date(2026, 10, 26, 10, 0, 0).getTime();

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: tsDay1, content: '<USER_REQUEST>\nMidnight work\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', created_at: tsDay1, model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 200, output_tokens: 50 },
      { type: 'USER_INPUT', created_at: tsDay2, content: 'Continue morning' },
      { type: 'PLANNER_RESPONSE', created_at: tsDay2, model: 'gemini-4-neon-high', input_tokens: 300, cache_read_tokens: 700, output_tokens: 100 },
    ]);

    const idx = new HistoryIndex(indexPath);
    const res1d = computeHistory('1d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(res1d.series.length, 24);
    assert.equal(res1d.summary.total, 1100);
    assert.equal(res1d.series[0].total, 1100);
    assert.equal(res1d.series[0].label, '00');

    const res7d = computeHistory('7d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(res7d.series.length, 7);
    assert.equal(res7d.summary.total, 1450);
    assert.equal(res7d.series[5].key, localDateKey(new Date(2026, 10, 25, 12, 0, 0).getTime()));
    assert.equal(res7d.series[5].total, 350);
    assert.equal(res7d.series[6].total, 1100);

    const res30d = computeHistory('30d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(res30d.series.length, 30);
    assert.equal(res30d.summary.total, 1450);
  });

  it('prevents double-counting across parent, subagent, and swarm while merging topConversations', () => {
    const appData = makeTempDir();
    const indexPath = join(makeTempDir(), 'usage-index.v1.json');
    const rootId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const subId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const swarmId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const nowMs = new Date(2026, 10, 26, 12, 0, 0).getTime();
    const ts = new Date(2026, 10, 26, 11, 0, 0).toISOString();

    writeJsonl(join(appData, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: ts, content: 'Main task' },
      { type: 'PLANNER_RESPONSE', created_at: ts, model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100 },
      { type: 'GENERIC', created_at: ts, content: `Created the following subagent: {"conversationId":"${subId}"}` },
    ]);
    writeJsonl(join(appData, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: ts, content: 'Sub task' },
      { type: 'PLANNER_RESPONSE', created_at: ts, model: 'gemini-3-flash', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'GENERIC', created_at: ts, content: `Created the following subagent: {"conversationId":"${rootId}"}` }, // cycle back
    ]);
    writeJsonl(join(appData, 'brain', swarmId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: ts, content: 'Swarm task' },
      { type: 'PLANNER_RESPONSE', created_at: ts, model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 0, output_tokens: 20 },
    ]);
    const swarmDir = join(appData, 'brain', rootId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
      members: { worker: { conversation_id: swarmId, role: 'worker' } },
    }), 'utf-8');

    const idx = new HistoryIndex(indexPath);
    const res = computeHistory('7d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);

    // Total across all conversations must be own-sum: 1100 + 550 + 220 = 1870 (no double count)
    assert.equal(res.summary.total, 1870);
    assert.equal(res.summary.conversationCount, 1);
    assert.equal(res.topConversations.length, 1);
    assert.equal(res.topConversations[0].id, rootId);
    assert.equal(res.topConversations[0].title, 'Main task');
    assert.equal(res.topConversations[0].total, 1870);
    assert.equal(res.topConversations[0].childCount, 2);
  });

  it('persists index atomically, resumes incrementally, self-heals corruption, and prunes stale files/buckets', () => {
    const appData = makeTempDir();
    const indexPath = join(makeTempDir(), 'usage-index.v1.json');
    const convId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const staleId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    const stalePath = join(appData, 'brain', staleId, '.system_generated', 'logs', 'transcript.jsonl');

    const nowMs = new Date(2026, 10, 26, 14, 0, 0).getTime();
    const tsOldHour = new Date(nowMs - 60 * 3_600_000).toISOString(); // 60h ago (>48h retention)
    const tsNow = new Date(nowMs - 1_000).toISOString();

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: tsOldHour, content: 'Old step' },
      { type: 'PLANNER_RESPONSE', created_at: tsOldHour, model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { type: 'PLANNER_RESPONSE', created_at: tsNow, model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 0, output_tokens: 20 },
    ]);

    // Stale conversation (>32d old mtime) should be skipped without indexing
    writeJsonl(stalePath, [
      { type: 'USER_INPUT', created_at: tsNow, content: 'Should be skipped' },
      { type: 'PLANNER_RESPONSE', created_at: tsNow, model: 'gemini-4-neon-high', input_tokens: 9999, cache_read_tokens: 0, output_tokens: 0 },
    ]);
    const oldDate = new Date(nowMs - 40 * 86_400_000);
    utimesSync(stalePath, oldDate, oldDate);

    const idx1 = new HistoryIndex(indexPath);
    idx1.sync([appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(idx1.save(true, nowMs), true);
    assert.equal(existsSync(indexPath), true);
    assert.equal(Boolean(idx1.data.conversations[staleId]), false);
    assert.equal(Object.keys(idx1.data.conversations[convId].hourly).includes(localHourKey(Date.parse(tsOldHour))), false);

    // Reload from disk and append another line
    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: tsOldHour, content: 'Old step' },
      { type: 'PLANNER_RESPONSE', created_at: tsOldHour, model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { type: 'PLANNER_RESPONSE', created_at: tsNow, model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 0, output_tokens: 20 },
      { type: 'PLANNER_RESPONSE', created_at: tsNow, model: 'gemini-4-neon-high', input_tokens: 50, cache_read_tokens: 50, output_tokens: 10 },
    ]);
    const idx2 = new HistoryIndex(indexPath);
    const res = computeHistory('7d', idx2, [appData], { CODEX_HOME: makeTempDir() }, nowMs + 10_000);
    assert.equal(res.summary.total, 440);

    // Corrupt index file -> self-heals cleanly
    writeFileSync(indexPath, '{corrupted json!!!', 'utf-8');
    const idx3 = new HistoryIndex(indexPath);
    const resHealed = computeHistory('7d', idx3, [appData], { CODEX_HOME: makeTempDir() }, nowMs + 20_000);
    assert.equal(resHealed.summary.total, 440);
    assert.doesNotThrow(() => JSON.parse(readFileSync(indexPath, 'utf-8')));
  });

  it('computes Codex daily deltas across midnight and deduplicates by session_id', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const indexPath = join(makeTempDir(), 'usage-index.v1.json');

    const day1Ts = new Date(2026, 10, 25, 22, 0, 0).toISOString();
    const day2Ts = new Date(2026, 10, 26, 9, 0, 0).toISOString();
    const nowMs = new Date(2026, 10, 26, 12, 0, 0).getTime();
    const sid = '77777777-7777-7777-7777-777777777777';

    const rollout1 = join(codexHome, 'sessions', '2026', '11', '25', `rollout-2026-11-25-${sid}.jsonl`);
    writeJsonl(rollout1, [
      { type: 'session_meta', payload: { id: sid, timestamp: day1Ts } },
      {
        type: 'event_msg',
        timestamp: day1Ts,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100 } } },
      },
      {
        type: 'event_msg',
        timestamp: day2Ts,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 150 } } },
      },
    ]);

    // Duplicate smaller rollout for the same session (via payload.id) should be deduped
    const rolloutDup = join(codexHome, 'sessions', '2026', '11', '26', `rollout-dup-${sid}.jsonl`);
    writeJsonl(rolloutDup, [
      { type: 'session_meta', payload: { id: sid, timestamp: day2Ts } },
      {
        type: 'event_msg',
        timestamp: day2Ts,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 50 } } },
      },
    ]);

    const idx = new HistoryIndex(indexPath);
    const res1d = computeHistory('1d', idx, [appData], { CODEX_HOME: codexHome }, nowMs);
    assert.equal(res1d.codex.sessions, 1);
    // Day 2 delta: in=500, cached=400 => uncached=100, out=50, total=550
    assert.equal(res1d.codex.uncachedInput, 100);
    assert.equal(res1d.codex.cached, 400);
    assert.equal(res1d.codex.output, 50);
    assert.equal(res1d.codex.total, 550);

    const res7d = computeHistory('7d', idx, [appData], { CODEX_HOME: codexHome }, nowMs);
    assert.equal(res7d.codex.sessions, 1);
    assert.equal(res7d.codex.uncachedInput, 500);
    assert.equal(res7d.codex.cached, 1000);
    assert.equal(res7d.codex.output, 150);
    assert.equal(res7d.codex.total, 1650);
    assert.notEqual(res1d.etag, res7d.etag);
  });

  it('produces distinct calendar date keys without duplicate days and counts token-bearing GENERIC steps', () => {
    const appData = makeTempDir();
    const indexPath = join(makeTempDir(), 'usage-index.v1.json');
    const convId = '99999999-9999-9999-9999-999999999999';
    const nowMs = new Date(2026, 10, 26, 23, 30, 0).getTime();
    const ts = new Date(2026, 10, 26, 20, 0, 0).toISOString();

    writeJsonl(join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: ts, content: 'test generic tokens' },
      { type: 'GENERIC', created_at: ts, model: 'gemini-4-neon-high', input_tokens: 120, cache_read_tokens: 80, output_tokens: 20, content: 'ok' },
    ]);

    const idx = new HistoryIndex(indexPath);
    const res30d = computeHistory('30d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(res30d.series.length, 30);
    assert.equal(new Set(res30d.series.map((s) => s.key)).size, 30);
    assert.equal(res30d.summary.total, 220);
  });
});
