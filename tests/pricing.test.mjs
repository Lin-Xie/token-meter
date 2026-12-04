import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BUILTIN_MODEL_PRICES,
  BUILTIN_PRICES_UPDATED,
  BUILTIN_PRICES_VERSION,
  calcBucketCost,
  calcModelCost,
  isDeepSeekPeakTime,
  isOffPeakForModel,
  mergeCosts,
  PricingStore,
  resolveModelPrice,
} from '../sidecars/token_panel/pricing.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tm-price-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('resolveModelPrice & cost math', () => {
  it('resolves exact, custom override, and strict normalized aliases without prefix collisions', () => {
    const cfg = {
      customModels: {
        'my-custom-model': { input: 1, cacheRead: 0.1, output: 4 },
        'gpt-5-mini': { input: 0.5, cacheRead: 0.05, output: 2.5 },
      },
    };

    assert.equal(resolveModelPrice('my-custom-model', cfg).source, 'custom');
    assert.equal(resolveModelPrice('gpt-5-mini', cfg).price.input, 0.5);
    // Built-in gpt-5 should not be confused with gpt-5-mini
    assert.equal(resolveModelPrice('gpt-5', cfg).price.input, BUILTIN_MODEL_PRICES['gpt-5'].input);
    assert.equal(resolveModelPrice('o3-mini', cfg).price.input, BUILTIN_MODEL_PRICES['o3-mini'].input);
    assert.equal(resolveModelPrice('o3', cfg).price.input, BUILTIN_MODEL_PRICES['o3'].input);

    // Whitelisted normalization: provider namespace + date snapshot + Claude dot/dash + thinking effort suffixes
    assert.equal(resolveModelPrice('google/gemini-2.5-pro', cfg).matchedKey, 'gemini-2.5-pro');
    assert.equal(resolveModelPrice('claude-sonnet-4-5-20250929', cfg).matchedKey, 'claude-sonnet-4-5');
    assert.equal(resolveModelPrice('claude-sonnet-4.5', cfg).matchedKey, 'claude-sonnet-4-5');

    assert.equal(BUILTIN_PRICES_VERSION, 3);
    assert.equal(BUILTIN_PRICES_UPDATED, '2026-11-29');

    const neonHigh = resolveModelPrice('gemini-4-neon-high', cfg);
    assert.equal(neonHigh.matchedKey, 'gemini-4-neon');
    assert.equal(neonHigh.price.input, 3.0);
    assert.equal(neonHigh.price.cacheRead, 0.15);
    assert.equal(neonHigh.price.output, 15.0);

    assert.equal(resolveModelPrice('gemini-4-carbon-xhigh', cfg).matchedKey, 'gemini-4-carbon');
    assert.equal(resolveModelPrice('gpt-6.2-sol-high', cfg).matchedKey, 'gpt-6.2-sol');
    assert.equal(resolveModelPrice('claude-opus-5.5-thinking', cfg).matchedKey, 'claude-opus-5-5');

    // Antigravity tiered / orchestrator / worker-agy mappings
    const hTierHigh = resolveModelPrice('gemini-4-hydrogen-tiered-high', cfg);
    assert.equal(hTierHigh.matchedKey, 'gemini-4-hydrogen');
    assert.equal(hTierHigh.price.input, 1.5);
    assert.equal(hTierHigh.price.cacheRead, 0.075);
    assert.equal(hTierHigh.price.output, 7.5);
    assert.equal(resolveModelPrice('gemini-4-hydrogen-tiered-xhigh', cfg).matchedKey, 'gemini-4-hydrogen');
    assert.equal(resolveModelPrice('gemini-3.8-flash-tiered-high', cfg).matchedKey, 'gemini-3.8-flash');

    const orchNeon = resolveModelPrice('gemini-pro-orchestrator-neon', cfg);
    assert.equal(orchNeon.matchedKey, 'gemini-4-neon');
    assert.equal(orchNeon.price.input, 3.0);
    assert.equal(resolveModelPrice('gemini-pro-orchestrator-carbon', cfg).matchedKey, 'gemini-4-carbon');
    assert.equal(resolveModelPrice('gemini-pro-orchestrator-neon-high', cfg).matchedKey, 'gemini-4-neon');

    const workerAgy = resolveModelPrice('gemini-flash-worker-agy', cfg);
    assert.equal(workerAgy.matchedKey, 'gemini-3.8-flash');
    assert.equal(workerAgy.price.input, 0.75);
    assert.equal(workerAgy.price.cacheRead, 0.075);
    assert.equal(workerAgy.price.output, 3.75);

    assert.equal(
      resolveModelPrice('gemini-flash-worker-agy', {
        customModels: { 'gemini-flash-worker-agy': { input: 0.5, cacheRead: 0.05, output: 2.0 } },
      }).source,
      'custom',
    );
    assert.equal(
      resolveModelPrice('gemini-4-hydrogen-tiered-high', {
        customModels: { 'gemini-4-hydrogen': { input: 1.2, cacheRead: 0.06, output: 6.0 } },
      }).source,
      'custom',
    );

    // New vendor & OpenRouter namespaces
    assert.equal(resolveModelPrice('openrouter/anthropic/claude-fable-5.2', cfg).matchedKey, 'claude-fable-5-2');
    assert.equal(resolveModelPrice('global.anthropic.claude-sonnet-4-7', cfg).matchedKey, 'claude-sonnet-4-7');
    assert.equal(resolveModelPrice('x-ai/grok-4.7', cfg).matchedKey, 'grok-4.7');
    assert.equal(resolveModelPrice('qwen/qwen4-max', cfg).matchedKey, 'qwen4-max');
    assert.equal(resolveModelPrice('moonshotai/kimi-k3.1-pro', cfg).matchedKey, 'kimi-k3.1-pro');
    assert.equal(resolveModelPrice('z-ai/glm-5.3', cfg).matchedKey, 'glm-5.3');
    assert.equal(resolveModelPrice('minimax/minimax-m3', cfg).matchedKey, 'minimax-m3');
    assert.equal(resolveModelPrice('mistralai/mistral-large-4', cfg).matchedKey, 'mistral-large-4');
    assert.equal(resolveModelPrice('mistral-medium-3.5', cfg).matchedKey, 'mistral-medium-3.5');

    // Updated OpenAI / DeepSeek prices without mini/nano collisions
    for (const k of ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.2']) {
      const r = resolveModelPrice(k, cfg);
      assert.equal(r.price.input, 1.75);
      assert.equal(r.price.cacheRead, 0.175);
      assert.equal(r.price.output, 14.0);
    }
    assert.equal(resolveModelPrice('gpt-5.4', cfg).price.input, 2.5);
    assert.equal(resolveModelPrice('gpt-5.4-mini', cfg).price.input, 0.75);
    assert.equal(resolveModelPrice('deepseek-v4-pro', cfg).price.input, 1.32);
    assert.equal(resolveModelPrice('deepseek-flash', cfg).price.input, 0.3);
    assert.equal(Object.prototype.hasOwnProperty.call(BUILTIN_MODEL_PRICES, 'deepseek-v4-flash'), false);
    for (const alias of [
      'DeepSeek-V4.1-Flash-1017',
      'deepseek-v4.1-flash',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
    ]) {
      assert.equal(resolveModelPrice(alias, cfg).matchedKey, 'deepseek-flash');
    }
    assert.equal(resolveModelPrice('DeepSeek-V4-Pro-0813', cfg).matchedKey, 'deepseek-v4-pro');

    // Unknown/unverified variants must stay unpriced (never guessed!)
    assert.equal(resolveModelPrice('unreleased-test-model-x', cfg), null);
    assert.equal(resolveModelPrice('未知模型', cfg), null);
    assert.equal(resolveModelPrice('__proto__', cfg), null);
    assert.equal(resolveModelPrice('constructor', cfg), null);
  });

  it('distinguishes empty, zero-price, complete, partial, and unpriced buckets', () => {
    const cfg = {
      customModels: {
        'free-model': { input: 0, cacheRead: 0, output: 0 },
      },
    };

    const empty = calcBucketCost({}, cfg);
    assert.equal(empty.status, 'empty');
    assert.equal(empty.usd, 0);

    const zero = calcBucketCost({ 'free-model': { input: 1000, cache: 500, output: 200 } }, cfg);
    assert.equal(zero.status, 'complete');
    assert.equal(zero.usd, 0);

    const unpriced = calcBucketCost({ 'unreleased-test-model-x': { input: 1000, cache: 0, output: 100 } }, cfg);
    assert.equal(unpriced.status, 'unpriced');
    assert.equal(unpriced.usd, null);
    assert.deepEqual(unpriced.unpricedModels, ['unreleased-test-model-x']);

    const partial = calcBucketCost(
      {
        'gemini-2.5-pro': { input: 1_000_000, cache: 1_000_000, output: 1_000_000 },
        'unreleased-test-model-x': { input: 500, cache: 0, output: 50 },
      },
      cfg,
    );
    assert.equal(partial.status, 'partial');
    assert.ok(Math.abs(partial.usd - 11.375) < 1e-9);
    assert.deepEqual(partial.unpricedModels, ['unreleased-test-model-x']);

    const merged = mergeCosts([empty, zero, unpriced]);
    assert.equal(merged.status, 'partial');
    assert.equal(merged.usd, 0);
    assert.deepEqual(merged.unpricedModels, ['unreleased-test-model-x']);
  });

  it('uses fallbackModel for unknown keys only when provided', () => {
    const resNoFallback = calcBucketCost({ '未知模型': { input: 1_000_000, cache: 0, output: 0 } }, {});
    assert.equal(resNoFallback.status, 'unpriced');

    const resFallback = calcBucketCost(
      { '未知模型': { input: 1_000_000, cache: 0, output: 0 } },
      {},
      { fallbackModel: 'gpt-4o' },
    );
    assert.equal(resFallback.status, 'complete');
    assert.ok(Math.abs(resFallback.usd - 2.5) < 1e-9);

    const single = calcModelCost('gpt-4o', { input: 1_000_000, cache: 1_000_000, output: 1_000_000 }, {});
    assert.equal(single.priced, true);
    assert.ok(Math.abs(single.usd - 13.75) < 1e-9);
  });

  it('applies DeepSeek Peak/Off-Peak schedule across UTC windows, weekends, Chinese holidays, and mixed buckets', () => {
    const monPeak1 = Date.parse('2026-11-30T01:00:00Z'); // Mon 09:00 CST -> Peak
    const monPeak1End = Date.parse('2026-11-30T03:59:59Z');
    const monLunch = Date.parse('2026-11-30T04:00:00Z'); // Mon 12:00 CST -> Off-Peak
    const monPeak2 = Date.parse('2026-11-30T06:00:00Z'); // Mon 14:00 CST -> Peak
    const monEvening = Date.parse('2026-11-30T10:00:00Z'); // Mon 18:00 CST -> Off-Peak
    const sunMorning = Date.parse('2026-11-29T02:00:00Z'); // Weekend -> Off-Peak
    const cnHoliday2026 = Date.parse('2026-10-01T02:00:00Z'); // Thu National Day -> Off-Peak
    const cnHoliday2027 = Date.parse('2027-06-09T02:00:00Z'); // Wed Dragon Boat 2027 -> Off-Peak

    assert.equal(isDeepSeekPeakTime(monPeak1), true);
    assert.equal(isDeepSeekPeakTime(monPeak1End), true);
    assert.equal(isDeepSeekPeakTime(monLunch), false);
    assert.equal(isDeepSeekPeakTime(monPeak2), true);
    assert.equal(isDeepSeekPeakTime(monEvening), false);
    assert.equal(isDeepSeekPeakTime(sunMorning), false);
    assert.equal(isDeepSeekPeakTime(cnHoliday2026), false);
    assert.equal(isDeepSeekPeakTime(cnHoliday2027), false);
    assert.equal(isDeepSeekPeakTime(null), null);

    assert.equal(isOffPeakForModel('DeepSeek-V4.1-Flash-1017', monLunch), true);
    assert.equal(isOffPeakForModel('DeepSeek-V4.1-Flash-1017', monPeak1), false);
    assert.equal(isOffPeakForModel('gpt-5.4', monLunch), false);

    const flashPeak = calcModelCost(
      'deepseek-flash',
      { input: 1_000_000, cache: 1_000_000, output: 1_000_000 },
      null,
      { tsMs: monPeak1 },
    );
    assert.ok(Math.abs(flashPeak.usd - 1.506) < 1e-9);

    const flashOffPeak = calcModelCost(
      'deepseek-flash',
      { input: 1_000_000, cache: 1_000_000, output: 1_000_000 },
      null,
      { tsMs: monLunch },
    );
    assert.ok(Math.abs(flashOffPeak.usd - 0.753) < 1e-9);

    // Mixed Peak + Off-Peak bucket for deepseek-v4-pro: 1M Peak ($1.32) + 1M Off-Peak ($0.66) = $1.98
    const mixedBucket = calcBucketCost({
      'deepseek-v4-pro': {
        input: 2_000_000,
        cache: 0,
        output: 0,
        offPeak: { input: 1_000_000, cache: 0, output: 0 },
      },
    });
    assert.equal(mixedBucket.status, 'complete');
    assert.ok(Math.abs(mixedBucket.usd - 1.98) < 1e-9);

    // Custom override stays flat regardless of off-peak timestamp
    const customFlat = calcModelCost(
      'deepseek-flash',
      { input: 1_000_000, cache: 0, output: 0 },
      { customModels: { 'deepseek-flash': { input: 0.4, cacheRead: 0.04, output: 1.0 } } },
      { tsMs: monLunch },
    );
    assert.ok(Math.abs(customFlat.usd - 0.4) < 1e-9);
  });
});

