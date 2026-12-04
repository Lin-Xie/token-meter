import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeUsage,
  inferContextLimit,
  locateTranscript,
  normalizePath,
  parseCodexToolCall,
  readLatestCodexRateLimits,
  resetRateLimitsCache,
  TranscriptStore,
} from '../sidecars/token_panel/transcript.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tm-test-'));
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
      // ignore cleanup error
    }
  }
});

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
}

describe('TranscriptStore', () => {
  it('reads incrementally, handles EOF torn JSON, truncation, and head/tail anchor rewrites', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'transcript.jsonl');
    const store = new TranscriptStore(2);

    const step1 = { type: 'USER_INPUT', created_at: '2026-11-26T00:00:00Z', content: '<USER_REQUEST>\nHello world\n</USER_REQUEST>' };
    const step2 = { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 200, output_tokens: 50, created_at: '2026-11-26T00:00:05Z' };
    const step3 = { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 80, cache_read_tokens: 300, output_tokens: 40, created_at: '2026-11-26T00:00:10Z' };

    // Torn write at EOF (no trailing newline and invalid JSON)
    writeFileSync(fp, `${JSON.stringify(step1)}\n{"type":"PLANNER_RESPO`, 'utf-8');
    let res = store.readIncremental(fp);
    assert.equal(res.state.timeline.length, 1);
    assert.equal(res.state.main.hasData, false);

    // Complete torn line and append step3
    writeFileSync(fp, `${JSON.stringify(step1)}\n${JSON.stringify(step2)}\n${JSON.stringify(step3)}\n`, 'utf-8');
    res = store.readIncremental(fp);
    assert.equal(res.state.main.input, 180);
    assert.equal(res.state.main.cache, 500);
    assert.equal(res.state.main.output, 90);

    // Overwrite file with longer content at offset 0 (triggers head/tail anchor mismatch -> full re-read)
    const bigStep = { ...step2, input_tokens: 999, padding: 'x'.repeat(300) };
    writeFileSync(fp, `${JSON.stringify(step1)}\n${JSON.stringify(bigStep)}\n`, 'utf-8');
    res = store.readIncremental(fp);
    assert.equal(res.state.main.input, 999);
    assert.equal(res.state.main.cache, 200);

    // Shrink file (truncation) -> full re-read
    writeFileSync(fp, `${JSON.stringify(step1)}\n`, 'utf-8');
    res = store.readIncremental(fp);
    assert.equal(res.state.main.hasData, false);
    assert.equal(res.state.timeline.length, 1);
  });

  it('evicts oldest entries beyond LRU maxEntries', () => {
    const dir = makeTempDir();
    const store = new TranscriptStore(2);
    const f1 = join(dir, 'a.jsonl');
    const f2 = join(dir, 'b.jsonl');
    const f3 = join(dir, 'c.jsonl');
    for (const f of [f1, f2, f3]) {
      writeJsonl(f, [{ type: 'USER_INPUT', content: 'hi' }]);
    }
    store.readIncremental(f1);
    store.readIncremental(f2);
    store.readIncremental(f1); // touch f1 so f2 is LRU
    store.readIncremental(f3);
    assert.equal(store.cache.size, 2);
    assert.equal(store.cache.has(f1), true);
    assert.equal(store.cache.has(f2), false);
    assert.equal(store.cache.has(f3), true);
  });
});

describe('parseCodexToolCall & inferContextLimit', () => {
  it('normalizes call_mcp_tool (with escaped JSON strings) and direct codex calls', () => {
    const wrapped = parseCodexToolCall({
      name: '"call_mcp_tool"',
      args: {
        ServerName: '"codex-cli"',
        ToolName: '"codex_exec"',
        Arguments: JSON.stringify({ cwd: 'C:/repo', prompt: 'check' }),
      },
    });
    assert.deepEqual(wrapped, { tool: 'codex_exec', args: { cwd: 'C:/repo', prompt: 'check' } });

    const direct = parseCodexToolCall({
      name: 'mcp_codex_reply',
      args: { session_id: 'abc12345' },
    });
    assert.deepEqual(direct, { tool: 'codex_reply', args: { session_id: 'abc12345' } });
    assert.equal(parseCodexToolCall({ name: 'run_command', args: {} }), null);

    const customServer = parseCodexToolCall({
      name: 'call_mcp_tool',
      args: { ServerName: 'openai-codex', ToolName: 'CODEX_REVIEW', Arguments: { cwd: '/tmp/repo' } },
    });
    assert.deepEqual(customServer, { tool: 'codex_review', args: { cwd: '/tmp/repo' } });

    const bareServer = parseCodexToolCall({
      name: 'call_mcp_tool',
      args: { ServerName: 'codex', ToolName: 'codex_exec', Arguments: { prompt: 'hi' } },
    });
    assert.deepEqual(bareServer, { tool: 'codex_exec', args: { prompt: 'hi' } });

    assert.equal(
      parseCodexToolCall({ name: 'call_mcp_tool', args: { ServerName: 'other-server', ToolName: 'codex_exec', Arguments: {} } }),
      null,
    );
  });

  it('normalizes paths across platforms and slash styles', () => {
    assert.equal(normalizePath('C:\\Users\\Dev\\Repo\\', 'win32'), 'c:/users/dev/repo');
    assert.equal(normalizePath('C:/users/dev/repo', 'linux'), 'c:/users/dev/repo');
    assert.equal(normalizePath('/Users/Dev/Repo/', 'darwin'), '/Users/Dev/Repo');
    assert.equal(normalizePath('/Users/dev/repo/', 'darwin'), '/Users/dev/repo');
    assert.equal(normalizePath('/', 'linux'), '/');
    assert.equal(normalizePath('   ', 'linux'), '');
  });

  it('infers context limit per model family', () => {
    assert.equal(inferContextLimit('gemini-4-neon-high'), 1_000_000);
    assert.equal(inferContextLimit('claude-opus-5-5'), 1_000_000);
    assert.equal(inferContextLimit('gpt-6.2-sol'), 1_000_000);
    assert.equal(inferContextLimit('gpt-5.4'), 1_000_000);
    assert.equal(inferContextLimit('grok-4.7'), 500_000);
    assert.equal(inferContextLimit('claude-sonnet-4'), 200_000);
    assert.equal(inferContextLimit('gpt-5-codex'), 200_000);
    assert.equal(inferContextLimit(null), 1_000_000);
  });
});

