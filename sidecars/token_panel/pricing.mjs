import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const BUILTIN_PRICES_VERSION = 3;
export const BUILTIN_PRICES_UPDATED = '2026-11-29';
export const DEFAULT_EXCHANGE_RATE = 7.2;
const PRICING_SCHEMA_VERSION = 1;
const MAX_CUSTOM_MODELS = 200;
const MAX_PROVIDER_BINDINGS = 100;
const EXCHANGE_RATE_TIMEOUT_MS = 6000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Official Chinese statutory public holidays (State Council 2026 & 2027 schedules, YYYY-MM-DD).
// DeepSeek treats full weekends and Chinese public holidays as 24h Off-Peak.
const CN_PUBLIC_HOLIDAYS = new Set([
  // 2026: 元旦, 春节, 清明, 劳动节, 端午, 中秋, 国庆
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  // 2027: 元旦, 春节, 清明, 劳动节, 端午, 中秋, 国庆
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]);

const MODEL_NORMALIZATION_ALIASES = Object.freeze({
  'gemini-flash-worker-agy': 'gemini-3.8-flash',
  'deepseek-v4.1-flash': 'deepseek-flash',
  'deepseek-v4.1-flash-1017': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-v4-pro-0813': 'deepseek-v4-pro',
});

/**
 * Built-in reference prices (USD per 1M tokens).
 * Standard 3-tier pricing: uncached input, cache read, output.
 */