describe('PricingStore persistence & exchange rate refresh', () => {
  it('heals corrupted config by backing up corrupt file and persists updates atomically', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'pricing.v1.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(fp, '{broken json', 'utf-8');

    const store = new PricingStore(fp);
    assert.equal(store.getConfig().currency, 'USD');
    assert.equal(store.getSnapshot().builtinUpdated, BUILTIN_PRICES_UPDATED);
    assert.equal(store.getSnapshot().builtinVersion, BUILTIN_PRICES_VERSION);
    const files = readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith('pricing.v1.json.corrupt.')));

    store.update({
      currency: 'CNY',
      upsertModel: { model: 'unreleased-test-model-x', input: 1.5, cacheRead: 0.15, output: 8 },
      bindProvider: { providerId: 'mcp:demo', model: 'gpt-4o' },
    });

    const reloaded = new PricingStore(fp);
    assert.equal(reloaded.getConfig().currency, 'CNY');
    assert.equal(reloaded.getConfig().customModels['unreleased-test-model-x'].output, 8);
    assert.equal(reloaded.getConfig().providerDefaultModels['mcp:demo'], 'gpt-4o');

    assert.throws(() => reloaded.update({ upsertModel: { model: '__proto__', input: 1, cacheRead: 0, output: 1 } }));
    assert.throws(() => reloaded.update({ exchangeRate: -1 }));
  });

  it('refreshes daily exchange rate once per local day, falls back to secondary source, and respects manual override', async () => {
    const dir = makeTempDir();
    const fp = join(dir, 'pricing.v1.json');
    const store = new PricingStore(fp);
    const day1 = new Date(2026, 10, 29, 10, 0, 0).getTime();
    const day2 = new Date(2026, 10, 30, 9, 0, 0).getTime();

    let callCount = 0;
    const mockFetch = async (url) => {
      callCount += 1;
      if (url.includes('open.er-api.com')) {
        throw new Error('primary down');
      }
      return {
        ok: true,
        json: async () => ({ rates: { CNY: 7.245 } }),
      };
    };

    const r1 = await store.refreshExchangeRate({ force: false, nowMs: day1, fetchImpl: mockFetch });
    assert.equal(r1.refreshed, true);
    assert.equal(r1.source, 'frankfurter.app');
    assert.equal(store.getConfig().exchangeRate, 7.245);
    assert.equal(callCount, 2);

    // Same day auto-refresh is skipped
    const r2 = await store.refreshExchangeRate({ force: false, nowMs: day1, fetchImpl: mockFetch });
    assert.equal(r2.skipped, true);
    assert.equal(callCount, 2);

    // Concurrent manual override during in-flight auto refresh must not be overwritten
    let resolveSlow;
    const slowFetch = () =>
      new Promise((resolve) => {
        resolveSlow = resolve;
      });
    const p = store.refreshExchangeRate({ force: false, nowMs: day2, fetchImpl: slowFetch });
    // Yield once so pre-mark finishes and fetch is in-flight
    await new Promise((r) => setTimeout(r, 10));
    store.update({ exchangeRate: 7.5 });
    resolveSlow({ ok: true, json: async () => ({ rates: { CNY: 7.1 } }) });
    const r3 = await p;
    assert.equal(r3.skipped, true);
    assert.equal(store.getConfig().exchangeRate, 7.5);
    assert.equal(store.getConfig().rateMode, 'manual');
    assert.equal(existsSync(fp), true);
    assert.ok(readFileSync(fp, 'utf-8').includes('7.5'));
  });

  it('rejects missing/null/boolean prices, enforces binding limit, keeps auto refresh across non-rate updates, and prevents force refresh overwriting newer manual rate', async () => {
    const dir = makeTempDir();
    const fp = join(dir, 'pricing.v1.json');
    const store = new PricingStore(fp);

    // Reject null / empty string / whitespace / string / boolean disguised as numbers, while accepting explicit 0
    assert.throws(() => store.update({ upsertModel: { model: 'm1', input: 1, cacheRead: null, output: 1 } }));
    assert.throws(() => store.update({ upsertModel: { model: 'm2', input: 1, cacheRead: '', output: 1 } }));
    assert.throws(() => store.update({ upsertModel: { model: 'm2b', input: 1, cacheRead: '   ', output: 1 } }));
    assert.throws(() => store.update({ upsertModel: { model: 'm2c', input: 1, cacheRead: '1.5', output: 1 } }));
    assert.throws(() => store.update({ upsertModel: { model: 'm3', input: 1, cacheRead: false, output: 1 } }));
    assert.throws(() => store.update({ exchangeRate: true }));
    store.update({ upsertModel: { model: 'free-ok', input: 0, cacheRead: 0, output: 0 } });
    assert.equal(store.getConfig().customModels['free-ok'].input, 0);

    // Enforce 100 provider bindings limit at write time
    for (let i = 0; i < 100; i += 1) {
      store.update({ bindProvider: { providerId: `mcp:p${i}`, model: 'gpt-4o' } });
    }
    assert.throws(() => store.update({ bindProvider: { providerId: 'mcp:p100', model: 'gpt-4o' } }), /limit/i);
    // Updating an existing binding still succeeds
    store.update({ bindProvider: { providerId: 'mcp:p0', model: 'gpt-4o-mini' } });

    // Non-rate edits (currency / model price) during in-flight auto refresh must NOT abort auto refresh
    const day1 = new Date(2026, 10, 29, 10, 0, 0).getTime();
    let resolveAuto;
    const autoP = store.refreshExchangeRate({
      force: false,
      nowMs: day1,
      fetchImpl: () => new Promise((r) => { resolveAuto = r; }),
    });
    await new Promise((r) => setTimeout(r, 10));
    store.update({ currency: 'CNY' });
    resolveAuto({ ok: true, json: async () => ({ rates: { CNY: 7.28 } }) });
    const autoRes = await autoP;
    assert.equal(autoRes.refreshed, true);
    assert.equal(store.getConfig().exchangeRate, 7.28);
    assert.equal(store.getConfig().currency, 'CNY');

    // Force refresh must NOT overwrite a manual rate saved while the force fetch was in-flight
    let resolveForce;
    const forceP = store.refreshExchangeRate({
      force: true,
      nowMs: day1,
      fetchImpl: () => new Promise((r) => { resolveForce = r; }),
    });
    await new Promise((r) => setTimeout(r, 10));
    store.update({ exchangeRate: 7.65 });
    resolveForce({ ok: true, json: async () => ({ rates: { CNY: 7.11 } }) });
    const forceRes = await forceP;
    assert.equal(forceRes.skipped, true);
    assert.equal(store.getConfig().exchangeRate, 7.65);
    assert.equal(store.getConfig().rateMode, 'manual');

    // Hanging primary source leaves budget for secondary source; boolean CNY:true on primary is also rejected
    const day2 = new Date(2026, 10, 30, 10, 0, 0).getTime();
    const store2 = new PricingStore(join(dir, 'pricing2.v1.json'));
    const budgetFetch = (url, opts) => {
      if (url.includes('open.er-api.com')) {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ rates: { CNY: 7.31 } }) });
    };
    const rFallback = await store2.refreshExchangeRate({ force: true, nowMs: day2, fetchImpl: budgetFetch });
    assert.equal(rFallback.refreshed, true);
    assert.equal(rFallback.source, 'frankfurter.app');
    assert.equal(store2.getConfig().exchangeRate, 7.31);

    const store3 = new PricingStore(join(dir, 'pricing3.v1.json'));
    const boolRateFetch = (url) => {
      if (url.includes('open.er-api.com')) {
        return Promise.resolve({ ok: true, json: async () => ({ rates: { CNY: true } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ rates: { CNY: 7.33 } }) });
    };
    const rBool = await store3.refreshExchangeRate({ force: true, nowMs: day2, fetchImpl: boolRateFetch });
    assert.equal(rBool.refreshed, true);
    assert.equal(rBool.source, 'frankfurter.app');
    assert.equal(store3.getConfig().exchangeRate, 7.33);
  });
});
