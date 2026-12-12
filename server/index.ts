import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Provider = {
  id: string;
  name: string;
  baseUrl: string;
  keys: string[];
  selectedModels: string[];
  availableModels: string[];
  modelsFetchedAt: string | null;
  enabled: boolean;
  createdAt: string;
};
type Activity = {
  id: string;
  at: string;
  provider: string;
  model: string;
  result: 'success' | 'failed';
  detail: string;
  durationMs: number;
};
type Store = { providers: Provider[]; activity: Activity[] };

const app = express();
const here = path.dirname(fileURLToPath(import.meta.url));
const isCompiled = path.basename(path.dirname(here)) === 'build';
const projectRoot = path.resolve(here, isCompiled ? '../..' : '..');
const dataDir = path.join(projectRoot, 'data');
const storePath = path.join(dataDir, 'multi-router.json');
const emptyStore = (): Store => ({ providers: [], activity: [] });
let store: Store = emptyStore();
let writeQueue = Promise.resolve();

async function saveStore() {
  writeQueue = writeQueue.then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(storePath, JSON.stringify(store, null, 2), { mode: 0o600 });
    await chmod(storePath, 0o600).catch(() => undefined);
  });
  return writeQueue;
}

async function loadStore() {
  try {
    const loaded = JSON.parse(await readFile(storePath, 'utf8')) as Partial<Store>;
    store = {
      providers: Array.isArray(loaded.providers) ? loaded.providers.map((item: any) => ({
        ...item,
        keys: Array.isArray(item.keys) ? item.keys : [],
        // Migrate configurations made before provider model selection existed.
        selectedModels: Array.isArray(item.selectedModels) ? item.selectedModels : (item.publicModel ? [item.publicModel] : []),
        availableModels: Array.isArray(item.availableModels) ? item.availableModels : [],
        modelsFetchedAt: typeof item.modelsFetchedAt === 'string' ? item.modelsFetchedAt : null,
      })) : [],
      activity: Array.isArray(loaded.activity) ? loaded.activity.slice(0, 60) : [],
    };
  } catch {
    store = emptyStore();
  }
}

function publicProvider(provider: Provider) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled,
    keyCount: provider.keys.length,
    keyHints: provider.keys.map((key, index) => `Key ${index + 1} ····${key.slice(-4)}`),
    selectedModels: provider.selectedModels,
    availableModelCount: provider.availableModels.length,
    modelsFetchedAt: provider.modelsFetchedAt,
    createdAt: provider.createdAt,
  };
}

function record(activity: Activity) {
  store.activity.unshift(activity);
  store.activity = store.activity.slice(0, 60);
  void saveStore();
}

function cleanBaseUrl(input: string) {
  return input.trim().replace(/\/+$/, '');
}

function endpoint(baseUrl: string, resource: string) {
  const base = cleanBaseUrl(baseUrl);
  return `${base}${base.endsWith('/v1') ? '' : '/v1'}/${resource}`;
}

function isRetryable(status: number) {
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 409 || status === 429 || status >= 500;
}

function providerById(id: string) {
  return store.providers.find((item) => item.id === id);
}

app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

app.get('/api/status', (_req, res) => {
  const active = store.providers.filter((provider) => provider.enabled);
  res.json({
    ok: true,
    service: 'Multi-Router',
    version: '0.2.0',
    providerCount: store.providers.length,
    activeCount: active.length,
    keyCount: store.providers.reduce((total, provider) => total + provider.keys.length, 0),
    modelCount: new Set(active.filter((provider) => provider.keys.length > 0).flatMap((provider) => provider.selectedModels)).size,
    uptime: Math.floor(process.uptime()),
  });
});

app.get('/api/providers', (_req, res) => {
  res.json({ providers: store.providers.map(publicProvider) });
});

app.post('/api/providers', async (req, res) => {
  const { name, baseUrl } = req.body ?? {};
  if (![name, baseUrl].every((value) => typeof value === 'string' && value.trim())) {
    return res.status(400).json({ error: 'Provider name and base URL are required.' });
  }
  let parsedUrl: URL;
  try { parsedUrl = new URL(baseUrl.trim()); }
  catch { return res.status(400).json({ error: 'Enter a valid provider base URL.' }); }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) return res.status(400).json({ error: 'Base URL must use HTTP or HTTPS.' });
  const provider: Provider = {
    id: randomUUID(), name: name.trim(), baseUrl: cleanBaseUrl(baseUrl), keys: [],
    selectedModels: [], availableModels: [], modelsFetchedAt: null, enabled: true, createdAt: new Date().toISOString(),
  };
  store.providers.push(provider);
  await saveStore();
  res.status(201).json({ provider: publicProvider(provider) });
});