export const BUILTIN_MODEL_PRICES = Object.freeze({
  // Google Gemini (standard tier; Carbon/Argon reflect post-intro standard rates effective 2026-12-01)
  'gemini-4-carbon': Object.freeze({ input: 4.0, cacheRead: 0.2, output: 20.0, provider: 'Google' }),
  'gemini-4-argon': Object.freeze({ input: 4.0, cacheRead: 0.2, output: 20.0, provider: 'Google' }),
  'gemini-4-neon': Object.freeze({ input: 3.0, cacheRead: 0.15, output: 15.0, provider: 'Google' }),
  'gemini-4-hydrogen': Object.freeze({ input: 1.5, cacheRead: 0.075, output: 7.5, provider: 'Google' }),
  'gemini-3.8-flash': Object.freeze({ input: 0.75, cacheRead: 0.075, output: 3.75, provider: 'Google' }),
  'gemini-3.7-flash': Object.freeze({ input: 0.75, cacheRead: 0.075, output: 3.75, provider: 'Google' }),
  'gemini-3.6-flash': Object.freeze({ input: 0.75, cacheRead: 0.075, output: 3.75, provider: 'Google' }),
  'gemini-3.5-flash': Object.freeze({ input: 1.5, cacheRead: 0.15, output: 9.0, provider: 'Google' }),
  'gemini-3.5-flash-lite': Object.freeze({ input: 0.3, cacheRead: 0.03, output: 2.5, provider: 'Google' }),
  'gemini-3.1-pro-preview': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 12.0, provider: 'Google' }),
  'gemini-3.1-pro': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 12.0, provider: 'Google' }),
  'gemini-3.1-flash-lite-preview': Object.freeze({ input: 0.25, cacheRead: 0.025, output: 1.5, provider: 'Google' }),
  'gemini-3.1-flash-lite': Object.freeze({ input: 0.25, cacheRead: 0.025, output: 1.5, provider: 'Google' }),
  'gemini-3-pro-preview': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 12.0, provider: 'Google' }),
  'gemini-3-pro': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 12.0, provider: 'Google' }),
  'gemini-3-flash-preview': Object.freeze({ input: 0.5, cacheRead: 0.05, output: 3.0, provider: 'Google' }),
  'gemini-3-flash': Object.freeze({ input: 0.5, cacheRead: 0.05, output: 3.0, provider: 'Google' }),
  'gemini-2.5-pro': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'Google' }),
  'gemini-2.5-flash': Object.freeze({ input: 0.3, cacheRead: 0.03, output: 2.5, provider: 'Google' }),
  'gemini-2.5-flash-lite': Object.freeze({ input: 0.1, cacheRead: 0.01, output: 0.4, provider: 'Google' }),
  'gemini-2.0-flash': Object.freeze({ input: 0.1, cacheRead: 0.025, output: 0.4, provider: 'Google' }),

  // Anthropic Claude
  'claude-fable-5-2': Object.freeze({ input: 8.0, cacheRead: 0.2, output: 40.0, provider: 'Anthropic' }),
  'claude-mythos-5-2': Object.freeze({ input: 8.0, cacheRead: 0.2, output: 40.0, provider: 'Anthropic' }),
  'claude-fable-5-1': Object.freeze({ input: 10.0, cacheRead: 0.25, output: 50.0, provider: 'Anthropic' }),
  'claude-opus-5-5': Object.freeze({ input: 4.0, cacheRead: 0.2, output: 20.0, provider: 'Anthropic' }),
  'claude-opus-5': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 25.0, provider: 'Anthropic' }),
  'claude-sonnet-5-5': Object.freeze({ input: 2.0, cacheRead: 0.1, output: 10.0, provider: 'Anthropic' }),
  'claude-sonnet-5': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 10.0, provider: 'Anthropic' }),
  'claude-haiku-5-5': Object.freeze({ input: 0.1, cacheRead: 0.01, output: 0.5, provider: 'Anthropic' }),
  'claude-opus-4-8': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 25.0, provider: 'Anthropic' }),
  'claude-opus-4-7': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 25.0, provider: 'Anthropic' }),
  'claude-opus-4-6': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 25.0, provider: 'Anthropic' }),
  'claude-opus-4-5': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 25.0, provider: 'Anthropic' }),
  'claude-opus-4-1': Object.freeze({ input: 15.0, cacheRead: 1.5, output: 75.0, provider: 'Anthropic' }),
  'claude-opus-4': Object.freeze({ input: 15.0, cacheRead: 1.5, output: 75.0, provider: 'Anthropic' }),
  'claude-sonnet-4-7': Object.freeze({ input: 1.5, cacheRead: 0.15, output: 7.5, provider: 'Anthropic' }),
  'claude-sonnet-4-6': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Anthropic' }),
  'claude-sonnet-4-5': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Anthropic' }),
  'claude-sonnet-4': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Anthropic' }),
  'claude-3-7-sonnet': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Anthropic' }),
  'claude-3-5-sonnet': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Anthropic' }),
  'claude-haiku-4-5': Object.freeze({ input: 1.0, cacheRead: 0.1, output: 5.0, provider: 'Anthropic' }),
  'claude-3-5-haiku': Object.freeze({ input: 0.8, cacheRead: 0.08, output: 4.0, provider: 'Anthropic' }),

  // OpenAI / Codex
  'gpt-6.2-astra': Object.freeze({ input: 8.0, cacheRead: 0.4, output: 40.0, provider: 'OpenAI' }),
  'gpt-6.2-sol': Object.freeze({ input: 2.0, cacheRead: 0.1, output: 10.0, provider: 'OpenAI' }),
  'gpt-6.1-terra': Object.freeze({ input: 1.0, cacheRead: 0.05, output: 5.0, provider: 'OpenAI' }),
  'gpt-6.1-sol': Object.freeze({ input: 2.0, cacheRead: 0.1, output: 10.0, provider: 'OpenAI' }),
  'gpt-6-astra': Object.freeze({ input: 10.0, cacheRead: 1.0, output: 50.0, provider: 'OpenAI' }),
  'gpt-6-sol': Object.freeze({ input: 2.0, cacheRead: 0.1, output: 10.0, provider: 'OpenAI' }),
  'gpt-6-luna': Object.freeze({ input: 0.1, cacheRead: 0.01, output: 0.5, provider: 'OpenAI' }),
  'gpt-5.6-sol': Object.freeze({ input: 4.0, cacheRead: 0.4, output: 20.0, provider: 'OpenAI' }),
  'gpt-5.6-terra': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 12.0, provider: 'OpenAI' }),
  'gpt-5.6-luna': Object.freeze({ input: 0.2, cacheRead: 0.02, output: 1.2, provider: 'OpenAI' }),
  'gpt-5.5': Object.freeze({ input: 5.0, cacheRead: 0.5, output: 30.0, provider: 'OpenAI' }),
  'gpt-5.5-pro': Object.freeze({ input: 30.0, cacheRead: 30.0, output: 180.0, provider: 'OpenAI' }),
  'gpt-5.4': Object.freeze({ input: 2.5, cacheRead: 0.25, output: 15.0, provider: 'OpenAI' }),
  'gpt-5.4-codex': Object.freeze({ input: 2.5, cacheRead: 0.25, output: 15.0, provider: 'OpenAI' }),
  'gpt-5.4-pro': Object.freeze({ input: 30.0, cacheRead: 30.0, output: 180.0, provider: 'OpenAI' }),
  'gpt-5.4-mini': Object.freeze({ input: 0.75, cacheRead: 0.075, output: 4.5, provider: 'OpenAI' }),
  'gpt-5.4-nano': Object.freeze({ input: 0.2, cacheRead: 0.02, output: 1.25, provider: 'OpenAI' }),
  'gpt-5.3-codex': Object.freeze({ input: 1.75, cacheRead: 0.175, output: 14.0, provider: 'OpenAI' }),
  'gpt-5.3-codex-spark': Object.freeze({ input: 1.75, cacheRead: 0.175, output: 14.0, provider: 'OpenAI' }),
  'gpt-5.2-codex': Object.freeze({ input: 1.75, cacheRead: 0.175, output: 14.0, provider: 'OpenAI' }),
  'gpt-5.2': Object.freeze({ input: 1.75, cacheRead: 0.175, output: 14.0, provider: 'OpenAI' }),
  'gpt-5.2-pro': Object.freeze({ input: 21.0, cacheRead: 21.0, output: 168.0, provider: 'OpenAI' }),
  'gpt-5.1-codex-max': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'OpenAI' }),
  'gpt-5.1-codex': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'OpenAI' }),
  'gpt-5.1-codex-mini': Object.freeze({ input: 0.25, cacheRead: 0.025, output: 2.0, provider: 'OpenAI' }),
  'gpt-5.1': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'OpenAI' }),
  'gpt-5-codex': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'OpenAI' }),
  'gpt-5-pro': Object.freeze({ input: 15.0, cacheRead: 15.0, output: 120.0, provider: 'OpenAI' }),
  'gpt-5': Object.freeze({ input: 1.25, cacheRead: 0.125, output: 10.0, provider: 'OpenAI' }),
  'gpt-5-mini': Object.freeze({ input: 0.25, cacheRead: 0.025, output: 2.0, provider: 'OpenAI' }),
  'gpt-5-nano': Object.freeze({ input: 0.05, cacheRead: 0.005, output: 0.4, provider: 'OpenAI' }),
  'gpt-4.1': Object.freeze({ input: 2.0, cacheRead: 0.5, output: 8.0, provider: 'OpenAI' }),
  'gpt-4.1-mini': Object.freeze({ input: 0.4, cacheRead: 0.1, output: 1.6, provider: 'OpenAI' }),
  'gpt-4.1-nano': Object.freeze({ input: 0.1, cacheRead: 0.025, output: 0.4, provider: 'OpenAI' }),
  'gpt-4o': Object.freeze({ input: 2.5, cacheRead: 1.25, output: 10.0, provider: 'OpenAI' }),
  'gpt-4o-mini': Object.freeze({ input: 0.15, cacheRead: 0.075, output: 0.6, provider: 'OpenAI' }),
  'o3': Object.freeze({ input: 2.0, cacheRead: 0.5, output: 8.0, provider: 'OpenAI' }),
  'o3-mini': Object.freeze({ input: 1.1, cacheRead: 0.55, output: 4.4, provider: 'OpenAI' }),
  'o4-mini': Object.freeze({ input: 1.1, cacheRead: 0.275, output: 4.4, provider: 'OpenAI' }),
  'codex-mini-latest': Object.freeze({ input: 1.5, cacheRead: 0.375, output: 6.0, provider: 'OpenAI' }),

  // DeepSeek (official api-docs.deepseek.com V4 Peak / Off-Peak schedule; legacy V3/R1 aliases retained flat)
  'deepseek-v4-pro': Object.freeze({
    input: 1.32,
    cacheRead: 0.044,
    output: 3.96,
    offPeak: Object.freeze({ input: 0.66, cacheRead: 0.022, output: 1.98 }),
    pricingSchedule: 'deepseek-v4',
    provider: 'DeepSeek',
  }),
  'deepseek-flash': Object.freeze({
    input: 0.3,
    cacheRead: 0.006,
    output: 1.2,
    offPeak: Object.freeze({ input: 0.15, cacheRead: 0.003, output: 0.6 }),
    pricingSchedule: 'deepseek-v4',
    provider: 'DeepSeek',
  }),
  'deepseek-chat': Object.freeze({ input: 0.28, cacheRead: 0.028, output: 0.42, provider: 'DeepSeek' }),
  'deepseek-reasoner': Object.freeze({ input: 0.28, cacheRead: 0.028, output: 0.42, provider: 'DeepSeek' }),

  // xAI Grok (standard <200K tier)
  'grok-4.7': Object.freeze({ input: 2.0, cacheRead: 0.5, output: 6.0, provider: 'xAI' }),
  'grok-4.6': Object.freeze({ input: 2.0, cacheRead: 0.5, output: 6.0, provider: 'xAI' }),
  'grok-4.5': Object.freeze({ input: 2.0, cacheRead: 0.3, output: 6.0, provider: 'xAI' }),
  'grok-4.3': Object.freeze({ input: 1.25, cacheRead: 0.2, output: 2.5, provider: 'xAI' }),
  'grok-4.20': Object.freeze({ input: 1.25, cacheRead: 0.2, output: 2.5, provider: 'xAI' }),
  'grok-code-fast-1': Object.freeze({ input: 1.0, cacheRead: 0.2, output: 2.0, provider: 'xAI' }),

  // Alibaba Qwen (international Model Studio rates)
  'qwen4-max': Object.freeze({ input: 1.5, cacheRead: 0.075, output: 4.5, provider: 'Alibaba' }),
  'qwen3.5-plus': Object.freeze({ input: 0.4, cacheRead: 0.04, output: 2.4, provider: 'Alibaba' }),
  'qwen3.5-flash': Object.freeze({ input: 0.1, cacheRead: 0.01, output: 0.4, provider: 'Alibaba' }),

  // Moonshot Kimi
  'kimi-k3.1-pro-highspeed': Object.freeze({ input: 4.0, cacheRead: 0.2, output: 20.0, provider: 'Moonshot' }),
  'kimi-k3.1-pro': Object.freeze({ input: 2.0, cacheRead: 0.2, output: 10.0, provider: 'Moonshot' }),
  'kimi-k3': Object.freeze({ input: 3.0, cacheRead: 0.3, output: 15.0, provider: 'Moonshot' }),

  // Zhipu GLM
  'glm-5.3': Object.freeze({ input: 1.4, cacheRead: 0.14, output: 4.4, provider: 'Zhipu' }),
  'glm-5.2': Object.freeze({ input: 1.4, cacheRead: 0.14, output: 4.4, provider: 'Zhipu' }),
  'glm-5.2-fast': Object.freeze({ input: 2.29, cacheRead: 0.23, output: 8.0, provider: 'Zhipu' }),
  'glm-5.3-flashx': Object.freeze({ input: 0.37, cacheRead: 0.037, output: 1.25, provider: 'Zhipu' }),
  'glm-5.3-flash': Object.freeze({ input: 0.15, cacheRead: 0.015, output: 0.5, provider: 'Zhipu' }),
  'glm-4.7-flash': Object.freeze({ input: 0.0, cacheRead: 0.0, output: 0.0, provider: 'Zhipu' }),

  // MiniMax
  'minimax-m3': Object.freeze({ input: 0.3, cacheRead: 0.06, output: 1.2, provider: 'MiniMax' }),
  'minimax-m3.1-flash': Object.freeze({ input: 0.15, cacheRead: 0.03, output: 0.6, provider: 'MiniMax' }),

  // Mistral
  'mistral-large-4': Object.freeze({ input: 0.7, cacheRead: 0.07, output: 2.1, provider: 'Mistral' }),
  'mistral-large-3': Object.freeze({ input: 0.5, cacheRead: 0.05, output: 1.5, provider: 'Mistral' }),
  'mistral-medium-3.5': Object.freeze({ input: 1.5, cacheRead: 0.15, output: 7.5, provider: 'Mistral' }),
  'mistral-small-4': Object.freeze({ input: 0.15, cacheRead: 0.015, output: 0.6, provider: 'Mistral' }),
  'codestral': Object.freeze({ input: 0.3, cacheRead: 0.03, output: 0.9, provider: 'Mistral' }),
});

