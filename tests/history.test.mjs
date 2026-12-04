import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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

  it('keeps v1 index path untouched, records hourly per-model & MCP history in v2, and avoids etag collisions', () => {
    const appData = makeTempDir();
    const dataDir = makeTempDir();
    const v1Path = join(dataDir, 'usage-index.v1.json');
    const v2Path = join(dataDir, 'usage-index.v2.json');
    writeFileSync(v1Path, JSON.stringify({ schemaVersion: 1, conversations: { keep: true }, codex: {} }), 'utf-8');

    const convId = '12121212-1212-1212-1212-121212121212';
    const ts1 = new Date(2026, 10, 29, 10, 0, 0).toISOString();
    const ts2 = new Date(2026, 10, 29, 11, 0, 0).toISOString();
    const nowMs = new Date(2026, 10, 29, 12, 0, 0).getTime();

    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: ts1, content: 'work' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: ts1,
        model: 'gemini-2.5-pro',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        tool_calls: [{ id: 'm1', name: 'call_mcp_tool', args: { ServerName: 'deepseek-mcp', ToolName: 'chat', Arguments: { model: 'deepseek-chat' } } }],
      },
      {
        type: 'GENERIC',
        created_at: ts1,
        tool_call_id: 'm1',
        content: '{"usage":{"prompt_tokens":1000000,"completion_tokens":1000000}}',
      },
    ]);

    const idx = new HistoryIndex(v2Path);
    const resA = computeHistory('1d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    idx.save(true, nowMs);

    // v1 file remains completely intact for safe rollback
    assert.equal(JSON.parse(readFileSync(v1Path, 'utf-8')).conversations.keep, true);
    assert.equal(existsSync(v2Path), true);
    assert.ok(Math.abs(resA.summary.cost.usd - 1.25) < 1e-9);
    assert.equal(resA.series[10].cost.status, 'complete');
    assert.ok(Math.abs(resA.series[10].cost.usd - 1.25) < 1e-9);
    assert.equal(resA.externalProviders.length, 1);
    assert.equal(resA.externalProviders[0].id, 'mcp:deepseek-mcp');
    assert.ok(Math.abs(resA.externalProviders[0].cost.usd - 0.7) < 1e-9);

    // Etag collision regression: identical total tokens but different model/hour must produce a different etag
    const appData2 = makeTempDir();
    const idx2 = new HistoryIndex(join(makeTempDir(), 'v2-alt.json'));
    writeJsonl(join(appData2, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: ts2, content: 'work' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: ts2,
        model: 'gpt-4o',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);
    const resB = computeHistory('1d', idx2, [appData2], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.equal(resB.summary.total, resA.summary.total);
    assert.notEqual(resB.etag, resA.etag);

    // Updating pricing config must also invalidate etag
    const resC = computeHistory('1d', idx, [appData], { CODEX_HOME: makeTempDir() }, nowMs, {
      revision: 5,
      currency: 'CNY',
      exchangeRate: 7.3,
      customModels: { 'gemini-2.5-pro': { input: 2.0, cacheRead: 0.2, output: 10.0 } },
      providerDefaultModels: {},
    });
    assert.notEqual(resC.etag, resA.etag);
    assert.ok(Math.abs(resC.summary.cost.usd - 2.0) < 1e-9);
  });

  it('shares cumulative MCP baselines across conversations, heals structurally corrupt v2 index, and indexes recently written old Codex rollouts', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const v2Path = join(makeTempDir(), 'usage-index.v2.json');
    const convA = 'abababab-abab-abab-abab-abababababab';
    const convB = 'cdcdcdcd-cdcd-cdcd-cdcd-cdcdcdcdcdcd';
    const nowMs = new Date(2026, 10, 29, 14, 0, 0).getTime();
    const tsA = new Date(2026, 10, 29, 10, 0, 0).toISOString();
    const tsB = new Date(2026, 10, 29, 11, 0, 0).toISOString();

    // Two Antigravity conversations sharing one cumulative external MCP sessionId: 100 then 150 => total must be 150, not 250
    writeJsonl(join(appData, 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: tsA, content: 'A' },
      { type: 'PLANNER_RESPONSE', created_at: tsA, model: 'gemini-2.5-pro', input_tokens: 100, cache_read_tokens: 0, output_tokens: 0, tool_calls: [{ id: 'a1', name: 'call_mcp_tool', args: { ServerName: 'shared-mcp', ToolName: 'chat', Arguments: {} } }] },
      { type: 'GENERIC', created_at: tsA, tool_call_id: 'a1', content: JSON.stringify({ session_id: 'shared-ext', model: 'gpt-4o', cumulative_usage: true, usage: { prompt_tokens: 100, completion_tokens: 0 } }) },
    ]);
    writeJsonl(join(appData, 'brain', convB, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: tsB, content: 'B' },
      { type: 'PLANNER_RESPONSE', created_at: tsB, model: 'gemini-2.5-pro', input_tokens: 100, cache_read_tokens: 0, output_tokens: 0, tool_calls: [{ id: 'b1', name: 'call_mcp_tool', args: { ServerName: 'shared-mcp', ToolName: 'chat', Arguments: {} } }] },
      { type: 'GENERIC', created_at: tsB, tool_call_id: 'b1', content: JSON.stringify({ session_id: 'shared-ext', model: 'gpt-4o', cumulative_usage: true, usage: { prompt_tokens: 150, completion_tokens: 0 } }) },
    ]);

    // Old Codex rollout in a >32-day-old directory (2026/09/01) modified today with today's event
    const oldSid = 'eeeeeeee-1111-2222-3333-444444444444';
    const oldRollout = join(codexHome, 'sessions', '2026', '09', '01', `rollout-2026-09-01-${oldSid}.jsonl`);
    writeJsonl(oldRollout, [
      { type: 'session_meta', payload: { id: oldSid, model: 'gpt-5-codex', timestamp: '2026-09-01T10:00:00Z' } },
      { type: 'event_msg', timestamp: '2026-09-01T10:05:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 } } } },
      { type: 'event_msg', timestamp: tsB, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 70 } } } },
    ]);

    const idx = new HistoryIndex(v2Path);
    const res1 = computeHistory('1d', idx, [appData], { CODEX_HOME: codexHome }, nowMs);
    idx.save(true, nowMs);

    const sharedExt = res1.externalProviders.find((p) => p.id === 'mcp:shared-mcp');
    assert.ok(sharedExt);
    assert.equal(sharedExt.total, 150);
    // Today's delta from old Codex rollout: in=300 (uncached 200 + cached 100), out=50 => total=350
    assert.equal(res1.codex.sessions, 1);
    assert.equal(res1.codex.uncachedInput, 200);
    assert.equal(res1.codex.cached, 100);
    assert.equal(res1.codex.output, 50);

    // Structurally corrupted v2 JSON (valid JSON syntax, but null models bucket with REAL filePath & size/mtime) must self-heal
    const convALog = join(appData, 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl');
    const stA = statSync(convALog);
    writeFileSync(v2Path, JSON.stringify({
      schemaVersion: 2,
      conversations: {
        [convA]: {
          filePath: convALog,
          ino: Number(stA.ino || 0),
          offset: stA.size,
          size: stA.size,
          mtimeMs: stA.mtimeMs,
          daily: { '2026-11-29': { turns: 1, models: null } },
          hourly: {},
          mcpEvents: [],
        },
      },
      codex: {},
    }), 'utf-8');
    const healedIdx = new HistoryIndex(v2Path);
    const res2 = computeHistory('1d', healedIdx, [appData], { CODEX_HOME: codexHome }, nowMs);
    assert.equal(res2.summary.total, 200);

    // Rewriting convA after compaction must NOT lose shared cumulative MCP progress
    writeJsonl(convALog, [
      { type: 'USER_INPUT', created_at: tsA, content: 'A rewritten' },
      { type: 'PLANNER_RESPONSE', created_at: tsA, model: 'gemini-2.5-pro', input_tokens: 100, cache_read_tokens: 0, output_tokens: 0, tool_calls: [{ id: 'a2', name: 'call_mcp_tool', args: { ServerName: 'shared-mcp', ToolName: 'chat', Arguments: {} } }] },
      { type: 'GENERIC', created_at: tsA, tool_call_id: 'a2', content: JSON.stringify({ session_id: 'shared-ext', model: 'gpt-4o', cumulative_usage: true, usage: { prompt_tokens: 100, completion_tokens: 0 } }) },
    ]);
    const res3 = computeHistory('1d', healedIdx, [appData], { CODEX_HOME: codexHome }, nowMs);
    const sharedAfterRewrite = res3.externalProviders.find((p) => p.id === 'mcp:shared-mcp');
    assert.equal(sharedAfterRewrite.total, 150);
  });

  it('persists and reloads DeepSeek Peak and Off-Peak buckets in v2 history index', () => {
    const appData = makeTempDir();
    const v2Path = join(makeTempDir(), 'usage-index.v2.json');
    const convId = 'efefefef-1111-2222-3333-444444444444';

    // Mon 2026-11-30: 02:00 UTC (10:00 CST Peak) + 05:00 UTC (13:00 CST Off-Peak) + MCP Off-Peak
    const tsPeak = '2026-11-30T02:00:00Z';
    const tsOff = '2026-11-30T05:00:00Z';
    const nowMs = Date.parse('2026-11-30T05:30:00Z');

    writeJsonl(join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: tsPeak, content: 'ds peak' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tsPeak,
        model: 'deepseek-flash',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
      { type: 'USER_INPUT', created_at: tsOff, content: 'ds off-peak' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tsOff,
        model: 'deepseek-flash',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        tool_calls: [
          { id: 'm-ds', name: 'call_mcp_tool', args: { ServerName: 'ds-mcp', ToolName: 'chat', Arguments: {} } },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tsOff,
        tool_call_id: 'm-ds',
        content: JSON.stringify({ model: 'deepseek-v4-pro', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }),
      },
    ]);

    const idx1 = new HistoryIndex(v2Path);
    const res1 = computeHistory('1d', idx1, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    idx1.save(true, nowMs);

    // 1M Peak ($0.30) + 1M Off-Peak ($0.15) = $0.45
    assert.ok(Math.abs(res1.summary.cost.usd - 0.45) < 1e-9);
    assert.ok(Math.abs(res1.externalProviders[0].cost.usd - 0.66) < 1e-9);

    // Reload from disk and verify offPeak buckets survived persistence & validation
    const idx2 = new HistoryIndex(v2Path);
    const res2 = computeHistory('7d', idx2, [appData], { CODEX_HOME: makeTempDir() }, nowMs);
    assert.ok(Math.abs(res2.summary.cost.usd - 0.45) < 1e-9);
    assert.ok(Math.abs(res2.externalProviders[0].cost.usd - 0.66) < 1e-9);
  });

  it('tracks ephemeral codex_review and async codex_poll in history without double-counting rollout sessions and computes cross-midnight ephemeral deltas', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const v2Path = join(makeTempDir(), 'usage-index.v2.json');
    const nowMs = new Date(2026, 10, 30, 14, 0, 0).getTime();
    const tsDay1 = new Date(2026, 10, 29, 23, 0, 0).toISOString();
    const tsToday1 = new Date(2026, 10, 30, 10, 0, 0).toISOString();
    const tsToday2 = new Date(2026, 10, 30, 11, 0, 0).toISOString();

    // Conv 1: Ephemeral truncated codex_review (recovered from transcript_full.jsonl, no rollout file)
    const convEph = 'a1a1a1a1-1111-2222-3333-444444444444';
    const ephFullJson = JSON.stringify({
      status: 'completed',
      session_id: 'eph-rev-1',
      job_id: 'job-eph-1',
      model: 'gpt-5-codex',
      usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 },
      reply: 'r'.repeat(200),
    });
    writeJsonl(join(appData, 'brain', convEph, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: tsToday1, content: 'ephemeral review' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: tsToday1,
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'eph-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: tsToday1,
        tool_call_id: 'eph-1',
        content: ephFullJson.slice(0, 40) + '\n<truncated 200 bytes>\n' + ephFullJson.slice(-20),
        truncated_fields: ['content'],
      },
    ]);
    writeJsonl(join(appData, 'brain', convEph, '.system_generated', 'logs', 'transcript_full.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: tsToday1, content: 'ephemeral review' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: tsToday1, model: 'gemini-2.5-pro', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { step_index: 2, type: 'GENERIC', created_at: tsToday1, tool_call_id: 'eph-1', content: ephFullJson },
    ]);

    // Conv 2: Async ephemeral codex_review (running) + codex_poll (completed), plus a non-ephemeral session that ALSO has a rollout file (must not double-count)
    const convAsync = 'b2b2b2b2-1111-2222-3333-444444444444';
    const nonEphSid = 'non-eph-9999-8888-7777-666666666666';
    writeJsonl(join(appData, 'brain', convAsync, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: tsDay1, content: 'cross midnight ephemeral' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tsDay1,
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'xm-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: { ephemeral: true } } }],
      },
      {
        type: 'GENERIC',
        created_at: tsDay1,
        tool_call_id: 'xm-1',
        content: JSON.stringify({ status: 'completed', session_id: 'eph-multi', model: 'gpt-5-codex', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100 } }),
      },
      { type: 'USER_INPUT', created_at: tsToday2, content: 'async + follow-up' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tsToday2,
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [
          { id: 'xm-2', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_reply', Arguments: { session_id: 'eph-multi' } } },
          { id: 'ar-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } },
          { id: 'ne-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } },
        ],
      },
      {
        type: 'GENERIC',
        created_at: tsToday2,
        tool_call_id: 'xm-2',
        content: JSON.stringify({ status: 'completed', session_id: 'eph-multi', model: 'gpt-5-codex', usage: { input_tokens: 1600, cached_input_tokens: 900, output_tokens: 250 } }),
      },
      {
        type: 'GENERIC',
        created_at: tsToday2,
        tool_call_id: 'ar-1',
        content: JSON.stringify({ status: 'running', job_id: 'job-ar-1', session_id: 'eph-async-rev', tool: 'codex_review' }),
      },
      {
        type: 'GENERIC',
        created_at: tsToday2,
        tool_call_id: 'ne-1',
        content: JSON.stringify({ status: 'completed', session_id: nonEphSid, model: 'gpt-5-codex', usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 500 } }),
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: tsToday2,
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'ar-poll', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_poll', Arguments: { job_id: 'job-ar-1' } } }],
      },
      {
        type: 'GENERIC',
        created_at: tsToday2,
        tool_call_id: 'ar-poll',
        content: JSON.stringify({ status: 'completed', session_id: 'eph-async-rev', job_id: 'job-ar-1', model: 'gpt-5-codex', usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 300 } }),
      },
    ]);

    // Rollout file for nonEphSid (same usage as transcript -> must be counted once via rollout, NOT twice)
    writeJsonl(join(codexHome, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${nonEphSid}.jsonl`), [
      { type: 'session_meta', payload: { id: nonEphSid, model: 'gpt-5-codex', timestamp: tsToday2 } },
      { type: 'event_msg', timestamp: tsToday2, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 500 } } } },
    ]);

    const idx = new HistoryIndex(v2Path);
    const res1d = computeHistory('1d', idx, [appData], { CODEX_HOME: codexHome }, nowMs);
    idx.save(true, nowMs);

    // 1d Codex sessions: nonEphSid (rollout) + eph-rev-1 + eph-multi (today delta) + eph-async-rev = 4 sessions
    // Today totals:
    // - nonEphSid: in=5000, cached=3000, out=500
    // - eph-rev-1: in=1_000_000, cached=0, out=0
    // - eph-multi (delta from day1 1000/400/100 -> 1600/900/250): in=600, cached=500, out=150
    // - eph-async-rev: in=2000, cached=1000, out=300
    // Sum: totalIn=1_007_600, cached=4500, uncached=1_003_100, output=950
    assert.equal(res1d.codex.sessions, 4);
    assert.equal(res1d.codex.uncachedInput, 1_003_100);
    assert.equal(res1d.codex.cached, 4500);
    assert.equal(res1d.codex.output, 950);
    assert.equal(res1d.codex.models[0].model, 'gpt-5-codex');
    assert.equal(res1d.externalProviders.filter((p) => p.id === 'mcp:codex-cli').length, 0);

    // 7d totals include day1 of eph-multi (in=1000, cached=400, out=100)
    const idxReloaded = new HistoryIndex(v2Path);
    const res7d = computeHistory('7d', idxReloaded, [appData], { CODEX_HOME: codexHome }, nowMs);
    assert.equal(res7d.codex.sessions, 4);
    assert.equal(res7d.codex.uncachedInput, 1_003_700);
    assert.equal(res7d.codex.cached, 4900);
    assert.equal(res7d.codex.output, 1050);
  });
});
