import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { computeHistory, HistoryIndex } from './history.mjs';
import { computeUsage, findAppDataDirs, TranscriptStore } from './transcript.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const store = new TranscriptStore();
const historyIndex = new HistoryIndex();
let cachedAppDataDirs = null;

function getAppDataDirs() {
  if (!cachedAppDataDirs || cachedAppDataDirs.length === 0) {
    cachedAppDataDirs = findAppDataDirs();
  }
  return cachedAppDataDirs;
}

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/charts.js': ['charts.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }), 'GET');
}

app.api(
  '/api/usage',
  (data) => {
    const conv =
      data?.conversationId ||
      app.config?.conversationId ||
      process.env.ANTIGRAVITY_SIDECAR_CONVERSATION_ID ||
      process.env.ANTIGRAVITY_CONVERSATION_ID ||
      '';
    const result = computeUsage(conv, store, getAppDataDirs());
    if (result.available && data?.etag && data.etag === result.etag) {
      return { conversationId: result.conversationId, available: true, unchanged: true, etag: result.etag };
    }
    return result;
  },
  'GET',
);

app.api(
  '/api/history',
  (data) => {
    const range = data?.range === '1d' || data?.range === '30d' ? data.range : '7d';
    const result = computeHistory(range, historyIndex, getAppDataDirs());
    if (result.available && data?.etag && data.etag === result.etag) {
      return { range, available: true, unchanged: true, etag: result.etag };
    }
    return result;
  },
  'GET',
);

await app.run();
