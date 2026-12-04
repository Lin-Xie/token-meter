import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { computeHistory, getIndexV2FilePath, HistoryIndex } from './history.mjs';
import { PricingStore } from './pricing.mjs';
import { computeUsage, findAppDataDirs, TranscriptStore } from './transcript.mjs';
import { createContextManager } from './context-stream.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

const store = new TranscriptStore();
const historyIndex = new HistoryIndex(getIndexV2FilePath());
const pricingStore = new PricingStore();
let cachedAppDataDirs = null;

pricingStore.maybeAutoRefresh();

function getAppDataDirs() {
  if (!cachedAppDataDirs || cachedAppDataDirs.length === 0) {
    cachedAppDataDirs = findAppDataDirs();
  }
  return cachedAppDataDirs;
}

function parsePostBody(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'string') {
    return JSON.parse(raw);
  }
  if (typeof raw === 'object' && typeof raw.payload === 'string') {
    return JSON.parse(raw.payload);
  }
  return raw;
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    contentType: JSON_CONTENT_TYPE,
  });
}

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/charts.js': ['charts.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const app = new SidecarApp();
const contextManager = createContextManager({
  address: process.env.ANTIGRAVITY_LS_ADDRESS,
  csrf: process.env.ANTIGRAVITY_CSRF_TOKEN,
});

app.api('/api/context', (data) => {
  if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN) return jsonError(503, 'Context unavailable');
  try {
    const result = contextManager.update(parsePostBody(data));
    if (result.error) return jsonError(result.statusCode, result.error);
    return result;
  } catch {
    return jsonError(400, 'Invalid request');
  }
}, 'POST');

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }), 'GET');
}

app.api(
  '/api/usage',
  (data) => {
    pricingStore.maybeAutoRefresh();
    const conv =
      data?.conversationId ||
      app.config?.conversationId ||
      process.env.ANTIGRAVITY_SIDECAR_CONVERSATION_ID ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      '';
    const pricingCfg = pricingStore.getConfig();
    const pricingMeta = pricingStore.getPublicMeta();
    const result = computeUsage(conv, store, getAppDataDirs(), process.env, Date.now(), pricingCfg);
    if (result.available && data?.etag && data.etag === result.etag) {
      return {
        conversationId: result.conversationId,
        available: true,
        unchanged: true,
        etag: result.etag,
        pricingMeta,
      };
    }
    return { ...result, pricingMeta };
  },
  'GET',
);

app.api(
  '/api/history',
  (data) => {
    pricingStore.maybeAutoRefresh();
    const range = data?.range === '1d' || data?.range === '30d' ? data.range : '7d';
    const pricingCfg = pricingStore.getConfig();
    const pricingMeta = pricingStore.getPublicMeta();
    const result = computeHistory(range, historyIndex, getAppDataDirs(), process.env, Date.now(), pricingCfg);
    if (result.available && data?.etag && data.etag === result.etag) {
      return { range, available: true, unchanged: true, etag: result.etag, pricingMeta };
    }
    return { ...result, pricingMeta };
  },
  'GET',
);

app.api(
  '/api/pricing',
  () => ({ ok: true, snapshot: pricingStore.getSnapshot() }),
  'GET',
);

app.api(
  '/api/pricing',
  (data) => {
    try {
      const patch = parsePostBody(data);
      const snapshot = pricingStore.update(patch);
      return { ok: true, snapshot };
    } catch (err) {
      const msg = err?.message || 'Invalid pricing configuration';
      const status = err instanceof SyntaxError || /Invalid|limit/i.test(msg) ? 400 : 500;
      return jsonError(status, msg);
    }
  },
  'POST',
);

app.api(
  '/api/pricing/refresh-rate',
  async () => {
    try {
      const res = await pricingStore.refreshExchangeRate({ force: true });
      return {
        ok: Boolean(res.refreshed),
        ...res,
        snapshot: pricingStore.getSnapshot(),
      };
    } catch (err) {
      return jsonError(500, err?.message || 'Failed to refresh exchange rate');
    }
  },
  'POST',
);

app.api(
  '/api/pricing/reset',
  () => {
    try {
      const snapshot = pricingStore.reset();
      return { ok: true, snapshot };
    } catch (err) {
      return jsonError(500, err?.message || 'Failed to reset pricing configuration');
    }
  },
  'POST',
);

await app.run();
