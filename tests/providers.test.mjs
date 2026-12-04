import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizeUsagePayload,
  parseCodexToolCall,
  parseStrictJsonResponse,
  sniffExternalMcpResult,
} from '../sidecars/token_panel/providers.mjs';

describe('providers usage normalization & strict MCP sniffing', () => {
  it('normalizes OpenAI, Anthropic, and Gemini cache semantics accurately', () => {
    const openai = normalizeUsagePayload({
      model: 'gpt-4o',
      usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } },
    });
    assert.equal(openai.uncachedInput, 600);
    assert.equal(openai.cached, 400);
    assert.equal(openai.output, 200);
    assert.equal(openai.model, 'gpt-4o');

    const anthropic = normalizeUsagePayload({
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: 300, cache_read_input_tokens: 700, cache_creation_input_tokens: 100, output_tokens: 150 },
    });
    assert.equal(anthropic.uncachedInput, 300);
    assert.equal(anthropic.cached, 700);
    assert.equal(anthropic.output, 150);
    assert.equal(anthropic.hasCacheWrite, true);

    const gemini = normalizeUsagePayload({
      modelVersion: 'gemini-2.5-pro',
      usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 800, candidatesTokenCount: 100, thoughtsTokenCount: 50 },
    });
    assert.equal(gemini.uncachedInput, 400);
    assert.equal(gemini.cached, 800);
    assert.equal(gemini.output, 150);
    assert.equal(gemini.model, 'gemini-2.5-pro');
  });

  it('ignores non-LLM tool outputs, embedded JSON snippets in prose, and failed steps', () => {
    // Plain text containing JSON snippet must NOT trigger strict JSON parser
    const embedded = parseStrictJsonResponse('Read file result:\n{"usage":{"input_tokens":999,"output_tokens":10}}');
    assert.equal(embedded, null);

    const withMeta = parseStrictJsonResponse(
      'Created At: 2026-11-29T10:00:00Z\nCompleted At: 2026-11-29T10:00:01Z\n{"model":"claude-sonnet-4-5","usage":{"input_tokens":50,"output_tokens":10}}',
    );
    assert.equal(withMeta.model, 'claude-sonnet-4-5');

    // Non-LLM built-in tool must not be sniffed even if structuredContent looks like usage
    const nonLlm = sniffExternalMcpResult(
      { name: 'read_file', args: {} },
      { status: 'DONE', structuredContent: { usage: { input_tokens: 100, output_tokens: 20 } } },
    );
    assert.equal(nonLlm, null);

    // Failed MCP step must not be counted
    const errored = sniffExternalMcpResult(
      { name: 'call_mcp_tool', args: { ServerName: 'claude-peer', ToolName: 'ask', Arguments: {} } },
      { status: 'ERROR', content: '{"usage":{"input_tokens":100,"output_tokens":20}}' },
    );
    assert.equal(errored, null);

    // Codex tool is handled by Codex adapter, not generic sniffer
    const codex = sniffExternalMcpResult(
      { name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_exec', Arguments: {} } },
      { status: 'DONE', content: '{"usage":{"input_tokens":100,"output_tokens":20}}' },
    );
    assert.equal(codex, null);

    // codex_poll is also recognized as a Codex tool and excluded from generic MCP sniffing
    assert.deepEqual(
      parseCodexToolCall({
        name: 'call_mcp_tool',
        args: { ServerName: 'codex-cli', ToolName: 'codex_poll', Arguments: { job_id: 'job-123' } },
      }),
      { tool: 'codex_poll', args: { job_id: 'job-123' } },
    );
    assert.deepEqual(
      parseCodexToolCall({ name: 'mcp_codex_poll', args: { job_id: 'job-123' } }),
      { tool: 'codex_poll', args: { job_id: 'job-123' } },
    );
    const codexPollSniff = sniffExternalMcpResult(
      { name: 'call_mcp_tool', args: { ServerName: 'codex-cli', ToolName: 'codex_poll', Arguments: { job_id: 'job-123' } } },
      { status: 'DONE', content: '{"status":"completed","usage":{"input_tokens":100,"output_tokens":20}}' },
    );
    assert.equal(codexPollSniff, null);
  });

  it('sniffs generic MCP tool calls from structuredContent or strict JSON and falls back to args.model', () => {
    const res = sniffExternalMcpResult(
      {
        id: 'tc-1',
        name: 'call_mcp_tool',
        args: {
          ServerName: 'DeepSeek MCP',
          ToolName: 'chat',
          Arguments: JSON.stringify({ model: 'deepseek-chat' }),
        },
      },
      {
        status: 'DONE',
        tool_call_id: 'tc-1',
        structuredContent: {
          usage: { prompt_tokens: 500, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 200 } },
        },
        content: '{"usage":{"prompt_tokens":500,"completion_tokens":100}}',
      },
    );

    assert.equal(res.providerId, 'mcp:deepseek-mcp');
    assert.equal(res.displayName, 'DeepSeek MCP');
    assert.equal(res.model, 'deepseek-chat');
    assert.equal(res.uncachedInput, 300);
    assert.equal(res.cached, 200);
    assert.equal(res.output, 100);
    assert.equal(res.callKey, 'call:tc-1');
  });

  it('rejects bare tokenizer responses, tracks Anthropic cache_creation_input_tokens, Gemini toolUsePromptTokenCount, and prefers providerResponseId', () => {
    // Pure tokenizer MCP tool returning bare { input_tokens, output_tokens: 0 } must NOT be sniffed
    const tokenizer = sniffExternalMcpResult(
      { id: 'tok-1', name: 'call_mcp_tool', args: { ServerName: 'tiktoken-mcp', ToolName: 'count_tokens', Arguments: {} } },
      { status: 'DONE', tool_call_id: 'tok-1', structuredContent: { input_tokens: 512, output_tokens: 0 } },
    );
    assert.equal(tokenizer, null);

    // Even without tokenizer tool name, bare { input_tokens, output_tokens: 0 } lacks generation signal
    const bareZeroOut = normalizeUsagePayload({ input_tokens: 200, output_tokens: 0 });
    assert.equal(bareZeroOut, null);

    // Bare Gemini with positive toolUsePromptTokenCount IS recognized
    const bareGemTool = normalizeUsagePayload({ promptTokenCount: 200, toolUsePromptTokenCount: 50 });
    assert.equal(bareGemTool.uncachedInput, 250);

    // Bare Anthropic with cache_read_input_tokens=0 and positive cache_creation_input_tokens IS recognized
    const bareAnthWrite = normalizeUsagePayload({
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 500,
      output_tokens: 0,
    });
    assert.equal(bareAnthWrite.cacheWrite, 500);
    assert.equal(bareAnthWrite.hasCacheWrite, true);

    // Anthropic cache_creation_input_tokens only (even with 0 output/uncached) is preserved as cacheWrite
    const anthWriteOnly = sniffExternalMcpResult(
      { id: 'a-1', name: 'call_mcp_tool', args: { ServerName: 'claude-mcp', ToolName: 'chat', Arguments: {} } },
      {
        status: 'DONE',
        tool_call_id: 'a-1',
        content: JSON.stringify({
          id: 'msg_123',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 4000, output_tokens: 0 },
        }),
      },
    );
    assert.equal(anthWriteOnly.cacheWrite, 4000);
    assert.equal(anthWriteOnly.hasCacheWrite, true);
    assert.equal(anthWriteOnly.callKey, 'resp:msg_123');

    // Gemini toolUsePromptTokenCount + cachedContentTokenCount + thoughtsTokenCount
    const gemTool = normalizeUsagePayload({
      modelVersion: 'gemini-2.5-pro',
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 300,
        toolUsePromptTokenCount: 250,
        candidatesTokenCount: 100,
        thoughtsTokenCount: 50,
      },
    });
    assert.equal(gemTool.uncachedInput, 950);
    assert.equal(gemTool.cached, 300);
    assert.equal(gemTool.output, 150);
  });
});