app.put('/api/providers/:id', async (req, res) => {
  const provider = providerById(req.params.id);
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const { name, baseUrl, enabled, selectedModels } = req.body ?? {};
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Provider name cannot be empty.' });
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) return res.status(400).json({ error: 'Base URL cannot be empty.' });
    try {
      const parsedUrl = new URL(baseUrl.trim());
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('invalid protocol');
    } catch { return res.status(400).json({ error: 'Enter a valid HTTP or HTTPS base URL.' }); }
  }
  if (selectedModels !== undefined && (!Array.isArray(selectedModels) || selectedModels.some((model: unknown) => typeof model !== 'string'))) {
    return res.status(400).json({ error: 'Selected models must be a list of model IDs.' });
  }
  if (selectedModels !== undefined && selectedModels.some((model: string) => !provider.availableModels.includes(model))) {
    return res.status(400).json({ error: 'Select models from the provider’s discovered catalog.' });
  }
  if (name !== undefined) provider.name = name.trim();
  if (baseUrl !== undefined && cleanBaseUrl(baseUrl) !== provider.baseUrl) {
    provider.baseUrl = cleanBaseUrl(baseUrl);
    provider.availableModels = [];
    provider.modelsFetchedAt = null;
    provider.selectedModels = [];
  }
  if (typeof enabled === 'boolean') provider.enabled = enabled;
  if (selectedModels !== undefined) provider.selectedModels = [...new Set(selectedModels as string[])];
  await saveStore();
  res.json({ provider: publicProvider(provider) });
});

app.delete('/api/providers/:id', async (req, res) => {
  const before = store.providers.length;
  store.providers = store.providers.filter((item) => item.id !== req.params.id);
  if (store.providers.length === before) return res.status(404).json({ error: 'Provider not found.' });
  await saveStore();
  res.status(204).end();
});

app.post('/api/providers/:id/keys', async (req, res) => {
  const provider = providerById(req.params.id);
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const keys = req.body?.keys;
  if (!Array.isArray(keys)) return res.status(400).json({ error: 'Provide API keys as a list.' });
  const normalized = keys.map((key: unknown) => String(key).trim()).filter(Boolean);
  if (!normalized.length) return res.status(400).json({ error: 'Paste at least one API key.' });
  provider.keys.push(...normalized);
  await saveStore();
  res.status(201).json({ provider: publicProvider(provider) });
});

app.delete('/api/providers/:id/keys/:index', async (req, res) => {
  const provider = providerById(req.params.id);
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= provider.keys.length) return res.status(404).json({ error: 'API key not found.' });
  provider.keys.splice(index, 1);
  await saveStore();
  res.json({ provider: publicProvider(provider) });
});

app.get('/api/providers/:id/models', async (req, res) => {
  const provider = providerById(req.params.id);
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const forceRefresh = req.query.refresh === '1';
  if (!forceRefresh && provider.availableModels.length) {
    return res.json({ models: provider.availableModels, fetchedAt: provider.modelsFetchedAt, cached: true });
  }
  if (!provider.keys.length) return res.status(400).json({ error: 'Add an API key before loading this provider’s models.' });
  let lastError = 'Could not load models from this provider.';
  for (const key of provider.keys) {
    try {
      const upstream = await fetch(endpoint(provider.baseUrl, 'models'), {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000),
      });
      if (upstream.ok) {
        const payload = await upstream.json() as { data?: Array<{ id?: unknown }> };
        const models = Array.isArray(payload.data)
          ? [...new Set(payload.data.map((model) => model.id).filter((id): id is string => typeof id === 'string' && Boolean(id.trim())))].sort((a, b) => a.localeCompare(b))
          : [];
        if (!models.length) return res.status(502).json({ error: 'The provider returned no model IDs in its /models response.' });
        provider.availableModels = models;
        provider.modelsFetchedAt = new Date().toISOString();
        await saveStore();
        return res.json({ models, fetchedAt: provider.modelsFetchedAt, cached: false });
      }
      lastError = `Provider returned HTTP ${upstream.status} while listing models.`;
      if (!isRetryable(upstream.status)) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError;
    }
  }
  res.status(502).json({ error: lastError });
});

