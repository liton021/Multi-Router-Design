import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

test('loopback gateway cycles all same-model keys up to 30 attempts and cancels disconnected work', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'multi-router-test-'));
  const modelId = 'vendor/shared-model';
  const attempts = [];
  let failRequests = true;
  let successfulKey = '';
  let hanging = false;
  let statusOverride = 0;
  let delayMs = 0;
  let upstreamClosed;
  let receivedBodyBytes = 0;
  const mockUpstream = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: modelId }] }));
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
      attempts.push({ path: req.url, key, body });
      receivedBodyBytes = Buffer.byteLength(body);
      if (hanging) {
        upstreamClosed = new Promise((resolve) => res.once('close', resolve));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"partial":');
        return;
      }
      if (statusOverride) { res.writeHead(statusOverride, { 'content-type': 'application/json' }).end('{"error":{"message":"permanent test failure"}}'); return; }
      const respond = () => {
      if (successfulKey && successfulKey === key) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(req.url === '/v1/images/generations' ? '{"data":[{"url":"https://example.invalid/image.png"}]}' : '{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
        return;
      }
      if (failRequests) {
        res.writeHead(req.url === '/v1/images/generations' ? 503 : 429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end('{"error":{"message":"test upstream failure"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
      };
      if (delayMs) setTimeout(respond, delayMs); else respond();
    });
  });
  mockUpstream.listen(0, '127.0.0.1');
  await once(mockUpstream, 'listening');
  const upstreamPort = mockUpstream.address().port;
  const gatewayPort = await freePort();
  const child = spawn(process.execPath, ['build/server/index.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(gatewayPort), MULTI_ROUTER_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const base = `http://127.0.0.1:${gatewayPort}`;
  const call = (url, method = 'GET', body) => fetch(`${base}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    let ready = false;
    for (let i = 0; i < 120; i += 1) {
      try { if ((await call('/api/status')).status === 200) { ready = true; break; } } catch { /* Wait for listen. */ }
      await delay(50);
    }
    assert(ready, `Gateway did not become ready. Logs: ${logs}`);
    assert.equal((await call('/api/status')).status, 200);
    assert.equal((await call('/v1/models')).status, 200);
    const status = await call('/api/status').then((response) => response.json());
    assert.equal(status.ready, false);

    const providers = [];
    for (let i = 1; i <= 3; i += 1) {
      const created = await call('/api/providers', 'POST', { name: `Provider ${i}`, baseUrl: `http://127.0.0.1:${upstreamPort}/v1` }).then((response) => response.json());
      const provider = created.provider;
      providers.push(provider);
      await call(`/api/providers/${provider.id}/keys`, 'POST', { keys: [`p${i}-k1`, `p${i}-k2`] });
      assert.equal((await call(`/api/providers/${provider.id}/models`)).status, 200);
      assert.equal((await call(`/api/providers/${provider.id}`, 'PUT', { selectedModels: [modelId], imageModels: [modelId] })).status, 200);
    }

    const statusAfterSetup = await call('/api/status').then((response) => response.json());
    assert.equal(statusAfterSetup.ready, true);

    statusOverride = 400;
    const beforePermanentFailure = attempts.length;
    const permanentFailure = await call('/v1/chat/completions', 'POST', { model: modelId, messages: [{ role: 'user', content: 'bad request' }] });
    assert.equal(permanentFailure.status, 502);
    assert.equal(attempts.length - beforePermanentFailure, 30, 'every failed upstream response must cycle routes up to the approved attempt cap');
    statusOverride = 0;

    const beforeChatExhaustion = attempts.length;
    const chatResponse = await call('/v1/chat/completions', 'POST', { model: modelId, messages: [{ role: 'user', content: 'test' }] });
    assert.equal(chatResponse.status, 502);
    assert.equal((await chatResponse.json()).error.code, 'all_upstreams_failed');
    assert.equal(attempts.length - beforeChatExhaustion, 30);
    const cycle = ['p1-k1', 'p1-k2', 'p2-k1', 'p2-k2', 'p3-k1', 'p3-k2'];
    for (let i = 0; i < 30; i += 1) assert.equal(attempts[beforeChatExhaustion + i].key, cycle[i % cycle.length]);

    successfulKey = 'p2-k1';
    const beforeSuccess = attempts.length;
    assert.equal((await call('/v1/chat/completions', 'POST', { model: modelId, messages: [{ role: 'user', content: 'success' }] })).status, 200);
    assert.equal(attempts.length - beforeSuccess, 3, 'success must immediately stop retries');
    successfulKey = '';

    failRequests = false;
    const beforeLargeBody = attempts.length;
    const largePrompt = 'x'.repeat(3 * 1024 * 1024);
    const largeResponse = await call('/v1/chat/completions', 'POST', { model: modelId, messages: [{ role: 'user', content: largePrompt }] });
    assert.equal(largeResponse.status, 200);
    assert.equal(attempts.length, beforeLargeBody + 1);
    assert(receivedBodyBytes > 3 * 1024 * 1024, 'JSON larger than 3 MB must pass through');

    delayMs = 3500;
    const slowResponse = await call('/v1/chat/completions', 'POST', { model: modelId, messages: [{ role: 'user', content: 'slow response' }] });
    assert.equal(slowResponse.status, 200, 'provider responses longer than three seconds must not time out');
    delayMs = 0;

    statusOverride = 503;
    const beforeImage = attempts.length;
    const imageResponse = await call('/v1/images/generations', 'POST', { model: modelId, prompt: 'test image' });
    assert.equal(imageResponse.status, 502);
    assert.equal((await imageResponse.json()).error.code, 'all_upstreams_failed');
    assert.equal(attempts.length - beforeImage, 30);
    assert(attempts.slice(beforeImage).every((attempt) => attempt.path === '/v1/images/generations'));
    statusOverride = 0;

    const longAlias = `-${'x'.repeat(300)}`;
    const aliasUpdate = await call(`/api/providers/${providers[0].id}`, 'PUT', { modelAliases: { [modelId]: longAlias } });
    assert.equal(aliasUpdate.status, 200, 'custom gateway IDs may start with a hyphen and exceed 128 characters');
    assert.equal((await aliasUpdate.json()).provider.modelAliases[modelId], longAlias);
    const modelCatalog = await call('/v1/models').then((response) => response.json());
    assert(modelCatalog.data.some((model) => model.id === longAlias));
    assert(modelCatalog.data.some((model) => model.id === modelId), 'unrenamed provider routes remain available');
    successfulKey = 'p1-k1';
    const beforeAliasRequest = attempts.length;
    assert.equal((await call('/v1/chat/completions', 'POST', { model: longAlias, messages: [{ role: 'user', content: 'alias test' }] })).status, 200);
    assert.equal(attempts.length, beforeAliasRequest + 1);
    assert.equal(attempts.at(-1).key, 'p1-k1');
    assert.equal(JSON.parse(attempts.at(-1).body).model, modelId, 'custom gateway IDs must still forward the original upstream ID');
    successfulKey = '';
    assert.equal((await call(`/api/providers/${providers[1].id}`, 'PUT', { modelAliases: { [modelId]: 'provider-two-model' } })).status, 200);
    assert.equal((await call(`/api/providers/${providers[0].id}`, 'PUT', { modelAliases: { [modelId]: 'provider-two-model' } })).status, 409, 'aliases cannot collide with another provider route');
    assert.equal((await call(`/api/providers/${providers[0].id}`, 'PUT', { modelAliases: {} })).status, 200, 'clearing the alias restores the default gateway ID');

    const reportsText = await readFile(path.join(dataDir, 'request-reports.jsonl'), 'utf8');
    const reports = reportsText.trim().split('\n').map(JSON.parse);
    assert(!reportsText.includes('test image') && !reportsText.includes('cancel me'), 'reports must never contain prompts');
    assert(reports.some((report) => report.result === 'failed' && report.attempts.length === 30));
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'multi-router.json.bak'), 'utf8')).providers.length, 3);
    const pagedReports = await call('/api/reports?period=lifetime&limit=1&offset=0').then((response) => response.json());
    assert.equal(pagedReports.records.length, 1);
    assert.equal(pagedReports.hasMore, true);

    const seedReport = `${JSON.stringify({ id: 'seed', at: new Date().toISOString(), model: 'seed-model', task: 'chat', result: 'success', durationMs: 1, attempts: [] })}\n`;
    await writeFile(path.join(dataDir, 'request-reports.jsonl'), seedReport.repeat(Math.ceil(17 * 1024 * 1024 / seedReport.length)));
    assert.equal((await call('/v1/chat/completions', 'POST', { model: modelId, messages: [] })).status, 400);
    assert((await stat(path.join(dataDir, 'request-reports.jsonl'))).size < 16 * 1024 * 1024, 'report retention must prune growth past its configured threshold');

    failRequests = false;
    hanging = true;
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'cancel me' }] }),
    }).catch((error) => error);
    for (let i = 0; i < 100 && !upstreamClosed; i += 1) await delay(20);
    assert(upstreamClosed, 'mock provider did not receive the request');
    controller.abort();
    await pending;
    await Promise.race([upstreamClosed, delay(1500)]);
    assert.equal((await call('/api/status')).status, 200, 'gateway must remain alive after client cancellation');
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    await new Promise((resolve) => mockUpstream.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a damaged primary config is preserved while startup recovers the atomic backup', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'multi-router-recovery-'));
  const gatewayPort = await freePort();
  const provider = {
    id: 'backup-provider', name: 'Recovered provider', baseUrl: 'https://example.invalid/v1', modelAlias: 'recovered-provider',
    keys: ['local-test-key'], selectedModels: ['example-model'], chatModels: ['example-model'], imageModels: [],
    availableModels: ['example-model'], modelsFetchedAt: null, enabled: true, createdAt: new Date().toISOString(),
  };
  await Promise.all([
    writeFile(path.join(dataDir, 'multi-router.json'), '{ damaged primary', { mode: 0o600 }),
    writeFile(path.join(dataDir, 'multi-router.json.bak'), JSON.stringify({ providers: [provider], activity: [] }), { mode: 0o600 }),
  ]);
  const child = spawn(process.execPath, ['build/server/index.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(gatewayPort), MULTI_ROUTER_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const base = `http://127.0.0.1:${gatewayPort}`;
  try {
    let ready = false;
    for (let i = 0; i < 120; i += 1) {
      try { if ((await fetch(`${base}/api/status`)).status === 200) { ready = true; break; } } catch { /* Wait for listen. */ }
      await delay(50);
    }
    assert(ready, `Gateway did not start after backup recovery. Logs: ${logs}`);
    const response = await fetch(`${base}/api/providers`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).providers[0].name, 'Recovered provider');
    assert(logs.includes('recovered the previous atomic backup'));
    assert((await readdir(dataDir)).some((name) => name.startsWith('multi-router.json.corrupt-')));
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the gateway always forces non-loopback binds back to loopback', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'multi-router-bind-'));
  const gatewayPort = await freePort();
  const env = { ...process.env, HOST: '0.0.0.0', PORT: String(gatewayPort), MULTI_ROUTER_DATA_DIR: dataDir };
  const child = spawn(process.execPath, ['build/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  try {
    let response;
    for (let i = 0; i < 120; i += 1) {
      try { response = await fetch(`http://127.0.0.1:${gatewayPort}/api/status`); break; } catch { await delay(50); }
    }
    assert.equal(response?.status, 200, `Loopback gateway did not start. Logs: ${logs}`);
    assert(logs.includes('Gateway is loopback-only; forcing the bind to 127.0.0.1.'));
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    await rm(dataDir, { recursive: true, force: true });
  }
});
