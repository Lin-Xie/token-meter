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
  it('uses cross-platform node command and clean plugin.json without author', () => {
    const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
    const pluginJson = JSON.parse(readFileSync(join(rootDir, 'plugin.json'), 'utf-8'));
    const sidecarJson = JSON.parse(readFileSync(join(rootDir, 'sidecars', 'token_panel', 'sidecar.json'), 'utf-8'));

    assert.equal(pluginJson.name, 'token-meter');
    assert.equal('author' in pluginJson, false);
    assert.equal(sidecarJson.command, 'node');
    assert.equal(sidecarJson.command.endsWith('.exe'), false);
  });
});