function localDateStr(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isSafeModelKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return !FORBIDDEN_KEYS.has(trimmed) && !FORBIDDEN_KEYS.has(trimmed.toLowerCase());
}

function validPriceNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100_000;
}

function validRateNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 10_000;
}

function parseStrictPriceNum(rawVal) {
  return validPriceNumber(rawVal) ? rawVal : NaN;
}

function sanitizePriceEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = parseStrictPriceNum(raw.input);
  const cacheRead = parseStrictPriceNum(raw.cacheRead);
  const output = parseStrictPriceNum(raw.output);
  if (!validPriceNumber(input) || !validPriceNumber(cacheRead) || !validPriceNumber(output)) {
    return null;
  }
  return { input, cacheRead, output };
}

function sanitizeCustomModels(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_CUSTOM_MODELS) break;
    if (!isSafeModelKey(k)) continue;
    const cleaned = sanitizePriceEntry(v);
    if (!cleaned) continue;
    out[k.trim()] = cleaned;
    count += 1;
  }
  return { ...out };
}

function sanitizeProviderBindings(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  let count = 0;
  for (const [pid, model] of Object.entries(raw)) {
    if (count >= MAX_PROVIDER_BINDINGS) break;
    if (!isSafeModelKey(pid) || !isSafeModelKey(model)) continue;
    out[pid.trim()] = model.trim();
    count += 1;
  }
  return { ...out };
}

