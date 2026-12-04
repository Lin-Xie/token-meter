import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createContextManager, sanitizeUsage } from '../sidecars/token_panel/context-stream.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = (obj, flag = 0) => {
  const body = Buffer.from(JSON.stringify(obj));
  const result = Buffer.alloc(body.length + 5);
  result[0] = flag;
  result.writeUInt32BE(body.length, 1);
  body.copy(result, 5);
  return result;
};
function fakeTransport() {
  const requests = [];
  function request(url, options, callback) {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = (body) => { req.body = body; };
    req.respond = (status = 200, contentType = 'application/connect+json') => {
      const res = new EventEmitter();
      res.statusCode = status;
      res.headers = { 'content-type': contentType };
      res.destroy = () => {};
      res.resume = () => {};
      callback(res);
      return res;
    };
    requests.push({ req, url, options });
    return req;
  }
  return { request, requests };
}
const base = { panelId: 'panel_123456789012345', generation: 1, sequence: 1, conversationId: 'conversation-a', active: true };

test('过滤正文和无关字段并限制递归', () => {
  assert.deepEqual(sanitizeUsage({ estimatedTokensUsed: 12, maxContextTokens: 99, secret: 'text', tokenGroups: [{ name: 'system', numTokens: 4, content: 'private', children: [{ name: 'child', numTokens: 2 }] }] }), { estimatedTokensUsed: 12, maxContextTokens: 99, tokenGroups: [{ name: 'system', numTokens: 4, children: [{ name: 'child', numTokens: 2, children: [] }] }] });
});

test('分帧读取、隔离面板、拒绝过期请求并停止旧流', () => {
  const fake = fakeTransport();
  const manager = createContextManager({ address: '127.0.0.1:1234', csrf: 'secret', request: fake.request });
  try {
    assert.equal(manager.update(base).status, 'connecting');
    const first = fake.requests[0];
    assert.equal(first.options.headers['x-codeium-csrf-token'], 'secret');
    assert.deepEqual(JSON.parse(first.req.body.subarray(5)), { conversationId: 'conversation-a' });
    const res = first.req.respond();
    const bytes = frame({ update: { contextWindowUsage: { estimatedTokensUsed: 20, tokenGroups: [{ name: 'x', numTokens: 4, text: 'private' }] }, body: 'private' } });
    res.emit('data', bytes.subarray(0, 3));
    res.emit('data', bytes.subarray(3));
    const result = manager.update({ ...base, sequence: 2 });
    assert.equal(result.status, 'live');
    assert.deepEqual(result.usage.tokenGroups, [{ name: 'x', numTokens: 4, children: [] }]);
    const other = { ...base, panelId: 'panel_abcdefghijklmnop', conversationId: 'b' };
    assert.equal(manager.update(other).usage, null);
    assert.equal(manager.update({ ...base, generation: 2, sequence: 3, conversationId: 'c' }).usage, null);
    assert.equal(first.req.destroyed, true);
    res.emit('data', bytes);
    assert.equal(manager.update({ ...base, generation: 1, sequence: 4 }).statusCode, 409);
    assert.equal(manager.update({ ...base, generation: 2, sequence: 4, conversationId: 'c' }).usage, null);
  } finally { manager.close(); }
});

test('暂停与租约过期后相同代次无法重启', async () => {
  const fake = fakeTransport();
  const manager = createContextManager({ address: 'http://localhost:1234', csrf: 'x', request: fake.request, leaseMs: 15 });
  try {
    manager.update(base);
    assert.equal(fake.requests[0].url.hostname, '127.0.0.1');
    manager.update({ ...base, sequence: 2, active: false });
    assert.equal(manager.update({ ...base, sequence: 3 }).status, 'stopped');
    assert.equal(fake.requests.length, 1);
    manager.update({ ...base, generation: 2, sequence: 4 });
    await wait(30);
    assert.equal(manager.update({ ...base, generation: 2, sequence: 5 }).status, 'stopped');
    assert.equal(fake.requests.length, 2);
  } finally { manager.close(); }
});

