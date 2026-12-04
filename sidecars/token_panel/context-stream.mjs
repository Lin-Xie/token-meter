import http from 'node:http';
import https from 'node:https';

const PATH = '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates';
const MAX_FRAME = 16 * 1024 * 1024;
const LEASE = 15_000;
const IDLE = 60_000;
const MAX_PANELS = 64;

function endpoint(address) {
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.port) throw new Error('Invalid language server address');
  // Avoid DNS resolution of localhost, including hostile hosts file entries.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  url.pathname = PATH;
  return url;
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function sanitizeUsage(value) {
  if (!value || typeof value !== 'object') return null;
  let count = 0;
  function groups(input, depth) {
    if (!Array.isArray(input) || depth > 10) return [];
    return input.slice(0, 512).flatMap((item) => {
      if (!item || typeof item !== 'object' || ++count > 2048) return [];
      const out = { children: groups(item.children, depth + 1) };
      if (typeof item.name === 'string') out.name = item.name.slice(0, 256);
      const n = number(item.numTokens);
      if (n !== undefined) out.numTokens = n;
      return [out];
    });
  }
  const out = { tokenGroups: groups(value.tokenGroups, 0) };
  for (const key of ['estimatedTokensUsed', 'maxContextTokens']) {
    const n = number(value[key]);
    if (n !== undefined) out[key] = n;
  }
  return out;
}