export function defaultPricingConfig() {
  return {
    schemaVersion: PRICING_SCHEMA_VERSION,
    revision: 1,
    currency: 'USD',
    exchangeRate: DEFAULT_EXCHANGE_RATE,
    rateMode: 'auto',
    autoUpdateRate: true,
    rateSource: 'default',
    rateUpdatedDate: null,
    lastAutoAttemptDate: null,
    customModels: {},
    providerDefaultModels: {},
  };
}

function sanitizeConfig(raw) {
  const base = defaultPricingConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const currency = raw.currency === 'CNY' ? 'CNY' : 'USD';
  const exchangeRate = validRateNumber(raw.exchangeRate) ? raw.exchangeRate : DEFAULT_EXCHANGE_RATE;
  const rateMode = raw.rateMode === 'manual' ? 'manual' : 'auto';
  const autoUpdateRate = typeof raw.autoUpdateRate === 'boolean' ? raw.autoUpdateRate : true;
  const rateSource =
    typeof raw.rateSource === 'string' && raw.rateSource.trim() && raw.rateSource.length <= 64
      ? raw.rateSource.trim()
      : 'default';
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const rateUpdatedDate =
    typeof raw.rateUpdatedDate === 'string' && dateRe.test(raw.rateUpdatedDate) ? raw.rateUpdatedDate : null;
  const lastAutoAttemptDate =
    typeof raw.lastAutoAttemptDate === 'string' && dateRe.test(raw.lastAutoAttemptDate)
      ? raw.lastAutoAttemptDate
      : null;
  const revNum = Number(raw.revision);
  const revision = Number.isInteger(revNum) && revNum >= 1 ? revNum : 1;

  return {
    schemaVersion: PRICING_SCHEMA_VERSION,
    revision,
    currency,
    exchangeRate,
    rateMode,
    autoUpdateRate,
    rateSource,
    rateUpdatedDate,
    lastAutoAttemptDate,
    customModels: sanitizeCustomModels(raw.customModels),
    providerDefaultModels: sanitizeProviderBindings(raw.providerDefaultModels),
  };
}

/**
 * Determine whether an epoch timestamp falls in DeepSeek official Peak hours:
 * Mon-Fri 01:00-04:00 UTC and 06:00-10:00 UTC (09:00-12:00 / 14:00-18:00 Beijing Time),
 * excluding weekends and Chinese statutory public holidays.
 * Returns `null` when timestamp is invalid/missing.
 */
export function isDeepSeekPeakTime(tsMs) {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  const d = new Date(tsMs);
  const utcDay = d.getUTCDay();
  if (utcDay === 0 || utcDay === 6) return false;
  const utcHour = d.getUTCHours();
  const inPeakWindow = (utcHour >= 1 && utcHour < 4) || (utcHour >= 6 && utcHour < 10);
  if (!inPeakWindow) return false;
  // During 01:00-10:00 UTC, UTC calendar date equals Beijing (UTC+8) date
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  if (CN_PUBLIC_HOLIDAYS.has(`${y}-${m}-${day}`)) return false;
  return true;
}

/**
 * Returns true if `modelName` maps to a built-in model with an active off-peak pricing schedule
 * and `tsMs` falls in an off-peak window.
 */