test('拒绝非回环地址以及超大帧，失败后有限退避', async () => {
  const fake = fakeTransport();
  const bad = createContextManager({ address: 'https://example.com:443', csrf: 'x', request: fake.request });
  assert.equal(bad.update(base).status, 'stopped');
  assert.equal(fake.requests.length, 0);
  bad.close();
  const manager = createContextManager({ address: '127.0.0.1:1234', csrf: 'x', request: fake.request, retryBaseMs: 10 });
  try {
    manager.update(base);
    const res = fake.requests[0].req.respond();
    const header = Buffer.alloc(5);
    header.writeUInt32BE(17 * 1024 * 1024, 1);
    res.emit('data', header);
    assert.equal(fake.requests[0].req.destroyed, true);
    await wait(20);
    assert.equal(fake.requests.length, 1);
    const result = manager.update({ ...base, sequence: 2 });
    assert.equal(result.status, 'stopped');
    assert.equal(result.errorReason, 'frame-too-large');
    assert.equal(result.frameSize, 17 * 1024 * 1024);
    assert.equal(result.maxFrameSize, 16 * 1024 * 1024);
  } finally { manager.close(); }
});

test('接受超过旧上限的帧并只返回统计字段', () => {
  const fake = fakeTransport();
  const manager = createContextManager({ address: '127.0.0.1:1234', csrf: 'x', request: fake.request });
  try {
    manager.update(base);
    const res = fake.requests[0].req.respond();
    const bytes = frame({ update: { body: 'p'.repeat(3 * 1024 * 1024), contextWindowUsage: { estimatedTokensUsed: 10, tokenGroups: [{ name: 'x', numTokens: 10 }] } } });
    res.emit('data', bytes.subarray(0, 8192));
    res.emit('data', bytes.subarray(8192));
    const result = manager.update({ ...base, sequence: 2 });
    assert.equal(result.status, 'live');
    assert.equal(result.usage.estimatedTokensUsed, 10);
    assert.equal(JSON.stringify(result.usage).includes('pppp'), false);
  } finally { manager.close(); }
});

test('认证失败、响应类型错误和压缩帧立即停止', async () => {
  for (const kind of ['401', '403', 'content-type', 'compressed', 'invalid-json-type']) {
    const fake = fakeTransport();
    const manager = createContextManager({ address: '127.0.0.1:1234', csrf: 'x', request: fake.request, retryBaseMs: 1 });
    try {
      manager.update(base);
      const res = fake.requests[0].req.respond(kind === '401' ? 401 : kind === '403' ? 403 : 200, kind === 'content-type' ? 'text/html' : 'application/connect+json');
      if (kind === 'compressed') res.emit('data', frame({}, 1));
      if (kind === 'invalid-json-type') res.emit('data', frame('text'));
      await wait(5);
      assert.equal(fake.requests.length, 1, kind);
      const result = manager.update({ ...base, sequence: 2 });
      assert.equal(result.status, 'stopped', kind);
      assert.equal(result.errorReason, ({ '401': 'authentication', '403': 'authentication', 'content-type': 'content-type', compressed: 'frame-flags', 'invalid-json-type': 'invalid-json' })[kind], kind);
      assert.equal(JSON.stringify(result).includes('private'), false);
    } finally { manager.close(); }
  }
});

test('网络重试有限且立即清除旧快照', async () => {
  const fake = fakeTransport();
  const manager = createContextManager({ address: '127.0.0.1:1234', csrf: 'x', request: fake.request, retryBaseMs: 1 });
  try {
    manager.update(base);
    const res = fake.requests[0].req.respond();
    res.emit('data', frame({ update: { contextWindowUsage: { estimatedTokensUsed: 10 } } }));
    res.emit('end');
    const pending = manager.update({ ...base, sequence: 2 });
    assert.equal(pending.status, 'retrying');
    assert.equal(pending.usage, null);
    for (let i = 1; i <= 5; i++) {
      for (let n = 0; fake.requests.length <= i && n < 100; n++) await wait(5);
      assert.equal(fake.requests.length, i + 1);
      fake.requests[i].req.emit('error', new Error('network'));
    }
    await wait(40);
    assert.equal(fake.requests.length, 6);
    assert.equal(manager.update({ ...base, sequence: 3 }).status, 'stopped');
  } finally { manager.close(); }
});