app.post('/api/providers/:id/test', async (req, res) => {
  const provider = providerById(req.params.id);
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  if (!provider.keys.length) return res.status(400).json({ error: 'Add an API key before testing this provider.' });
  const start = Date.now();
  let lastError = 'Could not connect to provider.';
  for (const key of provider.keys) {
    try {
      const response = await fetch(endpoint(provider.baseUrl, 'models'), {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(12000),
      });
      if (response.ok) return res.json({ ok: true, message: 'Connection looks good.', durationMs: Date.now() - start });
      lastError = `Provider returned HTTP ${response.status}.`;
      if (!isRetryable(response.status)) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : lastError;
    }
  }
  res.status(502).json({ ok: false, error: lastError, durationMs: Date.now() - start });
});

app.get('/api/activity', (_req, res) => res.json({ activity: store.activity }));

app.get('/v1/models', (_req, res) => {
  const models = [...new Set(store.providers.filter((item) => item.enabled && item.keys.length > 0).flatMap((item) => item.selectedModels))];
  res.json({ object: 'list', data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'multi-router' })) });
});

app.post('/v1/chat/completions', async (req: Request, res: Response) => {
  const requestedModel = req.body?.model;
  if (typeof requestedModel !== 'string' || !requestedModel.trim()) {
    return res.status(400).json({ error: { message: 'A model is required.', type: 'invalid_request_error' } });
  }
  const candidates = store.providers.filter((provider) => provider.enabled && provider.keys.length > 0 && provider.selectedModels.includes(requestedModel));
  if (!candidates.length) {
    return res.status(404).json({ error: { message: `No active route is configured for model "${requestedModel}".`, type: 'model_not_found' } });
  }
  const started = Date.now();
  let finalStatus = 502;
  let finalMessage = 'All configured routes failed.';
  for (const provider of candidates) {
    for (let index = 0; index < provider.keys.length; index += 1) {
      const key = provider.keys[index];
      try {
        const upstream = await fetch(endpoint(provider.baseUrl, 'chat/completions'), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            ...(req.headers['user-agent'] ? { 'User-Agent': req.headers['user-agent'] } : {}),
          },
          body: JSON.stringify(req.body),
          signal: AbortSignal.timeout(120000),
        });
        if (!upstream.ok) {
          finalStatus = upstream.status;
          const body = await upstream.text();
          finalMessage = `Upstream returned HTTP ${upstream.status}.`;
          record({ id: randomUUID(), at: new Date().toISOString(), provider: provider.name, model: requestedModel, result: 'failed', detail: `HTTP ${upstream.status} · key ${index + 1}`, durationMs: Date.now() - started });
          if (isRetryable(upstream.status)) continue;
          return res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        }
        record({ id: randomUUID(), at: new Date().toISOString(), provider: provider.name, model: requestedModel, result: 'success', detail: `Key ${index + 1}`, durationMs: Date.now() - started });
        const contentType = upstream.headers.get('content-type') || 'application/json';
        res.status(upstream.status).set('content-type', contentType);
        if (!upstream.body) return res.end();
        if (req.body?.stream) {
          const reader = upstream.body.getReader();
          res.on('close', () => void reader.cancel());
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) await new Promise<void>((resolve) => res.once('drain', resolve));
          }
          return res.end();
        }
        const body = await upstream.text();
        try {
          const parsed = JSON.parse(body);
          return res.json(parsed);
        } catch {
          return res.status(upstream.status).type(contentType).send(body);
        }
      } catch (error) {
        finalStatus = 502;
        finalMessage = error instanceof Error ? error.message : 'Provider request failed.';
        record({ id: randomUUID(), at: new Date().toISOString(), provider: provider.name, model: requestedModel, result: 'failed', detail: `Key ${index + 1} · ${finalMessage.slice(0, 70)}`, durationMs: Date.now() - started });
      }
    }
  }
  res.status(finalStatus >= 400 ? finalStatus : 502).json({ error: { message: finalMessage, type: 'upstream_error' } });
});

const webRoot = path.join(projectRoot, 'dist');
app.use(express.static(webRoot));
app.get('*', (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));

app.use((error: unknown, _req: Request, res: Response, _next: (error?: unknown) => void) => {
  const message = error instanceof Error ? error.message : 'Unexpected server error.';
  res.status(400).json({ error: message });
});

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';
await loadStore();
app.listen(port, host, () => console.log(`Multi-Router API listening on http://${host}:${port}`));