export function isOffPeakForModel(modelName, tsMs) {
  if (!modelName || typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return false;
  const resolved = resolveModelPrice(modelName, null);
  if (!resolved?.price?.offPeak) return false;
  if (resolved.price.pricingSchedule === 'deepseek-v4') {
    return isDeepSeekPeakTime(tsMs) === false;
  }
  return false;
}

/**
 * Generate strictly normalized candidate keys for model lookup.
 * Does NOT perform bare startsWith matching to avoid mini/nano/variant collisions.
 */
function buildNormalizedCandidates(rawModel) {
  const candidates = [];
  const seen = new Set();
  const push = (val) => {
    if (val && !seen.has(val) && isSafeModelKey(val)) {
      seen.add(val);
      candidates.push(val);
    }
  };

  let cur = rawModel.trim().toLowerCase();
  // Strip optional openrouter/ wrapper prefix, then known vendor namespace prefixes
  cur = cur.replace(/^openrouter\//, '');
  cur = cur.replace(
    /^(?:models|openai|anthropic|google|deepseek|x-ai|xai|qwen|alibaba|moonshotai|moonshot|z-ai|zhipu|zhipuai|minimax|minimaxai|mistralai|mistral)\//,
    '',
  );
  // Strip Bedrock-style Anthropic prefix (e.g. global.anthropic.claude-sonnet-4-7)
  cur = cur.replace(/^(?:(?:global|us|eu)\.)?anthropic\./, '');
  push(cur);

  // Strip known date snapshots or -latest suffix
  const strippedDate = cur
    .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{8})$/, '')
    .replace(/-latest$/, '');
  push(strippedDate);

  // Strip whitelisted thinking/effort suffixes (e.g. gemini-4-neon-high, claude-opus-5-5-thinking)
  const effortSuffixRe = /-(?:minimal|low|medium|high|xhigh|thinking)$/;
  const strippedEffort = cur.replace(effortSuffixRe, '');
  const strippedDateEffort = strippedDate.replace(effortSuffixRe, '');
  for (const base of [cur, strippedDate, strippedEffort, strippedDateEffort]) {
    push(base);
    if (base.endsWith('-tiered')) {
      push(base.slice(0, -'-tiered'.length));
    }
  }

  for (const cand of [...candidates]) {
    if (Object.prototype.hasOwnProperty.call(MODEL_NORMALIZATION_ALIASES, cand)) {
      push(MODEL_NORMALIZATION_ALIASES[cand]);
    }
    const orch = /^gemini-pro-orchestrator-(carbon|argon|neon|hydrogen)$/.exec(cand);
    if (orch) {
      push(`gemini-4-${orch[1]}`);
    }
    if (cand.startsWith('claude-')) {
      push(cand.replace(/(\d)\.(\d)/g, '$1-$2'));
      push(cand.replace(/-(\d)-(\d)(?=-|$)/g, '-$1.$2'));
    }
  }

  return candidates;
}

function findCustomMatch(key, customModels) {
  if (!customModels || typeof customModels !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(customModels, key)) {
    return { key, price: customModels[key] };
  }
  const lower = key.toLowerCase();
  for (const [ck, cv] of Object.entries(customModels)) {
    if (ck.toLowerCase() === lower) {
      return { key: ck, price: cv };
    }
  }
  return null;
}

/**
 * Resolve model pricing in priority order:
 * 1. Exact user override
 * 2. Exact built-in table match
 * 3. Whitelisted normalization rules (namespace prefix, date snapshot, Claude dot/dash)
 * 4. null (unpriced)
 */
export function resolveModelPrice(modelName, config = null) {
  if (!isSafeModelKey(modelName)) return null;
  const raw = modelName.trim();
  if (raw === '未知模型' || raw === '__unknown__' || raw === '__default__') return null;

  const customModels = config?.customModels || {};

  // 1. Exact user override
  const exactCustom = findCustomMatch(raw, customModels);
  if (exactCustom) {
    return { matchedKey: exactCustom.key, source: 'custom', price: exactCustom.price };
  }

  // 2. Exact built-in match
  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_PRICES, lower)) {
    return { matchedKey: lower, source: 'builtin', price: BUILTIN_MODEL_PRICES[lower] };
  }

  // 3. Whitelisted normalized candidates
  const candidates = buildNormalizedCandidates(raw);
  for (const cand of candidates) {
    const customCand = findCustomMatch(cand, customModels);
    if (customCand) {
      return { matchedKey: customCand.key, source: 'custom', price: customCand.price };
    }
    if (Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_PRICES, cand)) {
      return { matchedKey: cand, source: 'builtin', price: BUILTIN_MODEL_PRICES[cand] };
    }
  }

  return null;
}

/**
 * Compute USD cost for a single model usage bucket.
 */