describe('computeUsage', () => {
  it('aggregates dual models, /compact dividers, subagent & swarm details with cycle guard, and active state', () => {
    const appData = makeTempDir();
    const store = new TranscriptStore();
    const rootId = '11111111-1111-1111-1111-111111111111';
    const subId = '22222222-2222-2222-2222-222222222222';
    const swarmId = '33333333-3333-3333-3333-333333333333';

    const rootLog = join(appData, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl');
    const subLog = join(appData, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl');
    const swarmLog = join(appData, 'brain', swarmId, '.system_generated', 'logs', 'transcript.jsonl');
    const swarmMembers = join(appData, 'brain', rootId, '.system_generated', 'swarm', 'members.json');

    const now = Date.parse('2026-11-26T02:00:00Z');
    writeJsonl(rootLog, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:58:00Z', content: '<USER_REQUEST>\nPlan task\n</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:58:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 200,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Code Researcher' } }],
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-26T01:58:10Z',
        content: `Created the following subagent: {"conversationId":"${subId}"}`,
      },
      { type: 'CHECKPOINT', created_at: '2026-11-26T01:58:20Z', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 50 },
      { type: 'USER_INPUT', created_at: '2026-11-26T01:59:00Z', content: '<USER_REQUEST>\nExecute fix\n</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:59:50Z',
        status: 'RUNNING',
        model: 'gemini-3-flash',
        input_tokens: 400,
        cache_read_tokens: 600,
        output_tokens: 100,
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
    ]);

    // Subagent references rootId to test cycle protection
    writeJsonl(subLog, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:58:06Z', content: 'research code' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:58:08Z',
        model: 'gemini-3-flash',
        input_tokens: 300,
        cache_read_tokens: 700,
        output_tokens: 50,
        tool_calls: [{ name: 'invoke_subagent', args: {} }],
      },
      { type: 'GENERIC', content: `Created the following subagent: {"conversationId":"${rootId}"}` },
    ]);

    writeJsonl(swarmLog, [
      { type: 'USER_INPUT', content: 'swarm work' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 200, cache_read_tokens: 800, output_tokens: 100 },
    ]);
    mkdirSync(join(swarmMembers, '..'), { recursive: true });
    writeFileSync(swarmMembers, JSON.stringify({
      members: { reviewer: { conversation_id: swarmId, role: 'reviewer', model: 'gemini-4-neon-high' } },
    }), 'utf-8');

    const usage = computeUsage(rootId, store, [appData], {}, now);
    assert.equal(usage.available, true);
    assert.equal(usage.summary.turnCount, 2);
    assert.equal(usage.summary.compactCount, 1);
    assert.equal(usage.summary.contextTokens, 1000);
    assert.equal(usage.summary.activeModel, 'gemini-3-flash');
    assert.equal(usage.summary.subagentCount, 2);
    assert.equal(usage.summary.subagentTotal, 2150);
    assert.equal(usage.summary.subagents[0].label, 'reviewer (reviewer)');
    assert.equal(usage.summary.subagents[1].label, 'Code Researcher');
    assert.equal(usage.summary.models.length, 2);

    // Compact divider carries prevContext=3000 -> postContext=1000
    const compactRow = usage.turns.find((t) => t.kind === 'compact');
    assert.equal(compactRow.prevContext, 3000);
    assert.equal(compactRow.postContext, 1000);

    // Latest turn is active at `now` (within 120s), turns inactive if >120s stale & no RUNNING status
    assert.equal(usage.turns[0].active, true);
    assert.deepEqual(usage.turns[0].models, ['gemini-3-flash']);
    assert.equal(usage.turns[0].isPeak, false);
    assert.equal(usage.turns[2].isPeak, true);

    // Prefer compact transcript.jsonl over transcript_full.jsonl
    assert.equal(locateTranscript(rootId, [appData]).transcriptPath, rootLog);
  });

  it('clears active dot after tool completion or ERROR_MESSAGE', () => {
    const appData = makeTempDir();
    const store = new TranscriptStore();
    const convId = '44444444-4444-4444-4444-444444444444';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:59:00Z', content: 'run' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:59:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ name: 'run_command', args: {} }],
      },
      { type: 'GENERIC', status: 'DONE', created_at: '2026-11-26T01:59:10Z', content: 'ok' },
    ]);

    const usage = computeUsage(convId, store, [appData], {}, Date.parse('2026-11-26T01:59:12Z'));
    assert.equal(usage.turns[0].active, false);
  });

  it('resolves Codex misses from rollout files and caches Codex rate limits with TTL', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = '55555555-5555-5555-5555-555555555555';
    const sid = '66666666-6666-6666-6666-666666666666';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:50:00Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:50:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 500,
        cache_read_tokens: 500,
        output_tokens: 50,
        tool_calls: [{
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: { session_id: sid } },
        }],
      },
      { type: 'GENERIC', created_at: '2026-11-26T01:50:10Z', content: 'truncated output without usage', truncated_fields: ['content'] },
    ]);

    const rolloutPath = join(codexHome, 'sessions', '2026', '11', '26', `rollout-2026-11-26-${sid}.jsonl`);
    writeJsonl(rolloutPath, [
      { type: 'session_meta', payload: { session_id: sid, timestamp: '2026-11-26T01:50:06Z', cwd: 'C:/repo' } },
      {
        type: 'event_msg',
        timestamp: '2026-11-26T01:50:09Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 } },
          rate_limits: { primary: { used_percent: 42, resets_at: 1800000000, window_minutes: 300 }, plan_type: 'pro' },
        },
      },
    ]);
    const olderRollout = join(codexHome, 'sessions', '2025', '01', '01', 'rollout-2025-01-01-old.jsonl');
    writeJsonl(olderRollout, [
      {
        type: 'event_msg',
        timestamp: '2025-01-01T00:00:00Z',
        payload: {
          type: 'token_count',
          rate_limits: { primary: { used_percent: 99 } },
        },
      },
    ]);
    utimesSync(olderRollout, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));

    const env = { CODEX_HOME: codexHome };
    const t0 = 1_795_000_000_000;
    const rl1 = readLatestCodexRateLimits(env, { nowMs: t0, ttlMs: 30_000 });
    assert.equal(rl1.usedPercent, 42);
    assert.equal(rl1.planType, 'pro');

    // Modify file within TTL window -> cached value returned; keep total_token_usage for miss resolution below
    writeJsonl(rolloutPath, [
      { type: 'session_meta', payload: { session_id: sid, timestamp: '2026-11-26T01:50:06Z', cwd: 'C:/repo' } },
      {
        type: 'event_msg',
        timestamp: '2026-11-26T01:55:00Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 } },
          rate_limits: { primary: { used_percent: 88 } },
        },
      },
    ]);
    assert.equal(readLatestCodexRateLimits(env, { nowMs: t0 + 10_000, ttlMs: 30_000 }).usedPercent, 42);
    assert.equal(readLatestCodexRateLimits(env, { nowMs: t0 + 35_000, ttlMs: 30_000 }).usedPercent, 88);

    const usage = computeUsage(convId, store, [appData], env, t0 + 35_000);
    assert.equal(usage.codex.calls, 1);
    assert.equal(usage.codex.uncachedInput, 500);
    assert.equal(usage.codex.cached, 1500);
    assert.equal(usage.codex.output, 300);
  });

  it('resolves Codex misses without args.session_id when rollout session_meta uses payload.id', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    const sid = '88888888-9999-aaaa-bbbb-cccccccccccc';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:50:00Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:50:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: { cwd: 'C:/repo', prompt: 'audit code' } },
        }],
      },
      { type: 'GENERIC', created_at: '2026-11-26T01:50:10Z', content: 'Completed At: 2026-11-26T01:50:12Z\nno json' },
    ]);

    const rolloutPath = join(codexHome, 'sessions', '2026', '11', '26', `rollout-2026-11-26-${sid}.jsonl`);
    writeJsonl(rolloutPath, [
      { type: 'session_meta', payload: { id: sid, timestamp: '2026-11-26T01:50:06Z', cwd: 'C:/repo' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'audit code' }] },
      },
      {
        type: 'event_msg',
        timestamp: '2026-11-26T01:50:09Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 250 } },
        },
      },
    ]);

    const usage = computeUsage(convId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-26T01:51:00Z'));
    assert.equal(usage.codex.calls, 1);
    assert.equal(usage.codex.uncachedInput, 400);
    assert.equal(usage.codex.cached, 800);
    assert.equal(usage.codex.output, 250);
  });

  it('matches Codex misses across mixed Windows backslashes and forward slashes', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const sid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    writeJsonl(logPath, [
      { type: 'USER_INPUT', created_at: '2026-11-26T01:50:00Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T01:50:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: { cwd: 'C:\\repo\\app', prompt: 'check slashes' } },
        }],
      },
      { type: 'GENERIC', created_at: '2026-11-26T01:50:10Z', content: 'Completed At: 2026-11-26T01:50:12Z\nno json' },
    ]);

    const rolloutPath = join(codexHome, 'sessions', '2026', '11', '26', `rollout-2026-11-26-${sid}.jsonl`);
    writeJsonl(rolloutPath, [
      { type: 'session_meta', payload: { id: sid, timestamp: '2026-11-26T01:50:06Z', cwd: 'C:/repo/app/' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check slashes' }] },
      },
      {
        type: 'event_msg',
        timestamp: '2026-11-26T01:50:09Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 600, cached_input_tokens: 400, output_tokens: 100 } },
        },
      },
    ]);

    const usage = computeUsage(convId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-26T01:51:00Z'));
    assert.equal(usage.codex.calls, 1);
    assert.equal(usage.codex.uncachedInput, 200);
    assert.equal(usage.codex.cached, 400);
    assert.equal(usage.codex.output, 100);
  });
});

