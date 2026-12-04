const CODEX_TOOLS = new Set(['codex_exec', 'codex_reply', 'codex_review', 'codex_poll']);
const DIRECT_CODEX_RE = /(?:^|_)(codex_exec|codex_reply|codex_review|codex_poll)$/i;

const NON_LLM_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'manage_task',
  'send_message',
  'ask_question',
  'update_focus',
  'update_steps',
  'exit_plan_mode',
  'schedule',
  'swarm',
  'search_marketplace',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
  'run_workflow',
  'enter_plan_mode',
  'manage_mcp',
]);

const TOKENIZER_TOOL_RE = /(?:^|[_-])(count_?tokens?|tokenize|token_?count)(?:$|[_-])/i;

const nonNegNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export function unwrapJsonString(val) {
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

export function parseToolArgs(raw) {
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

export function normalizeServerId(name) {
  const cleaned = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'unknown-mcp';
}

/**
 * Normalize a tool call descriptor into `{ callId, isMcp, serverName, toolName, args }`.
 */
export function parseToolCallDescriptor(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const rawName = unwrapJsonString(tool.name);
  if (!rawName) return null;
  const rawArgs = parseToolArgs(tool.args);
  const callId = unwrapJsonString(tool.id || tool.call_id || tool.tool_call_id) || null;

  if (rawName === 'call_mcp_tool') {
    const serverName = unwrapJsonString(rawArgs.ServerName);
    const toolName = unwrapJsonString(rawArgs.ToolName);
    const args = parseToolArgs(rawArgs.Arguments);
    return {
      callId,
      isMcp: true,
      serverName: serverName || null,
      toolName: toolName.toLowerCase(),
      args,
    };
  }

  const mcpDirect = /^mcp_([a-z0-9-]+?)_(.+)$/i.exec(rawName);
  if (mcpDirect) {
    return {
      callId,
      isMcp: true,
      serverName: mcpDirect[1],
      toolName: mcpDirect[2].toLowerCase(),
      args: rawArgs,
    };
  }

  return {
    callId,
    isMcp: false,
    serverName: null,
    toolName: rawName.toLowerCase(),
    args: rawArgs,
  };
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
 * Parse a step response strictly as a whole JSON object (or use structuredContent).
 * Never extracts embedded JSON fragments out of arbitrary prose/file/command output.
 */
export function parseStrictJsonResponse(content, step = null) {
  if (step && step.structuredContent && typeof step.structuredContent === 'object' && !Array.isArray(step.structuredContent)) {
    return step.structuredContent;
  }
  if (typeof content !== 'string' || !content.trim()) return null;

  // Strip leading host timestamp metadata lines such as `Created At: ...` / `Completed At: ...`
  const lines = content.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx].trim();
    if (!line || /^(?:Created At|Completed At|Status):\s*/i.test(line)) {
      idx += 1;
    } else {
      break;
    }
  }
  const rest = lines.slice(idx).join('\n').trim();
  if (!rest.startsWith('{') || !rest.endsWith('}')) return null;

  try {
    const parsed = JSON.parse(rest);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickModelString(...values) {
  for (const v of values) {
    if (typeof v === 'string') {
      const t = v.trim();
      if (t && t.length <= 160 && !/^unknown$/i.test(t)) return t;
    }
  }
  return null;
}

function pickIdString(...values) {
  for (const v of values) {
    if (typeof v === 'string') {
      const t = v.trim();
      if (t && t.length <= 160) return t;
    }
  }
  return null;
}

/**
 * Normalize OpenAI, Anthropic, Gemini, or generic usage payloads into `{ uncachedInput, cached, output, cacheWrite, model, ... }`.
 */
export function normalizeUsagePayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const envelopeCandidate =
    (obj.total_token_usage && typeof obj.total_token_usage === 'object' && obj.total_token_usage) ||
    (obj.usage && typeof obj.usage === 'object' && obj.usage) ||
    (obj.token_usage && typeof obj.token_usage === 'object' && obj.token_usage) ||
    (obj.usageMetadata && typeof obj.usageMetadata === 'object' && obj.usageMetadata) ||
    (obj.response?.usage && typeof obj.response.usage === 'object' && obj.response.usage) ||
    (obj.structuredContent?.usage && typeof obj.structuredContent.usage === 'object' && obj.structuredContent.usage) ||
    null;

  // Allow bare top-level usage ONLY when any generation/cache/tool-prompt field is positive (exclude pure tokenizer tools).
  const isPos = (v) => {
    const n = nonNegNum(v);
    return n !== null && n > 0;
  };
  const hasBareCompletionSignal =
    !envelopeCandidate &&
    (isPos(obj.output_tokens) ||
      isPos(obj.completion_tokens) ||
      isPos(obj.candidatesTokenCount) ||
      isPos(obj.thoughtsTokenCount) ||
      isPos(obj.cache_read_input_tokens) ||
      isPos(obj.cache_creation_input_tokens) ||
      isPos(obj.cached_input_tokens) ||
      isPos(obj.cachedContentTokenCount) ||
      isPos(obj.toolUsePromptTokenCount) ||
      (Array.isArray(obj.choices) && obj.choices.length > 0) ||
      (Array.isArray(obj.candidates) && obj.candidates.length > 0));

  const usageCandidate = envelopeCandidate || (hasBareCompletionSignal ? obj : null);

  if (!usageCandidate || typeof usageCandidate !== 'object' || Array.isArray(usageCandidate)) {
    return null;
  }

  const u = usageCandidate;
  let uncachedInput = null;
  let cached = 0;
  let output = null;
  let cacheWrite = 0;

  const anthCacheRead = nonNegNum(u.cache_read_input_tokens);
  const anthCacheWrite = nonNegNum(u.cache_creation_input_tokens);

  const gemPrompt = nonNegNum(u.promptTokenCount);
  const gemToolPrompt = nonNegNum(u.toolUsePromptTokenCount);
  const gemCandidates = nonNegNum(u.candidatesTokenCount);
  const gemCached = nonNegNum(u.cachedContentTokenCount);
  const gemThoughts = nonNegNum(u.thoughtsTokenCount);

  if (anthCacheRead !== null || anthCacheWrite !== null) {
    // Anthropic semantics: input_tokens is uncached input; cache_read_input_tokens and cache_creation_input_tokens are separate.
    const inTok = nonNegNum(u.input_tokens);
    const outTok = nonNegNum(u.output_tokens);
    if (inTok === null && anthCacheRead === null && anthCacheWrite === null && outTok === null) return null;
    uncachedInput = inTok ?? 0;
    cached = anthCacheRead ?? 0;
    cacheWrite = anthCacheWrite ?? 0;
    output = outTok ?? 0;
  } else if (gemPrompt !== null || gemCandidates !== null || gemToolPrompt !== null) {
    // Gemini semantics: promptTokenCount includes cachedContentTokenCount; toolUsePromptTokenCount is additional uncached input.
    const c = gemCached ?? 0;
    uncachedInput = Math.max(0, (gemPrompt ?? 0) - c) + (gemToolPrompt ?? 0);
    cached = c;
    output = (gemCandidates ?? 0) + (gemThoughts ?? 0);
  } else {
    // OpenAI / Codex / generic semantics: input_tokens / prompt_tokens includes cached tokens.
    const rawIn = nonNegNum(u.input_tokens) ?? nonNegNum(u.prompt_tokens);
    const rawCached =
      nonNegNum(u.cached_input_tokens) ??
      nonNegNum(u.prompt_tokens_details?.cached_tokens) ??
      nonNegNum(u.input_tokens_details?.cached_tokens) ??
      nonNegNum(u.cached_tokens);
    const rawOut =
      nonNegNum(u.output_tokens) ??
      nonNegNum(u.completion_tokens);

    if (rawIn === null && rawCached === null && rawOut === null) return null;
    const totalIn = rawIn ?? (rawCached ?? 0);
    cached = rawCached ?? 0;
    uncachedInput = Math.max(0, totalIn - cached);
    output = rawOut ?? 0;
  }

  const model = pickModelString(
    obj.model,
    obj.modelVersion,
    obj.model_name,
    obj.response?.model,
    obj.structuredContent?.model,
    u.model,
  );
  const sessionId = pickIdString(
    obj.session_id,
    obj.sessionId,
    obj.conversation_id,
    obj.conversationId,
  );
  const providerResponseId = pickIdString(
    obj.response_id,
    obj.responseId,
    obj.response?.id,
    obj.id,
  );
  const isCumulative = Boolean(
    obj.total_token_usage ||
    obj.cumulative_usage === true ||
    obj.usage_mode === 'cumulative',
  );

  return {
    uncachedInput,
    cached,
    output,
    cacheWrite,
    model,
    sessionId,
    providerResponseId,
    isCumulative,
    hasCacheWrite: cacheWrite > 0,
  };
}

/**
 * Extract model identifier from a Codex rollout entry when present.
 */
export function extractCodexRolloutModel(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const p = entry.payload;
  if (!p || typeof p !== 'object') return null;
  return pickModelString(
    p.model,
    p.info?.model,
    p.metadata?.model,
    p.turn_context?.model,
  );
}

/**
 * Sniff non-Codex external MCP tool results that return structured LLM token usage.
 */
export function sniffExternalMcpResult(tool, step, descriptor = null) {
  if (!step || typeof step !== 'object') return null;
  if (step.status === 'ERROR' || step.status === 'CANCELED') return null;
  if (parseCodexToolCall(tool)) return null;

  const desc = descriptor || parseToolCallDescriptor(tool);
  if (!desc || !desc.isMcp) return null;
  if (!desc.toolName || NON_LLM_TOOLS.has(desc.toolName) || TOKENIZER_TOOL_RE.test(desc.toolName)) return null;
  if (!desc.serverName) return null;

  const obj = parseStrictJsonResponse(step.content, step);
  if (!obj) return null;

  const normalized = normalizeUsagePayload(obj);
  if (!normalized) return null;
  if (normalized.uncachedInput + normalized.cached + normalized.output + normalized.cacheWrite <= 0) return null;

  const serverNorm = normalizeServerId(desc.serverName);
  const argModel = pickModelString(desc.args?.model, desc.args?.Model);
  const model = normalized.model || argModel || null;
  const stepCallId = unwrapJsonString(step.tool_call_id || step.call_id) || desc.callId || null;
  const respKey = normalized.providerResponseId ? `resp:${normalized.providerResponseId}` : null;
  const dedupeKey = respKey || (stepCallId ? `call:${stepCallId}` : null);

  return {
    providerId: `mcp:${serverNorm}`,
    displayName: desc.serverName,
    kind: 'mcp',
    toolName: desc.toolName,
    model,
    sessionId: normalized.sessionId,
    respKey,
    callKey: dedupeKey,
    isCumulative: normalized.isCumulative,
    uncachedInput: normalized.uncachedInput,
    cached: normalized.cached,
    output: normalized.output,
    cacheWrite: normalized.cacheWrite,
    hasCacheWrite: normalized.hasCacheWrite,
  };
}

export const BUILTIN_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'codex',
    displayName: 'Codex',
    kind: 'builtin',
    historySource: 'native_logs',
  }),
]);