export function calcModelCost(modelName, usage, config = null, { tsMs = null } = {}) {
  const input = Math.max(0, Number(usage?.input ?? usage?.uncachedInput ?? 0) || 0);
  const cache = Math.max(0, Number(usage?.cache ?? usage?.cached ?? 0) || 0);
  const output = Math.max(0, Number(usage?.output ?? 0) || 0);
  const resolved = resolveModelPrice(modelName, config);

  if (!resolved) {
    return {
      priced: false,
      matchedKey: null,
      source: null,
      price: null,
      usd: null,
      inputUsd: null,
      cacheUsd: null,
      outputUsd: null,
    };
  }

  const { price, matchedKey, source } = resolved;
  let inputUsd;
  let cacheUsd;
  let outputUsd;

  if (price.offPeak) {
    if (usage?.offPeak && typeof usage.offPeak === 'object') {
      const offIn = Math.min(input, Math.max(0, Number(usage.offPeak.input ?? usage.offPeak.uncachedInput ?? 0) || 0));
      const offCache = Math.min(cache, Math.max(0, Number(usage.offPeak.cache ?? usage.offPeak.cached ?? 0) || 0));
      const offOut = Math.min(output, Math.max(0, Number(usage.offPeak.output ?? 0) || 0));
      const peakIn = input - offIn;
      const peakCache = cache - offCache;
      const peakOut = output - offOut;
      inputUsd = (peakIn * price.input + offIn * price.offPeak.input) / 1_000_000;
      cacheUsd = (peakCache * price.cacheRead + offCache * price.offPeak.cacheRead) / 1_000_000;
      outputUsd = (peakOut * price.output + offOut * price.offPeak.output) / 1_000_000;
    } else {
      const effectiveTs = tsMs ?? usage?.tsMs ?? null;
      const isOffPeak =
        typeof effectiveTs === 'number' &&
        Number.isFinite(effectiveTs) &&
        effectiveTs > 0 &&
        price.pricingSchedule === 'deepseek-v4' &&
        isDeepSeekPeakTime(effectiveTs) === false;
      const activeRate = isOffPeak ? price.offPeak : price;
      inputUsd = (input * activeRate.input) / 1_000_000;
      cacheUsd = (cache * activeRate.cacheRead) / 1_000_000;
      outputUsd = (output * activeRate.output) / 1_000_000;
    }
  } else {
    inputUsd = (input * price.input) / 1_000_000;
    cacheUsd = (cache * price.cacheRead) / 1_000_000;
    outputUsd = (output * price.output) / 1_000_000;
  }

  return {
    priced: true,
    matchedKey,
    source,
    price: { input: price.input, cacheRead: price.cacheRead, output: price.output },
    usd: inputUsd + cacheUsd + outputUsd,
    inputUsd,
    cacheUsd,
    outputUsd,
  };
}

/**
 * Aggregate cost across a model->usage map or plain object.
 * Must be called BEFORE display-level filtering of '未知模型'.
 */
export function calcBucketCost(modelMapOrObj, config = null, { fallbackModel = null } = {}) {
  const entries =
    modelMapOrObj instanceof Map
      ? [...modelMapOrObj.entries()]
      : Object.entries(modelMapOrObj || {});

  let totalTokens = 0;
  let pricedTokens = 0;
  let inputUsd = 0;
  let cacheUsd = 0;
  let outputUsd = 0;
  let pricedCount = 0;
  let hasUncoveredCharge = false;
  const unpricedSet = new Set();

  for (const [rawModel, m] of entries) {
    if (!m || typeof m !== 'object') continue;
    const input = Math.max(0, Number(m.input ?? m.uncachedInput ?? 0) || 0);
    const cache = Math.max(0, Number(m.cache ?? m.cached ?? 0) || 0);
    const output = Math.max(0, Number(m.output ?? 0) || 0);
    const cacheWrite = Math.max(0, Number(m.cacheWrite ?? 0) || 0);
    if (cacheWrite > 0) hasUncoveredCharge = true;
    const tok = input + cache + output;
    if (tok <= 0 && cacheWrite <= 0) continue;

    totalTokens += tok + cacheWrite;
    const isUnknownKey = !rawModel || rawModel === '未知模型' || rawModel === '__unknown__' || rawModel === '__default__';
    const effectiveModel = isUnknownKey ? (fallbackModel || null) : rawModel;

    if (!effectiveModel) {
      unpricedSet.add('未知模型');
      continue;
    }

    const res = calcModelCost(effectiveModel, { input, cache, output, offPeak: m.offPeak }, config);
    if (!res.priced) {
      unpricedSet.add(effectiveModel);
      continue;
    }

    pricedCount += 1;
    pricedTokens += tok;
    inputUsd += res.inputUsd;
    cacheUsd += res.cacheUsd;
    outputUsd += res.outputUsd;
  }

  const unpricedModels = [...unpricedSet].sort();
  if (totalTokens === 0) {
    return {
      usd: 0,
      inputUsd: 0,
      cacheUsd: 0,
      outputUsd: 0,
      status: 'empty',
      unpricedModels: [],
      hasCacheWrite: false,
    };
  }

  if (pricedCount === 0) {
    return {
      usd: null,
      inputUsd: null,
      cacheUsd: null,
      outputUsd: null,
      status: 'unpriced',
      unpricedModels,
      hasCacheWrite: hasUncoveredCharge,
    };
  }

  const usd = inputUsd + cacheUsd + outputUsd;
  const status = hasUncoveredCharge || unpricedModels.length > 0 || pricedTokens < totalTokens ? 'partial' : 'complete';
  return {
    usd,
    inputUsd,
    cacheUsd,
    outputUsd,
    status,
    unpricedModels,
    hasCacheWrite: hasUncoveredCharge,
  };
}

/**
 * Merge multiple cost summaries cleanly while preserving complete/partial/unpriced semantics.
 */