describe('plugin manifest portability', () => {
  it('uses supported node command and clean plugin.json without author', () => {
    const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
    const pluginJson = JSON.parse(readFileSync(join(rootDir, 'plugin.json'), 'utf-8'));
    const sidecarJson = JSON.parse(readFileSync(join(rootDir, 'sidecars', 'token_panel', 'sidecar.json'), 'utf-8'));

    assert.equal(pluginJson.name, 'token-meter');
    assert.equal('author' in pluginJson, false);
    assert.ok(['node', 'node.exe'].includes(sidecarJson.command));
  });
});

describe('computeUsage cost calculation & external MCP providers', () => {
  it('computes per-turn multi-model cost, subagent cost, unpriced detection, generic MCP providers, and dynamic etag', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const rootId = '11111111-1111-1111-1111-111111111111';
    const subId = '22222222-2222-2222-2222-222222222222';

    writeJsonl(join(appData, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T10:00:00Z', content: 'multi model turn' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T10:00:01Z',
        model: 'gemini-2.5-pro',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        tool_calls: [
          { id: 'c1', name: 'invoke_subagent', args: { Role: 'Worker' } },
          { id: 'c2', name: 'call_mcp_tool', args: { ServerName: 'claude-peer', ToolName: 'ask', Arguments: {} } },
        ],
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T10:00:02Z',
        tool_call_id: 'c1',
        content: `Created the following subagent: {"conversationId":"${subId}"}`,
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T10:00:03Z',
        tool_call_id: 'c2',
        content: '{"usage":{"input_tokens":1000000,"cache_read_input_tokens":0,"output_tokens":0}}',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T10:00:04Z',
        model: 'gpt-4o',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);

    writeJsonl(join(appData, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T10:00:02Z', content: 'sub work' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T10:00:03Z',
        model: 'unreleased-test-model-x',
        input_tokens: 500_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ]);

    const u1 = computeUsage(rootId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-29T10:01:00Z'));
    // Turn 1 combines gemini-2.5-pro ($1.25) + gpt-4o ($2.50) = $3.75
    assert.equal(u1.turns[0].cost.status, 'complete');
    assert.ok(Math.abs(u1.turns[0].cost.usd - 3.75) < 1e-9);
    // Summary includes unpriced subagent unreleased-test-model-x -> partial ($3.75+)
    assert.equal(u1.summary.cost.status, 'partial');
    assert.ok(Math.abs(u1.summary.cost.usd - 3.75) < 1e-9);
    assert.deepEqual(u1.unpricedModels, ['unreleased-test-model-x']);

    // Generic MCP claude-peer has no model -> unboundProvider
    assert.equal(u1.externalProviders.length, 1);
    assert.equal(u1.externalProviders[0].id, 'mcp:claude-peer');
    assert.equal(u1.externalProviders[0].needsDefaultModel, true);
    assert.equal(u1.externalProviders[0].cost.status, 'unpriced');
    assert.equal(u1.unboundProviders.length, 1);

    // Providing custom price + binding provider default model changes cost and etag
    const u2 = computeUsage(rootId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-29T10:01:00Z'), {
      revision: 2,
      currency: 'CNY',
      exchangeRate: 7.2,
      customModels: { 'unreleased-test-model-x': { input: 2.0, cacheRead: 0.2, output: 10.0 } },
      providerDefaultModels: { 'mcp:claude-peer': 'claude-sonnet-4-5' },
    });
    assert.notEqual(u1.etag, u2.etag);
    assert.equal(u2.summary.cost.status, 'complete');
    // 3.75 + 0.5M * $2/1M = $4.75
    assert.ok(Math.abs(u2.summary.cost.usd - 4.75) < 1e-9);
    assert.equal(u2.externalProviders[0].needsDefaultModel, false);
    assert.ok(Math.abs(u2.externalProviders[0].cost.usd - 3.0) < 1e-9);
    assert.deepEqual(u2.unpricedModels, []);
    assert.deepEqual(u2.unboundProviders, []);
  });

  it('guards prototype keys, preserves pending queue on unknown tool_call_id, attributes cumulative MCP deltas per model, marks cache_creation partial, and prefers complete Codex snapshots', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = '33333333-3333-3333-3333-333333333333';

    writeJsonl(join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T11:00:00Z', content: 'edge guards' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T11:00:01Z',
        model: 'toString',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [
          { id: 'real-mcp-1', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } },
          { id: 'real-codex-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: {} } },
          { id: 'real-codex-2', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_reply', Arguments: {} } },
        ],
      },
      // Duplicate / unknown tool_call_id must NOT pop real-mcp-1 off pendingTools!
      {
        type: 'GENERIC',
        created_at: '2026-11-29T11:00:02Z',
        tool_call_id: 'unknown-stale-id',
        content: '{"usage":{"input_tokens":999,"output_tokens":999}}',
      },
      // Cumulative MCP snapshot 1 on gpt-4o
      {
        type: 'GENERIC',
        created_at: '2026-11-29T11:00:03Z',
        tool_call_id: 'real-mcp-1',
        content: JSON.stringify({
          session_id: 'ext-s1',
          model: 'gpt-4o',
          cumulative_usage: true,
          usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
        }),
      },
      // Codex call 1 & 2 with same session_id and same input=1000, but call 2 has output=500 vs output=100
      {
        type: 'GENERIC',
        created_at: '2026-11-29T11:00:04Z',
        tool_call_id: 'real-codex-1',
        content: JSON.stringify({ session_id: 'cx-1', model: 'gpt-5-codex', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 500 } }),
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T11:00:05Z',
        tool_call_id: 'real-codex-2',
        content: JSON.stringify({ session_id: 'cx-1', model: 'gpt-5-codex', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } }),
      },
      // Turn 2: cumulative MCP snapshot 2 switches to claude-sonnet-4-5 + Anthropic cache_creation_input_tokens
      { type: 'USER_INPUT', created_at: '2026-11-29T11:01:00Z', content: 'turn 2' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T11:01:01Z',
        model: 'gemini-2.5-pro',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [
          { id: 'real-mcp-2', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } },
        ],
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T11:01:02Z',
        tool_call_id: 'real-mcp-2',
        content: JSON.stringify({
          session_id: 'ext-s1',
          model: 'claude-sonnet-4-5',
          cumulative_usage: true,
          usage: { input_tokens: 2_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 10_000, output_tokens: 0 },
        }),
      },
    ]);

    const res = computeUsage(convId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-29T11:02:00Z'));
    assert.equal(Object.prototype.toString, Object.prototype.toString);
    assert.equal(res.summary.total, 2100);

    // Codex kept complete snapshot with output=500 (not overwritten by older/incomplete output=100)
    assert.equal(res.codex.output, 500);

    // Cumulative MCP ext-s1: 1M gpt-4o ($2.50) + delta 1M claude-sonnet-4-5 ($3.00) = $5.50, status partial due to cache_creation_input_tokens
    const peer = res.externalProviders.find((p) => p.id === 'mcp:peer-llm');
    assert.ok(peer);
    assert.equal(peer.uncachedInput, 2_000_000);
    assert.equal(peer.cacheWrite, 10_000);
    assert.equal(peer.cost.status, 'partial');
    assert.ok(Math.abs(peer.cost.usd - 5.5) < 1e-9);
  });

  it('keeps pendingTools on single CANCELED GENERIC step, sorts root+subagent MCP snapshots by ts, and chooses best/monotonic Codex rollout', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const rootId = '44444444-4444-4444-4444-444444444444';
    const subId = '55555555-5555-5555-5555-555555555555';
    const codexSid = '66666666-6666-6666-6666-666666666666';

    writeJsonl(join(appData, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T12:00:00Z', content: 'root' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T12:00:01Z',
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [
          { id: 't-cancel', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } },
          { id: 't-sub', name: 'invoke_subagent', args: { Role: 'Child' } },
          { id: 't-mcp', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } },
          { id: 't-cx', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: { session_id: codexSid } } },
        ],
      },
      // Canceling t-cancel must NOT drop t-sub, t-mcp, or t-cx!
      { type: 'GENERIC', created_at: '2026-11-29T12:00:02Z', tool_call_id: 't-cancel', status: 'CANCELED', content: 'canceled' },
      { type: 'GENERIC', created_at: '2026-11-29T12:00:03Z', tool_call_id: 't-sub', content: `Created the following subagent: {"conversationId":"${subId}"}` },
      // Root MCP snapshot at 12:00:10 (later than subagent's 12:00:05)
      {
        type: 'GENERIC',
        created_at: '2026-11-29T12:00:10Z',
        tool_call_id: 't-mcp',
        content: JSON.stringify({
          session_id: 'shared-rt',
          model: 'claude-opus-4-1',
          cumulative_usage: true,
          usage: { input_tokens: 150, output_tokens: 0 },
        }),
      },
      { type: 'GENERIC', created_at: '2026-11-29T12:00:12Z', tool_call_id: 't-cx', content: 'done without json' },
    ]);

    writeJsonl(join(appData, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T12:00:04Z', content: 'sub' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T12:00:04Z',
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 's-mcp', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } }],
      },
      // Subagent MCP snapshot at 12:00:05 (earlier than root's 12:00:10)
      {
        type: 'GENERIC',
        created_at: '2026-11-29T12:00:05Z',
        tool_call_id: 's-mcp',
        content: JSON.stringify({
          session_id: 'shared-rt',
          model: 'gpt-4o',
          cumulative_usage: true,
          usage: { prompt_tokens: 100, completion_tokens: 0 },
        }),
      },
    ]);

    // Two Codex rollouts with same sessionId: older incomplete 110 vs complete 250 with replayed smaller event at tail
    writeJsonl(join(codexHome, 'sessions', '2026', '11', '29', `rollout-a-${codexSid}.jsonl`), [
      { type: 'session_meta', payload: { id: codexSid, model: 'gpt-5-codex', timestamp: '2026-11-29T12:00:11Z' } },
      { type: 'event_msg', timestamp: '2026-11-29T12:00:11Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } } },
    ]);
    writeJsonl(join(codexHome, 'sessions', '2026', '11', '29', `rollout-b-${codexSid}.jsonl`), [
      { type: 'session_meta', payload: { id: codexSid, model: 'gpt-5-codex', timestamp: '2026-11-29T12:00:11Z' } },
      { type: 'event_msg', timestamp: '2026-11-29T12:00:11Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50 } } } },
      // Trailing older snapshot replay must NOT regress monotonic lastUsage
      { type: 'event_msg', timestamp: '2026-11-29T12:00:12Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } } },
    ]);

    const res = computeUsage(rootId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-29T12:01:00Z'));
    assert.equal(res.summary.subagentCount, 1);
    const peer = res.externalProviders.find((p) => p.id === 'mcp:peer-llm');
    assert.ok(peer);
    // 100 gpt-4o ($0.00025) + 50 claude-opus-4-1 ($0.00075) = $0.001
    assert.equal(peer.total, 150);
    assert.ok(Math.abs(peer.cost.usd - 0.001) < 1e-9);
    // Codex picked rollout-b (200 in + 50 out = 250) and preserved monotonic high-water mark
    assert.equal(res.codex.uncachedInput, 200);
    assert.equal(res.codex.output, 50);
    assert.equal(res.codex.total, 250);
  });

  it('skips canceled Codex backfill, merges mixed respKey cumulative baseline, and merges same-session Codex miss candidates', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = '77777777-7777-7777-7777-777777777777';
    const cxSid = '88888888-8888-8888-8888-888888888888';

    writeJsonl(join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-29T13:00:00Z', content: 'mixed resp & cancel' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T13:00:01Z',
        model: 'gemini-2.5-pro',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [
          { id: 'c-cx-cancel', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_reply', Arguments: { session_id: cxSid } } },
          { id: 'm-1', name: 'call_mcp_tool', args: { ServerName: 'peer-mix', ToolName: 'chat', Arguments: {} } },
          { id: 'm-2', name: 'call_mcp_tool', args: { ServerName: 'peer-mix', ToolName: 'chat', Arguments: {} } },
          { id: 'm-3', name: 'call_mcp_tool', args: { ServerName: 'peer-mix', ToolName: 'chat', Arguments: {} } },
        ],
      },
      // Canceled codex_reply must NOT backfill old rollout usage
      { type: 'GENERIC', created_at: '2026-11-29T13:00:02Z', tool_call_id: 'c-cx-cancel', status: 'CANCELED', content: 'canceled' },
      // Mixed MCP: resp_1 non-cumulative 100 -> resp_1 cumulative 100 (deduped, advances baseline!) -> resp_2 cumulative 150 (delta +50 => total 150)
      {
        type: 'GENERIC',
        created_at: '2026-11-29T13:00:03Z',
        tool_call_id: 'm-1',
        content: JSON.stringify({ response_id: 'r1', session_id: 's-mix', model: 'gpt-4o', usage: { prompt_tokens: 100, completion_tokens: 0 } }),
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T13:00:04Z',
        tool_call_id: 'm-2',
        content: JSON.stringify({ response_id: 'r1', session_id: 's-mix', model: 'gpt-4o', cumulative_usage: true, usage: { prompt_tokens: 100, completion_tokens: 0 } }),
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T13:00:05Z',
        tool_call_id: 'm-3',
        content: JSON.stringify({ response_id: 'r2', session_id: 's-mix', model: 'gpt-4o', cumulative_usage: true, usage: { prompt_tokens: 150, completion_tokens: 0 } }),
      },
    ]);

    writeJsonl(join(codexHome, 'sessions', '2026', '11', '29', `rollout-${cxSid}.jsonl`), [
      { type: 'session_meta', payload: { id: cxSid, model: 'gpt-5-codex', timestamp: '2026-11-29T12:00:00Z' } },
      { type: 'event_msg', timestamp: '2026-11-29T12:00:01Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 999, cached_input_tokens: 0, output_tokens: 99 } } } },
    ]);

    const res = computeUsage(convId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-29T13:01:00Z'));
    assert.equal(res.codex.calls, 0);
    assert.equal(res.codex.total, 0);
    const mix = res.externalProviders.find((p) => p.id === 'mcp:peer-mix');
    assert.ok(mix);
    assert.equal(mix.total, 150);
  });

  it('calculates mixed DeepSeek Peak and Off-Peak costs across turns and external MCP calls', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();
    const convId = '99999999-1111-2222-3333-444444444444';

    // Turn 1: Mon 02:00 UTC (Peak) deepseek-flash; Turn 2: Mon 05:00 UTC (Off-Peak) deepseek-flash + Sun 02:00 UTC MCP deepseek-v4-pro
    writeJsonl(join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-30T02:00:00Z', content: 'peak turn' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T02:00:05Z',
        model: 'deepseek-flash',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
      { type: 'USER_INPUT', created_at: '2026-11-30T05:00:00Z', content: 'off-peak turn' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T05:00:05Z',
        model: 'DeepSeek-V4.1-Flash-1017',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
        tool_calls: [
          { id: 'ds-mcp-1', name: 'call_mcp_tool', args: { ServerName: 'ds-mcp', ToolName: 'chat', Arguments: {} } },
        ],
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-29T02:00:10Z',
        tool_call_id: 'ds-mcp-1',
        content: JSON.stringify({ model: 'deepseek-v4-pro', usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }),
      },
    ]);

    const res = computeUsage(convId, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-30T05:01:00Z'));
    // Peak 1M ($0.30) + Off-Peak 1M ($0.15) = $0.45
    assert.equal(res.summary.cost.status, 'complete');
    assert.ok(Math.abs(res.summary.cost.usd - 0.45) < 1e-9);
    // Turns are reversed: turns[0] is Turn 2 (Off-Peak $0.15), turns[1] is Turn 1 (Peak $0.30)
    assert.ok(Math.abs(res.turns[0].cost.usd - 0.15) < 1e-9);
    assert.ok(Math.abs(res.turns[1].cost.usd - 0.30) < 1e-9);
    // External MCP on Sunday (Off-Peak) deepseek-v4-pro: 1M * $0.66 = $0.66
    const dsMcp = res.externalProviders.find((p) => p.id === 'mcp:ds-mcp');
    assert.ok(dsMcp);
    assert.ok(Math.abs(dsMcp.cost.usd - 0.66) < 1e-9);
  });

  it('recovers truncated codex_review & external MCP from transcript_full.jsonl, salvages head/tail without full log, handles async codex_poll, and backfills null-usage codex_review via response session_id', () => {
    const appData = makeTempDir();
    const codexHome = makeTempDir();
    const store = new TranscriptStore();

    // Case 1: Truncated codex_review + truncated generic MCP in transcript.jsonl -> recovered from sibling transcript_full.jsonl (no rollout)
    const convFull = '12121212-aaaa-bbbb-cccc-121212121212';
    const fullReviewSid = 'rev-full-1111-2222-3333-444444444444';
    const fullCodexJson = JSON.stringify({
      session_id: fullReviewSid,
      turn_id: 'turn-1',
      reply: 'Detailed review...\n' + 'x'.repeat(200),
      usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 400 },
      status: 'completed',
      job_id: 'job-full-1',
      model: 'gpt-5-codex',
    });
    const truncCodexContent =
      'Created At: 2026-11-30T10:00:01Z\n' +
      fullCodexJson.slice(0, 60) +
      '\n<truncated 180 bytes>\n' +
      fullCodexJson.slice(-25);

    const fullMcpJson = JSON.stringify({
      model: 'deepseek-chat',
      reply: 'y'.repeat(200),
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
    });
    const truncMcpContent = fullMcpJson.slice(0, 40) + '\n<truncated 180 bytes>\n' + fullMcpJson.slice(-20);

    const compactPath1 = join(appData, 'brain', convFull, '.system_generated', 'logs', 'transcript.jsonl');
    const fullPath1 = join(appData, 'brain', convFull, '.system_generated', 'logs', 'transcript_full.jsonl');
    writeJsonl(compactPath1, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:00:00Z', content: 'review changes' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:01Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 20,
        tool_calls: [
          { id: 'rev-1', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } },
          { id: 'mcp-1', name: 'call_mcp_tool', args: { ServerName: 'peer-llm', ToolName: 'chat', Arguments: {} } },
        ],
      },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-30T10:00:10Z', tool_call_id: 'rev-1', content: truncCodexContent, truncated_fields: ['content'] },
      { step_index: 3, type: 'GENERIC', created_at: '2026-11-30T10:00:11Z', tool_call_id: 'mcp-1', content: truncMcpContent, truncated_fields: ['content'] },
    ]);
    writeJsonl(fullPath1, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:00:00Z', content: 'review changes' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:00:01Z', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-30T10:00:10Z', tool_call_id: 'rev-1', content: `Created At: 2026-11-30T10:00:01Z\n${fullCodexJson}` },
      { step_index: 3, type: 'GENERIC', created_at: '2026-11-30T10:00:11Z', tool_call_id: 'mcp-1', content: fullMcpJson },
    ]);

    const resFull = computeUsage(convFull, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-30T10:01:00Z'));
    assert.equal(resFull.codex.calls, 1);
    assert.equal(resFull.codex.uncachedInput, 2000);
    assert.equal(resFull.codex.cached, 3000);
    assert.equal(resFull.codex.output, 400);
    assert.equal(resFull.codex.models[0].model, 'gpt-5-codex');
    const peerFull = resFull.externalProviders.find((p) => p.id === 'mcp:peer-llm');
    assert.ok(peerFull);
    assert.equal(peerFull.total, 1200);

    // Case 2: Truncated codex_review WITHOUT transcript_full.jsonl -> salvages session_id, model, and usage from head/tail
    const convSalvage = '23232323-aaaa-bbbb-cccc-232323232323';
    const salvageContent =
      '{\n  "session_id": "rev-salvage-1",\n  "model": "gpt-5.4",\n  "reply": "start...' +
      '\n<truncated 500 bytes>\n' +
      '...end",\n  "usage": {"input_tokens": 1500, "cached_input_tokens": 500, "output_tokens": 250},\n  "status": "completed",\n  "job_id": "job-salvage-1"\n}';
    writeJsonl(join(appData, 'brain', convSalvage, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-30T10:10:00Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:10:01Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'rev-s', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } }],
      },
      { type: 'GENERIC', created_at: '2026-11-30T10:10:10Z', tool_call_id: 'rev-s', content: salvageContent, truncated_fields: ['content'] },
    ]);
    const resSalvage = computeUsage(convSalvage, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-30T10:11:00Z'));
    assert.equal(resSalvage.codex.calls, 1);
    assert.equal(resSalvage.codex.uncachedInput, 1000);
    assert.equal(resSalvage.codex.cached, 500);
    assert.equal(resSalvage.codex.output, 250);
    assert.equal(resSalvage.codex.models[0].model, 'gpt-5.4');

    // Case 3: Async codex_review (status=running) followed by truncated codex_poll (status=completed) -> counted as 1 Codex call, not mcp:codex-cli
    const convAsync = '34343434-aaaa-bbbb-cccc-343434343434';
    const asyncSid = 'rev-async-1111-2222-3333-444444444444';
    const pollFullJson = JSON.stringify({
      status: 'completed',
      session_id: asyncSid,
      job_id: 'job-async-1',
      tool: 'codex_review',
      model: 'gpt-5-codex',
      usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 700 },
      reply: 'z'.repeat(200),
    });
    writeJsonl(join(appData, 'brain', convAsync, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:20:00Z', content: 'async review' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:20:01Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'c-rev', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-30T10:22:01Z',
        tool_call_id: 'c-rev',
        content: JSON.stringify({ status: 'running', job_id: 'job-async-1', session_id: asyncSid, tool: 'codex_review' }),
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:22:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'c-poll', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_poll', Arguments: { job_id: 'job-async-1' } } }],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-11-30T10:23:00Z',
        tool_call_id: 'c-poll',
        content: pollFullJson.slice(0, 40) + '\n<truncated 300 bytes>\n' + pollFullJson.slice(-20),
        truncated_fields: ['content'],
      },
    ]);
    writeJsonl(join(appData, 'brain', convAsync, '.system_generated', 'logs', 'transcript_full.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-30T10:20:00Z', content: 'async review' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:20:01Z', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-30T10:22:01Z', tool_call_id: 'c-rev', content: JSON.stringify({ status: 'running', job_id: 'job-async-1', session_id: asyncSid, tool: 'codex_review' }) },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T10:22:02Z', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { step_index: 4, type: 'GENERIC', created_at: '2026-11-30T10:23:00Z', tool_call_id: 'c-poll', content: pollFullJson },
    ]);
    // Also place a rollout file with the same asyncSid to verify no double counting / calls=1
    writeJsonl(join(codexHome, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${asyncSid}.jsonl`), [
      { type: 'session_meta', payload: { id: asyncSid, model: 'gpt-5-codex', timestamp: '2026-11-30T10:20:02Z' } },
      { type: 'event_msg', timestamp: '2026-11-30T10:23:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 700 } } } },
    ]);
    const resAsync = computeUsage(convAsync, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-30T10:24:00Z'));
    assert.equal(resAsync.codex.calls, 1);
    assert.equal(resAsync.codex.uncachedInput, 2000);
    assert.equal(resAsync.codex.cached, 6000);
    assert.equal(resAsync.codex.output, 700);
    assert.equal(resAsync.externalProviders.filter((p) => p.id === 'mcp:codex-cli').length, 0);

    // Case 4: codex_review returns usage: null + session_id in response JSON -> backfilled from rollout by session_id
    const convNullUsage = '45454545-aaaa-bbbb-cccc-454545454545';
    const nullUsageSid = 'rev-null-1111-2222-3333-444444444444';
    writeJsonl(join(appData, 'brain', convNullUsage, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', created_at: '2026-11-30T10:30:00Z', content: 'review null usage' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:30:01Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: [{ id: 'c-null', name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_review', Arguments: { cwd: 'C:/repo' } } }],
      },
      {
        type: 'GENERIC',
        created_at: '2026-11-30T10:30:10Z',
        tool_call_id: 'c-null',
        content: JSON.stringify({ status: 'completed', session_id: nullUsageSid, usage: null, reply: 'looks good' }),
      },
    ]);
    writeJsonl(join(codexHome, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${nullUsageSid}.jsonl`), [
      { type: 'session_meta', payload: { id: nullUsageSid, model: 'gpt-5-codex', timestamp: '2026-11-30T10:30:02Z' } },
      { type: 'event_msg', timestamp: '2026-11-30T10:30:09Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 350 } } } },
    ]);
    const resNull = computeUsage(convNullUsage, store, [appData], { CODEX_HOME: codexHome }, Date.parse('2026-11-30T10:31:00Z'));
    assert.equal(resNull.codex.calls, 1);
    assert.equal(resNull.codex.uncachedInput, 1000);
    assert.equal(resNull.codex.cached, 2000);
    assert.equal(resNull.codex.output, 350);
    assert.equal(resNull.codex.models[0].model, 'gpt-5-codex');
  });
});