export function createContextManager({ address, csrf, request = null, leaseMs = LEASE, idleMs = IDLE, retryBaseMs = 1000, tombstoneMs = 300_000 } = {}) {
  const panels = new Map();
  let url;
  try { url = endpoint(address || ''); } catch { url = null; }
  const transport = request || (url?.protocol === 'https:' ? https.request : http.request);

  function stopStream(p) {
    clearTimeout(p.retryTimer);
    clearTimeout(p.idleTimer);
    p.retryTimer = p.idleTimer = null;
    const req = p.req;
    p.req = null;
    if (req) req.destroy();
  }
  function stop(p, reason = 'inactive') {
    p.errorReason = reason;
    p.active = false;
    p.status = 'stopped';
    p.usage = null;
    stopStream(p);
    clearTimeout(p.leaseTimer);
    clearTimeout(p.deleteTimer);
    p.deleteTimer = setTimeout(() => { if (panels.get(p.id) === p && !p.active) panels.delete(p.id); }, tombstoneMs);
    p.deleteTimer.unref?.();
  }
  function connect(p) {
    if (!p.active) return;
    p.status = p.attempt ? 'retrying' : 'connecting';
    p.usage = null;
    if (!url || !csrf) { stop(p, 'configuration'); return; }
    let buffer = Buffer.alloc(0);
    let settled = false;
    const fail = (permanent = false, reason = 'connection') => {
      if (settled) return;
      settled = true;
      if (p.req !== req) return;
      stopStream(p);
      p.usage = null;
      if (!p.active) return;
      if (permanent || p.attempt >= 5) { stop(p, permanent ? reason : 'retry-exhausted'); return; }
      p.status = 'retrying';
      const delay = Math.min(30_000, retryBaseMs * 2 ** Math.min(p.attempt++, 5));
      p.retryTimer = setTimeout(() => connect(p), delay);
      p.retryTimer.unref?.();
    };
    const idle = () => {
      clearTimeout(p.idleTimer);
      p.idleTimer = setTimeout(fail, idleMs);
      p.idleTimer.unref?.();
    };
    const req = transport(url, { method: 'POST', headers: { 'content-type': 'application/connect+json', 'connect-protocol-version': '1', 'x-codeium-csrf-token': csrf } }, (res) => {
      if (p.req !== req) { res.destroy(); return; }
      if (res.statusCode !== 200) { res.resume(); fail(res.statusCode === 401 || res.statusCode === 403 || (res.statusCode >= 400 && res.statusCode < 500), res.statusCode === 401 || res.statusCode === 403 ? 'authentication' : 'http-client'); return; }
      if (!/^application\/connect\+json(?:\s*;|\s*$)/i.test(res.headers?.['content-type'] || '')) { res.resume(); fail(true, 'content-type'); return; }
      idle();
      res.on('data', (chunk) => {
        if (p.req !== req) return;
        idle();
        // Consume complete frames before applying the buffer limit to permit long streams.
        let offset = 0;
        while (offset < chunk.length) {
          const needed = buffer.length < 5 ? 5 - buffer.length : 5 + buffer.readUInt32BE(1) - buffer.length;
          const take = Math.min(needed, chunk.length - offset);
          buffer = Buffer.concat([buffer, chunk.subarray(offset, offset + take)]);
          offset += take;
          if (buffer.length < 5) continue;
          const size = buffer.readUInt32BE(1);
          if (size > MAX_FRAME) { p.frameSize = size; fail(true, 'frame-too-large'); return; }
          if (buffer[0] !== 0 && buffer[0] !== 2) { fail(true, 'frame-flags'); return; }
          if (buffer.length < size + 5) continue;
          if (buffer[0] === 2) { fail(true, 'end-frame'); return; }
          try {
            const message = JSON.parse(buffer.subarray(5).toString('utf8'));
            if (!message || typeof message !== 'object' || Array.isArray(message)) { fail(true, 'invalid-json'); return; }
            const rawUsage = message?.update?.contextWindowUsage;
            if (rawUsage !== undefined && (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage))) { fail(true, 'invalid-json'); return; }
            const usage = sanitizeUsage(rawUsage);
            if (usage) { p.usage = usage; p.status = 'live'; p.attempt = 0; }
          } catch { fail(true, 'invalid-json'); return; }
          buffer = Buffer.alloc(0);
        }
      });
      res.on('end', fail);
      res.on('error', () => fail());
      res.on('aborted', () => fail());
    });
    p.req = req;
    req.on('error', () => fail());
    idle();
    const body = Buffer.from(JSON.stringify({ conversationId: p.conversationId }));
    const frame = Buffer.alloc(5 + body.length);
    frame.writeUInt32BE(body.length, 1);
    body.copy(frame, 5);
    req.end(frame);
  }
  function update(data) {
    const { panelId, generation, sequence, conversationId, active } = data || {};
    if (typeof panelId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(panelId) || !Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(sequence) || sequence < 0 || typeof active !== 'boolean' || (active && (typeof conversationId !== 'string' || !conversationId || conversationId.length > 256))) return { error: 'Invalid request', statusCode: 400 };
    let p = panels.get(panelId);
    if (p && (generation < p.generation || sequence <= p.sequence || (generation === p.generation && active && p.conversationId !== conversationId))) return { error: 'Stale request', statusCode: 409 };
    if (!p) {
      if (panels.size >= MAX_PANELS) return { error: 'Too many panels', statusCode: 429 };
      p = { id: panelId, generation, sequence, conversationId: active ? conversationId : '', active: false, status: 'stopped', usage: null, attempt: 0 };
      panels.set(panelId, p);
      if (active) { p.active = true; connect(p); } else stop(p);
    } else {
      const newer = generation > p.generation;
      p.generation = generation;
      p.sequence = sequence;
      if (newer) {
        stopStream(p);
        clearTimeout(p.deleteTimer);
        p.conversationId = active ? conversationId : '';
        p.usage = null;
        p.attempt = 0;
        p.errorReason = null;
        p.frameSize = null;
        p.active = active;
        if (active) connect(p); else stop(p);
      } else if (!active && p.active) stop(p);
    }
    if (p.active) {
      clearTimeout(p.leaseTimer);
      p.leaseTimer = setTimeout(() => stop(p, 'lease-expired'), leaseMs);
      p.leaseTimer.unref?.();
    }
    return { ok: true, panelId, generation, sequence, conversationId: p.conversationId, active: p.active, status: p.status, usage: p.usage, errorReason: p.errorReason || null, frameSize: p.errorReason === 'frame-too-large' ? p.frameSize : null, maxFrameSize: MAX_FRAME };
  }
  return { update, close() { for (const p of panels.values()) { stop(p); clearTimeout(p.deleteTimer); } panels.clear(); } };
}