export function mergeCosts(costList) {
  let hasAnyNonEmpty = false;
  let hasAnyPriced = false;
  let hasAnyUnpriced = false;
  let inputUsd = 0;
  let cacheUsd = 0;
  let outputUsd = 0;
  const unpricedSet = new Set();

  for (const c of costList || []) {
    if (!c || c.status === 'empty') continue;
    hasAnyNonEmpty = true;
    for (const m of c.unpricedModels || []) unpricedSet.add(m);
    if (c.status === 'unpriced') {
      hasAnyUnpriced = true;
      continue;
    }
    hasAnyPriced = true;
    if (c.status === 'partial') hasAnyUnpriced = true;
    inputUsd += c.inputUsd || 0;
    cacheUsd += c.cacheUsd || 0;
    outputUsd += c.outputUsd || 0;
  }

  if (!hasAnyNonEmpty) {
    return { usd: 0, inputUsd: 0, cacheUsd: 0, outputUsd: 0, status: 'empty', unpricedModels: [] };
  }
  const unpricedModels = [...unpricedSet].sort();
  if (!hasAnyPriced) {
    return { usd: null, inputUsd: null, cacheUsd: null, outputUsd: null, status: 'unpriced', unpricedModels };
  }
  return {
    usd: inputUsd + cacheUsd + outputUsd,
    inputUsd,
    cacheUsd,
    outputUsd,
    status: hasAnyUnpriced || unpricedModels.length > 0 ? 'partial' : 'complete',
    unpricedModels,
  };
}

export function getPricingFilePath(env = process.env) {
  const dir =
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    env.ANTIGRAVITY_PLUGIN_DATA ||
    env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'token-meter');
  return join(dir, 'pricing.v1.json');
}

function writeAtomicSync(targetPath, contentStr, seq = 0) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${seq}.tmp`;
  let fd;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    const buf = Buffer.from(contentStr, 'utf-8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    try {
      fsyncSync(fd);
    } catch {
      // fsync may be unsupported on some virtual filesystems
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore tmp cleanup failure
    }
    throw err;
  }
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchUsdCnyRate(fetchImpl = globalThis.fetch, timeoutMs = EXCHANGE_RATE_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable');
  }
  const deadline = Date.now() + timeoutMs;
  const sources = [
    {
      name: 'open.er-api.com',
      url: 'https://open.er-api.com/v6/latest/USD',
      extract: (d) => d?.rates?.CNY,
    },
    {
      name: 'frankfurter.app',
      url: 'https://api.frankfurter.app/latest?from=USD&to=CNY',
      extract: (d) => d?.rates?.CNY,
    },
  ];

  let lastErr = null;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i];
    const remaining = deadline - Date.now();
    if (remaining <= 200) break;
    const sourcesLeft = sources.length - i;
    const perSourceBudget = sourcesLeft > 1 ? Math.max(500, Math.floor(remaining / sourcesLeft)) : remaining;
    try {
      const json = await fetchJsonWithTimeout(src.url, fetchImpl, perSourceBudget);
      const rawRate = src.extract(json);
      if (typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate > 0.1 && rawRate < 1000) {
        return { rate: rawRate, source: src.name };
      }
      lastErr = new Error(`Invalid CNY rate from ${src.name}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to fetch exchange rate');
}

export class PricingStore {
  constructor(filePath = null, env = process.env) {
    this.filePath = filePath || getPricingFilePath(env);
    this._writeSeq = 0;
    this._rateSeq = 0;
    this._refreshPromise = null;
    this.config = this._load();
  }

  _load() {
    if (!existsSync(this.filePath)) {
      return defaultPricingConfig();
    }
    try {
      const rawText = readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(rawText);
      return sanitizeConfig(parsed);
    } catch {
      try {
        const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
        renameSync(this.filePath, backupPath);
      } catch {
        // ignore backup failure
      }
      return defaultPricingConfig();
    }
  }

  _persist(nextConfig) {
    this._writeSeq += 1;
    writeAtomicSync(this.filePath, JSON.stringify(nextConfig, null, 2), this._writeSeq);
    this.config = nextConfig;
  }

  getConfig() {
    return this.config;
  }

  getPublicMeta() {
    const c = this.config;
    return {
      currency: c.currency,
      exchangeRate: c.exchangeRate,
      rateMode: c.rateMode,
      autoUpdateRate: c.autoUpdateRate,
      rateSource: c.rateSource,
      rateUpdatedDate: c.rateUpdatedDate,
      revision: c.revision,
      builtinVersion: BUILTIN_PRICES_VERSION,
      builtinUpdated: BUILTIN_PRICES_UPDATED,
    };
  }

  getSnapshot() {
    return {
      ...this.config,
      builtinVersion: BUILTIN_PRICES_VERSION,
      builtinUpdated: BUILTIN_PRICES_UPDATED,
      builtinPrices: BUILTIN_MODEL_PRICES,
    };
  }

  update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Invalid pricing patch');
    }
    const next = {
      ...this.config,
      customModels: { ...this.config.customModels },
      providerDefaultModels: { ...this.config.providerDefaultModels },
    };

    if (patch.currency !== undefined) {
      if (patch.currency !== 'USD' && patch.currency !== 'CNY') {
        throw new Error('Invalid currency');
      }
      next.currency = patch.currency;
    }

    if (patch.autoUpdateRate !== undefined) {
      next.autoUpdateRate = Boolean(patch.autoUpdateRate);
      if (next.autoUpdateRate && patch.rateMode === 'auto') {
        next.rateMode = 'auto';
      }
      this._rateSeq += 1;
    }

    if (patch.rateMode === 'auto' || patch.rateMode === 'manual') {
      next.rateMode = patch.rateMode;
      this._rateSeq += 1;
    }

    if (patch.exchangeRate !== undefined) {
      if (!validRateNumber(patch.exchangeRate)) {
        throw new Error('Invalid exchange rate');
      }
      next.exchangeRate = patch.exchangeRate;
      next.rateMode = 'manual';
      next.rateSource = 'manual';
      next.rateUpdatedDate = localDateStr();
      this._rateSeq += 1;
    }

    if (patch.customModels !== undefined) {
      if (!patch.customModels || typeof patch.customModels !== 'object' || Array.isArray(patch.customModels)) {
        throw new Error('Invalid customModels map');
      }
      next.customModels = sanitizeCustomModels(patch.customModels);
    }

    if (patch.upsertModel !== undefined) {
      const item = patch.upsertModel;
      if (!item || typeof item !== 'object' || !isSafeModelKey(item.model)) {
        throw new Error('Invalid model identifier');
      }
      const cleaned = sanitizePriceEntry(item);
      if (!cleaned) {
        throw new Error('Invalid model prices (must be finite numbers >= 0)');
      }
      const key = item.model.trim();
      if (!Object.prototype.hasOwnProperty.call(next.customModels, key) && Object.keys(next.customModels).length >= MAX_CUSTOM_MODELS) {
        throw new Error('Custom models limit reached');
      }
      next.customModels[key] = cleaned;
    }

    if (patch.deleteModel !== undefined) {
      if (!isSafeModelKey(patch.deleteModel)) {
        throw new Error('Invalid model identifier');
      }
      delete next.customModels[patch.deleteModel.trim()];
    }

    if (patch.providerDefaultModels !== undefined) {
      if (!patch.providerDefaultModels || typeof patch.providerDefaultModels !== 'object' || Array.isArray(patch.providerDefaultModels)) {
        throw new Error('Invalid providerDefaultModels');
      }
      for (const [pid, model] of Object.entries(patch.providerDefaultModels)) {
        if (!isSafeModelKey(pid)) continue;
        if (model === null || model === '') {
          delete next.providerDefaultModels[pid.trim()];
        } else if (isSafeModelKey(model)) {
          next.providerDefaultModels[pid.trim()] = model.trim();
        }
      }
      next.providerDefaultModels = sanitizeProviderBindings(next.providerDefaultModels);
    }

    if (patch.bindProvider !== undefined) {
      const b = patch.bindProvider;
      if (!b || typeof b !== 'object' || !isSafeModelKey(b.providerId)) {
        throw new Error('Invalid provider binding');
      }
      const pid = b.providerId.trim();
      if (!b.model || (typeof b.model === 'string' && !b.model.trim())) {
        delete next.providerDefaultModels[pid];
      } else if (isSafeModelKey(b.model)) {
        if (
          !Object.prototype.hasOwnProperty.call(next.providerDefaultModels, pid) &&
          Object.keys(next.providerDefaultModels).length >= MAX_PROVIDER_BINDINGS
        ) {
          throw new Error('Provider bindings limit reached');
        }
        next.providerDefaultModels[pid] = b.model.trim();
      } else {
        throw new Error('Invalid bound model identifier');
      }
    }

    next.revision = (this.config.revision || 1) + 1;
    this._persist(next);
    return this.getSnapshot();
  }

  reset() {
    const next = defaultPricingConfig();
    next.revision = (this.config.revision || 1) + 1;
    this._rateSeq += 1;
    this._persist(next);
    return this.getSnapshot();
  }

  async refreshExchangeRate({ force = false, nowMs = Date.now(), fetchImpl = globalThis.fetch } = {}) {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    const run = async () => {
      const todayKey = localDateStr(nowMs);
      const startConfig = this.config;

      if (!force) {
        if (!startConfig.autoUpdateRate || startConfig.rateMode !== 'auto') {
          return { refreshed: false, skipped: true, reason: 'disabled_or_manual' };
        }
        if (startConfig.lastAutoAttemptDate === todayKey) {
          return { refreshed: false, skipped: true, reason: 'already_attempted_today' };
        }
        // Record attempt date before network call to prevent restart storms
        const marked = {
          ...startConfig,
          lastAutoAttemptDate: todayKey,
        };
        try {
          this._persist(marked);
        } catch {
          // continue even if pre-mark fails
        }
      }

      const expectedRateSeq = this._rateSeq;
      try {
        const { rate, source } = await fetchUsdCnyRate(fetchImpl);
        const latest = this.config;
        if (this._rateSeq !== expectedRateSeq) {
          return { refreshed: false, skipped: true, reason: 'superseded_by_user' };
        }
        if (!force && (!latest.autoUpdateRate || latest.rateMode !== 'auto')) {
          return { refreshed: false, skipped: true, reason: 'superseded_by_user' };
        }
        const updated = {
          ...latest,
          exchangeRate: Number(rate.toFixed(4)),
          rateMode: 'auto',
          rateSource: source,
          rateUpdatedDate: todayKey,
          lastAutoAttemptDate: todayKey,
          revision: latest.revision + 1,
        };
        this._persist(updated);
        return { refreshed: true, rate: updated.exchangeRate, source };
      } catch (err) {
        return { refreshed: false, error: err?.message || 'Fetch failed' };
      }
    };

    this._refreshPromise = run().finally(() => {
      this._refreshPromise = null;
    });
    return this._refreshPromise;
  }

  maybeAutoRefresh(nowMs = Date.now(), fetchImpl = globalThis.fetch) {
    const todayKey = localDateStr(nowMs);
    if (
      !this._refreshPromise &&
      this.config.autoUpdateRate &&
      this.config.rateMode === 'auto' &&
      this.config.lastAutoAttemptDate !== todayKey
    ) {
      this.refreshExchangeRate({ force: false, nowMs, fetchImpl }).catch(() => {});
    }
  }
}
