import express, { type NextFunction, type Request, type Response } from 'express';
import { Agent, setGlobalDispatcher } from 'undici';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Provider = {
  id: string;
  name: string;
  baseUrl: string;
  modelAlias: string;
  keys: string[];
  selectedModels: string[];
  chatModels: string[];
  imageModels: string[];
  availableModels: string[];
  modelsFetchedAt: string | null;
  enabled: boolean;
  createdAt: string;
};
type Activity = {
  id: string;
  requestId: string;
  at: string;
  provider: string;
  model: string;
  result: 'success' | 'failed';
  detail: string;
  durationMs: number;
};
type Store = { providers: Provider[]; activity: Activity[] };
type ModelRoute = { id: string; upstreamModel: string; provider: Provider };
type ReportAttempt = { provider: string; keyIndex: number; result: 'success' | 'failed'; detail: string; durationMs: number };
type RequestReport = {
  id: string; at: string; model: string; task: 'chat' | 'image_generation'; result: 'success' | 'failed'; durationMs: number;
  provider?: string; status?: number; inputTokens?: number; outputTokens?: number; imageCount?: number; error?: string; attempts: ReportAttempt[];
};

// Never impose a gateway-side deadline on provider connections or response bodies.
setGlobalDispatcher(new Agent({ connectTimeout: 0, headersTimeout: 0, bodyTimeout: 0 }));

// Keep the process alive and observable if an unexpected error escapes a request handler.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled asynchronous error; gateway remains running:', reason);
});
process.on('uncaughtException', (error, origin) => {
  console.error(`Uncaught ${origin} error; gateway remains running:`, error);
});

const app = express();
const here = path.dirname(fileURLToPath(import.meta.url));
const isCompiled = path.basename(path.dirname(here)) === 'build';
const projectRoot = path.resolve(here, isCompiled ? '../..' : '..');
const dataDir = path.join(projectRoot, 'data');
const storePath = path.join(dataDir, 'multi-router.json');
const reportsPath = path.join(dataDir, 'request-reports.jsonl');
const emptyStore = (): Store => ({ providers: [], activity: [] });
let store: Store = emptyStore();
let writeQueue = Promise.resolve();
const preferredKeys = new Map<string, string>();
const MAX_UPSTREAM_ATTEMPTS = 30;
function orderedKeyIndexes(provider: Provider) {
  if (!provider.keys.length) return [];
  const preferred = preferredKeys.get(provider.id);
  const preferredIndex = preferred ? provider.keys.indexOf(preferred) : -1;
  const start = preferredIndex >= 0 ? preferredIndex : 0;
  return Array.from({ length: provider.keys.length }, (_, offset) => (start + offset) % provider.keys.length);
}
function keyAttemptPlan(routes: ModelRoute[]) {
  return routes.flatMap((route) => orderedKeyIndexes(route.provider).map((keyIndex) => ({
    route, keyIndex, key: route.provider.keys[keyIndex],
  })));
}

async function saveStore() {
  const write = writeQueue.catch(() => undefined).then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(storePath, JSON.stringify(store, null, 2), { mode: 0o600 });
    await chmod(storePath, 0o600).catch(() => undefined);
  });
  writeQueue = write.catch(() => undefined);
  return write;
}
let reportWriteQueue = Promise.resolve();
async function saveReport(report: RequestReport) {
  const write = reportWriteQueue.then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await appendFile(reportsPath, `${JSON.stringify(report)}\n`, { encoding: 'utf8', mode: 0o600 });
    await chmod(reportsPath, 0o600).catch(() => undefined);
  });
  reportWriteQueue = write.catch(() => undefined);
  return write;
}
function usageCounts(payload: any) {
  const usage = payload?.usage;
  if (!usage || typeof usage !== 'object') return {};
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  return {
    ...(Number.isFinite(input) && input >= 0 ? { inputTokens: input as number } : {}),
    ...(Number.isFinite(output) && output >= 0 ? { outputTokens: output as number } : {}),
  };
}

function modelAliasBase(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'provider';
}
function uniqueModelAlias(name: string, used: Set<string>) {
  const base = modelAliasBase(name);
  let alias = base;
  let suffix = 2;
  while (used.has(alias)) alias = `${base}-${suffix++}`;
  used.add(alias);
  return alias;
}

async function loadStore() {
  try {
    const loaded = JSON.parse(await readFile(storePath, 'utf8')) as Partial<Store>;
    const usedAliases = new Set<string>();
    store = {
      providers: Array.isArray(loaded.providers) ? loaded.providers.map((item: any) => ({
        ...item,
        modelAlias: typeof item.modelAlias === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.modelAlias) && !usedAliases.has(item.modelAlias)
          ? (usedAliases.add(item.modelAlias), item.modelAlias)
          : uniqueModelAlias(typeof item.name === 'string' ? item.name : 'provider', usedAliases),
        keys: Array.isArray(item.keys) ? item.keys : [],
        // Migrate configurations made before provider model selection existed.
        selectedModels: Array.isArray(item.selectedModels) ? item.selectedModels : (item.publicModel ? [item.publicModel] : []),
        chatModels: Array.isArray(item.chatModels) ? item.chatModels : (Array.isArray(item.selectedModels) ? item.selectedModels : (item.publicModel ? [item.publicModel] : [])),
        imageModels: Array.isArray(item.imageModels) ? item.imageModels : [],
        availableModels: Array.isArray(item.availableModels) ? item.availableModels : [],
        modelsFetchedAt: typeof item.modelsFetchedAt === 'string' ? item.modelsFetchedAt : null,
      })) : [],
      activity: Array.isArray(loaded.activity) ? loaded.activity.slice(0, 60).map((item: any) => ({ ...item, requestId: typeof item.requestId === 'string' ? item.requestId : item.id })) : [],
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
    modelAlias: provider.modelAlias,
    enabled: provider.enabled,
    keyCount: provider.keys.length,
    preferredKeyIndex: provider.keys.length && preferredKeys.has(provider.id) ? Math.max(0, provider.keys.indexOf(preferredKeys.get(provider.id)!)) : null,
    keyHints: provider.keys.map((key, index) => `Key ${index + 1} ····${key.slice(-4)}`),
    selectedModels: provider.selectedModels,
    chatModels: provider.chatModels,
    imageModels: provider.imageModels,
    availableModelCount: provider.availableModels.length,
    modelsFetchedAt: provider.modelsFetchedAt,
    createdAt: provider.createdAt,
  };
}

function record(activity: Activity) {
  store.activity.unshift(activity);
  store.activity = store.activity.slice(0, 60);
  void saveStore().catch(() => console.error('Could not persist local activity history.'));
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

function modelLeaf(modelId: string) {
  return modelId.split('/').at(-1) || modelId;
}

function getModelRoutes(): ModelRoute[] {
  const eligible = store.providers.filter((provider) => provider.enabled && provider.keys.length > 0);
  const rawGroups = new Map<string, Provider[]>();
  const leafGroups = new Map<string, Array<{ model: string; provider: Provider }>>();
  for (const provider of eligible) for (const model of provider.selectedModels) {
    const rawProviders = rawGroups.get(model) ?? [];
    if (!rawProviders.some((item) => item.id === provider.id)) rawProviders.push(provider);
    rawGroups.set(model, rawProviders);
    const leaf = modelLeaf(model);
    const entries = leafGroups.get(leaf) ?? [];
    entries.push({ model, provider });
    leafGroups.set(leaf, entries);
  }

  const routes: ModelRoute[] = [];
  const routeKeys = new Set<string>();
  const append = (id: string, upstreamModel: string, provider: Provider) => {
    const key = `${id}\u0000${provider.id}\u0000${upstreamModel}`;
    if (routeKeys.has(key)) return;
    routeKeys.add(key);
    routes.push({ id, upstreamModel, provider });
  };
  for (const [model, providers] of rawGroups) for (const provider of providers) append(model, model, provider);

  const canonicalGroups = [...leafGroups].filter(([, entries]) => {
    const perProvider = new Map<string, number>();
    for (const entry of entries) perProvider.set(entry.provider.id, (perProvider.get(entry.provider.id) ?? 0) + 1);
    return perProvider.size > 1 && [...perProvider.values()].every((count) => count === 1);
  });
  const usedIds = new Set(rawGroups.keys());
  for (const [leaf] of canonicalGroups) usedIds.add(leaf);
  for (const [leaf, entries] of canonicalGroups) {
    for (const entry of entries) append(leaf, entry.model, entry.provider);
    for (const entry of entries) {
      let id = `${entry.provider.modelAlias}::${leaf}`;
      while (usedIds.has(id)) id = `multi-router/${id}`;
      usedIds.add(id);
      append(id, entry.model, entry.provider);
    }
  }

  const priority = new Map(eligible.map((provider, index) => [provider.id, index]));
  return routes.sort((a, b) => (priority.get(a.provider.id) ?? 0) - (priority.get(b.provider.id) ?? 0));
}

function networkFailure(error: unknown) {
  const failure = error as Error & { cause?: { code?: string; message?: string } };
  if (failure?.name === 'TimeoutError' || failure?.name === 'AbortError') return 'The provider request timed out. Check provider health and try again.';
  const code = failure?.cause?.code;
  const messages: Record<string, string> = {
    ENOTFOUND: 'DNS lookup failed for the provider host.',
    EAI_AGAIN: 'DNS lookup timed out; retry when the network is stable.',
    ECONNRESET: 'The provider or network reset the connection.',
    EPIPE: 'The connection closed while sending the request.',
    ECONNREFUSED: 'The provider refused the network connection.',
    ETIMEDOUT: 'The connection to the provider timed out.',
    UND_ERR_CONNECT_TIMEOUT: 'The connection to the provider timed out.',
    CERT_HAS_EXPIRED: 'The provider TLS certificate has expired.',
    ERR_TLS_CERT_ALTNAME_INVALID: 'The provider TLS certificate does not match its host.',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The provider TLS certificate could not be verified.',
  };
  if (code && messages[code]) return `${messages[code]} (${code})`;
  if (code) return `Could not reach the provider (${code}).`;
  return 'Could not reach the provider. Check the base URL, DNS, network connection, and TLS settings, then retry.';
}

app.disable('x-powered-by');
app.use(express.json({ limit: Infinity }));
function asyncRoute(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch(next);
  };
}

app.get('/api/status', (_req, res) => {
  const active = store.providers.filter((provider) => provider.enabled && provider.keys.length > 0 && provider.selectedModels.length > 0);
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

app.post('/api/providers', asyncRoute(async (req, res) => {
  const { name, baseUrl } = req.body ?? {};
  if (![name, baseUrl].every((value) => typeof value === 'string' && value.trim())) {
    return res.status(400).json({ error: 'Provider name and base URL are required.' });
  }
  let parsedUrl: URL;
  try { parsedUrl = new URL(baseUrl.trim()); }
  catch { return res.status(400).json({ error: 'Enter a valid provider base URL.' }); }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) return res.status(400).json({ error: 'Base URL must use HTTP or HTTPS.' });
  const usedAliases = new Set(store.providers.map((item) => item.modelAlias));
  const provider: Provider = {
    id: randomUUID(), name: name.trim(), baseUrl: cleanBaseUrl(baseUrl), modelAlias: uniqueModelAlias(name.trim(), usedAliases), keys: [],
    selectedModels: [], chatModels: [], imageModels: [], availableModels: [], modelsFetchedAt: null, enabled: true, createdAt: new Date().toISOString(),
  };
  store.providers.push(provider);
  await saveStore();
  res.status(201).json({ provider: publicProvider(provider) });
}));

app.put('/api/providers/reorder', asyncRoute(async (req, res) => {
  const ids = req.body?.providerIds;
  if (!Array.isArray(ids) || ids.length !== store.providers.length || new Set(ids).size !== store.providers.length || ids.some((id: unknown) => typeof id !== 'string' || !store.providers.some((provider) => provider.id === id))) {
    return res.status(400).json({ error: 'Provider order must include every configured provider exactly once.' });
  }
  const byId = new Map(store.providers.map((provider) => [provider.id, provider]));
  store.providers = (ids as string[]).map((id) => byId.get(id)!);
  await saveStore();
  res.json({ providers: store.providers.map(publicProvider) });
}));

app.put('/api/providers/:id', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const { name, baseUrl, enabled, selectedModels, chatModels, imageModels } = req.body ?? {};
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
  if (chatModels !== undefined && (!Array.isArray(chatModels) || chatModels.some((model: unknown) => typeof model !== 'string'))) {
    return res.status(400).json({ error: 'Chat models must be a list of model IDs.' });
  }
  if (imageModels !== undefined && (!Array.isArray(imageModels) || imageModels.some((model: unknown) => typeof model !== 'string'))) {
    return res.status(400).json({ error: 'Image generation models must be a list of model IDs.' });
  }
  const resultingSelection = new Set<string>(selectedModels !== undefined ? selectedModels : provider.selectedModels);
  if (chatModels !== undefined && chatModels.some((model: string) => !provider.availableModels.includes(model) || !resultingSelection.has(model))) {
    return res.status(400).json({ error: 'Only selected catalog models can be enabled for chat.' });
  }
  if (imageModels !== undefined && imageModels.some((model: string) => !provider.availableModels.includes(model) || !resultingSelection.has(model))) {
    return res.status(400).json({ error: 'Only selected catalog models can be marked for image generation.' });
  }
  if (name !== undefined) provider.name = name.trim();
  if (baseUrl !== undefined && cleanBaseUrl(baseUrl) !== provider.baseUrl) {
    provider.baseUrl = cleanBaseUrl(baseUrl);
    provider.availableModels = [];
    provider.modelsFetchedAt = null;
    provider.selectedModels = [];
    provider.chatModels = [];
    provider.imageModels = [];
  }
  if (typeof enabled === 'boolean') provider.enabled = enabled;
  if (selectedModels !== undefined) provider.selectedModels = [...new Set(selectedModels as string[])];
  if (chatModels !== undefined) provider.chatModels = [...new Set(chatModels as string[])];
  else if (selectedModels !== undefined) provider.chatModels = [...provider.selectedModels];
  if (imageModels !== undefined) provider.imageModels = [...new Set(imageModels as string[])];
  else if (selectedModels !== undefined) provider.imageModels = provider.imageModels.filter((model) => provider.selectedModels.includes(model));
  await saveStore();
  res.json({ provider: publicProvider(provider) });
}));

app.delete('/api/providers/:id', asyncRoute(async (req, res) => {
  const before = store.providers.length;
  store.providers = store.providers.filter((item) => item.id !== String(req.params.id));
  if (store.providers.length === before) return res.status(404).json({ error: 'Provider not found.' });
  preferredKeys.delete(String(req.params.id));
  await saveStore();
  res.status(204).end();
}));

app.post('/api/providers/:id/keys', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const keys = req.body?.keys;
  if (!Array.isArray(keys)) return res.status(400).json({ error: 'Provide API keys as a list.' });
  const normalized = keys.map((key: unknown) => String(key).trim()).filter(Boolean);
  if (!normalized.length) return res.status(400).json({ error: 'Paste at least one API key.' });
  provider.keys.push(...normalized);
  await saveStore();
  res.status(201).json({ provider: publicProvider(provider) });
}));

app.put('/api/providers/:id/keys/order', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const order = req.body?.order;
  if (!Array.isArray(order) || order.length !== provider.keys.length || new Set(order).size !== provider.keys.length || order.some((index: unknown) => !Number.isInteger(index) || (index as number) < 0 || (index as number) >= provider.keys.length)) {
    return res.status(400).json({ error: 'Key order must include every key slot exactly once.' });
  }
  provider.keys = (order as number[]).map((index) => provider.keys[index]);
  await saveStore();
  res.json({ provider: publicProvider(provider) });
}));

app.post('/api/providers/:id/keys/:index/test', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= provider.keys.length) return res.status(404).json({ error: 'API key not found.' });
  const started = Date.now();
  try {
    const response = await fetch(endpoint(provider.baseUrl, 'models'), {
      headers: { Authorization: `Bearer ${provider.keys[index]}` },
    });
    const durationMs = Date.now() - started;
    if (response.ok) return res.json({ ok: true, message: 'Key is accepted by the provider.', status: response.status, durationMs });
    return res.json({ ok: false, message: `Provider returned HTTP ${response.status}.`, status: response.status, durationMs });
  } catch (error) {
    return res.json({ ok: false, message: networkFailure(error), durationMs: Date.now() - started });
  }
}));

app.delete('/api/providers/:id/keys/:index', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= provider.keys.length) return res.status(404).json({ error: 'API key not found.' });
  provider.keys.splice(index, 1);
  await saveStore();
  res.json({ provider: publicProvider(provider) });
}));

app.get('/api/providers/:id/models', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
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
        headers: { Authorization: `Bearer ${key}` },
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
      lastError = networkFailure(error);
    }
  }
  res.status(502).json({ error: lastError });
}));

app.post('/api/providers/:id/test', asyncRoute(async (req, res) => {
  const provider = providerById(String(req.params.id));
  if (!provider) return res.status(404).json({ error: 'Provider not found.' });
  if (!provider.keys.length) return res.status(400).json({ error: 'Add an API key before testing this provider.' });
  const start = Date.now();
  let lastError = 'Could not connect to provider.';
  for (const key of provider.keys) {
    try {
      const response = await fetch(endpoint(provider.baseUrl, 'models'), {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (response.ok) return res.json({ ok: true, message: 'Connection looks good.', durationMs: Date.now() - start });
      lastError = `Provider returned HTTP ${response.status}.`;
      if (!isRetryable(response.status)) break;
    } catch (error) {
      lastError = networkFailure(error);
    }
  }
  res.status(502).json({ ok: false, error: lastError, durationMs: Date.now() - start });
}));

app.get('/api/activity', (_req, res) => res.json({ activity: store.activity }));

app.get('/api/reports', asyncRoute(async (req, res) => {
  const period = ['day', 'week', 'month', 'lifetime'].includes(String(req.query.period)) ? String(req.query.period) : 'day';
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  try {
    const raw = await readFile(reportsPath, 'utf8').catch(() => '');
    const all = raw.split('\n').filter(Boolean).flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as RequestReport;
        return [{ ...parsed, task: parsed.task === 'image_generation' ? 'image_generation' : 'chat' }];
      } catch { return []; }
    });
    const now = Date.now();
    const windows: Record<string, number> = { day: 24 * 60 * 60_000, week: 7 * 24 * 60 * 60_000, month: 30 * 24 * 60 * 60_000 };
    const since = period === 'lifetime' ? 0 : now - windows[period];
    const filtered = all.filter((item) => Number.isFinite(Date.parse(item.at)) && Date.parse(item.at) >= since);
    const newestFirst = [...filtered].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const records = newestFirst.slice(offset, offset + limit);
    const bucketMap = new Map<string, { key: string; label: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>();
    const addBucket = (key: string, label: string) => {
      if (!bucketMap.has(key)) bucketMap.set(key, { key, label, requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0 });
    };
    if (period === 'day') {
      const start = Math.floor(now / 3_600_000) * 3_600_000 - 23 * 3_600_000;
      for (let index = 0; index < 24; index += 1) {
        const date = new Date(start + index * 3_600_000);
        addBucket(String(date.getTime()), date.toLocaleTimeString([], { hour: 'numeric' }));
      }
    } else if (period === 'week' || period === 'month') {
      const days = period === 'week' ? 7 : 30;
      const start = new Date(now); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - days + 1);
      for (let index = 0; index < days; index += 1) {
        const date = new Date(start); date.setUTCDate(start.getUTCDate() + index);
        const key = date.toISOString().slice(0, 10);
        addBucket(key, date.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' }));
      }
    } else {
      const earliest = filtered.reduce((min, item) => Math.min(min, Date.parse(item.at)), now);
      const cursor = new Date(earliest); cursor.setUTCDate(1); cursor.setUTCHours(0, 0, 0, 0);
      const end = new Date(now); end.setUTCDate(1); end.setUTCHours(0, 0, 0, 0);
      while (cursor <= end) {
        const key = cursor.toISOString().slice(0, 7);
        addBucket(key, cursor.toLocaleDateString([], { month: 'short', year: '2-digit', timeZone: 'UTC' }));
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
    }
    let successes = 0; let failures = 0; let inputTokens = 0; let outputTokens = 0; let usageRecords = 0; let totalDuration = 0;
    const providers = new Map<string, { provider: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>();
    const models = new Map<string, { model: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>();
    for (const item of filtered) {
      if (item.result === 'success') successes += 1; else failures += 1;
      totalDuration += Number.isFinite(item.durationMs) ? item.durationMs : 0;
      const input = Number.isFinite(item.inputTokens) ? item.inputTokens! : 0;
      const output = Number.isFinite(item.outputTokens) ? item.outputTokens! : 0;
      if (item.task !== 'image_generation' && (item.inputTokens !== undefined || item.outputTokens !== undefined)) usageRecords += 1;
      inputTokens += input; outputTokens += output;
      const date = new Date(item.at);
      const key = period === 'day' ? String(Math.floor(date.getTime() / 3_600_000) * 3_600_000)
        : period === 'lifetime' ? date.toISOString().slice(0, 7) : date.toISOString().slice(0, 10);
      const bucket = bucketMap.get(key);
      if (bucket) {
        bucket.requests += 1;
        if (item.result === 'success') bucket.successes += 1; else bucket.failures += 1;
        bucket.inputTokens += input; bucket.outputTokens += output;
      }
      const providerName = item.provider || 'No provider';
      const providerRow = providers.get(providerName) ?? { provider: providerName, requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
      providerRow.requests += 1; providerRow.successes += item.result === 'success' ? 1 : 0; providerRow.failures += item.result === 'failed' ? 1 : 0; providerRow.inputTokens += input; providerRow.outputTokens += output; providers.set(providerName, providerRow);
      const modelName = item.model || '(no model)';
      const modelRow = models.get(modelName) ?? { model: modelName, requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
      modelRow.requests += 1; modelRow.successes += item.result === 'success' ? 1 : 0; modelRow.failures += item.result === 'failed' ? 1 : 0; modelRow.inputTokens += input; modelRow.outputTokens += output; models.set(modelName, modelRow);
    }
    res.json({
      period, summary: { requests: filtered.length, imageRequests: filtered.filter((item) => item.task === 'image_generation').length, successes, failures, inputTokens, outputTokens, usageRecords, unknownUsageRecords: filtered.filter((item) => item.task !== 'image_generation').length - usageRecords, averageDurationMs: filtered.length ? Math.round(totalDuration / filtered.length) : 0 },
      series: [...bucketMap.values()], providers: [...providers.values()].sort((a, b) => b.requests - a.requests).slice(0, 8),
      models: [...models.values()].sort((a, b) => b.requests - a.requests).slice(0, 8),
      records, offset, limit, hasMore: offset + records.length < newestFirst.length, total: newestFirst.length,
    });
  } catch {
    res.status(500).json({ error: 'Could not read local request reports.' });
  }
}));

app.get('/v1/models', (_req, res) => {
  const groups = new Map<string, ModelRoute[]>();
  for (const route of getModelRoutes()) groups.set(route.id, [...(groups.get(route.id) ?? []), route]);
  const data = [...groups].map(([id, routes]) => {
    const pooled = routes.length > 1;
    const route = routes[0];
    const capabilities = [...new Set(routes.flatMap((item) => [
      ...(item.provider.chatModels.includes(item.upstreamModel) ? ['chat'] : []),
      ...(item.provider.imageModels.includes(item.upstreamModel) ? ['image_generation'] : []),
    ]))];
    return {
      id, object: 'model', created: 0,
      owned_by: pooled ? 'multi-router' : route.provider.modelAlias,
      capabilities,
      ...(pooled ? {} : { provider: route.provider.name, upstream_id: route.upstreamModel }),
    };
  });
  res.json({ object: 'list', data });
});

app.post('/v1/chat/completions', asyncRoute(async (req: Request, res: Response) => {
  const requestStarted = Date.now();
  const requestId = randomUUID();
  const requestedModel = req.body?.model;
  const reportAttempts: ReportAttempt[] = [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let finalProvider: string | undefined;
  const persistOutcome = async (result: 'success' | 'failed', status: number, provider?: string, error?: string) => {
    const report: RequestReport = {
      id: requestId, at: new Date().toISOString(), model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)', task: 'chat',
      result, status, durationMs: Date.now() - requestStarted,
      ...(provider ? { provider } : {}), ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}), ...(error ? { error: error.slice(0, 240) } : {}),
      attempts: [...reportAttempts],
    };
    try { await saveReport(report); } catch { console.error('Could not append a local request report.'); }
  };
  const recordAttempt = (provider: Provider, keyIndex: number, result: 'success' | 'failed', detail: string, durationMs: number) => {
    reportAttempts.push({ provider: provider.name, keyIndex: keyIndex + 1, result, detail, durationMs });
    finalProvider = provider.name;
    if (result === 'success') preferredKeys.set(provider.id, provider.keys[keyIndex]);
    record({ id: randomUUID(), requestId, at: new Date().toISOString(), provider: provider.name, model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)', result, detail: `Key ${keyIndex + 1} · ${detail}`, durationMs });
  };
  if (typeof requestedModel !== 'string' || !requestedModel.trim()) {
    await persistOutcome('failed', 400, undefined, 'A model is required.');
    return res.status(400).json({ error: { message: 'A model is required.', type: 'invalid_request_error' } });
  }
  const candidates = getModelRoutes().filter((route) => route.id === requestedModel && route.provider.chatModels.includes(route.upstreamModel));
  if (!candidates.length) {
    const message = `No active route is configured for model "${requestedModel}".`;
    await persistOutcome('failed', 404, undefined, message);
    return res.status(404).json({ error: { message, type: 'model_not_found' } });
  }
  let finalMessage = 'All upstream attempts failed.';
  const attemptPlan = keyAttemptPlan(candidates);
  for (let attemptNumber = 0; attemptNumber < MAX_UPSTREAM_ATTEMPTS; attemptNumber += 1) {
    const { route, keyIndex: index, key } = attemptPlan[attemptNumber % attemptPlan.length];
    const provider = route.provider;
    const attemptStarted = Date.now();
    try {
      const upstream = await fetch(endpoint(provider.baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          ...(req.headers['user-agent'] ? { 'User-Agent': req.headers['user-agent'] } : {}),
        },
        body: JSON.stringify({ ...req.body, model: route.upstreamModel }),
      });
      if (!upstream.ok) {
        await upstream.text(); // Drain the failed response before trying another key/provider.
        finalMessage = `Upstream returned HTTP ${upstream.status}.`;
        recordAttempt(provider, index, 'failed', `HTTP ${upstream.status}`, Date.now() - attemptStarted);
        continue;
      }
      const contentType = upstream.headers.get('content-type') || 'application/json';
      res.status(upstream.status).set('content-type', contentType);
      if (!upstream.body) {
        recordAttempt(provider, index, 'success', 'Upstream completed', Date.now() - attemptStarted);
        finalProvider = provider.name;
        await persistOutcome('success', upstream.status, finalProvider);
        return res.end();
      }
      if (req.body?.stream) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        const collectUsage = (chunk: string, final = false) => {
          pending += chunk;
          const lines = pending.split('\n');
          pending = final ? '' : lines.pop() ?? '';
          if (final && lines.length === 0 && pending) lines.push(pending);
          for (const line of lines) {
            const value = line.trim().replace(/^data:\s*/, '');
            if (!value || value === '[DONE]') continue;
            try {
              const usage = usageCounts(JSON.parse(value));
              if (usage.inputTokens !== undefined) inputTokens = usage.inputTokens;
              if (usage.outputTokens !== undefined) outputTokens = usage.outputTokens;
            } catch { /* Ignore non-JSON SSE comments and partial events. */ }
          }
        };
        const cancelReader = () => {
          try { void reader.cancel().catch(() => undefined); } catch { /* Cancellation is best-effort after disconnect. */ }
        };
        res.once('close', cancelReader);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = Buffer.from(value);
            collectUsage(decoder.decode(bytes, { stream: true }));
            if (res.destroyed) { await reader.cancel(); break; }
            if (!res.write(bytes)) await new Promise<void>((resolve) => res.once('drain', resolve));
          }
          collectUsage(decoder.decode(), true);
        } finally {
          res.off('close', cancelReader);
        }
        if (res.destroyed) {
          recordAttempt(provider, index, 'failed', 'Client disconnected before completion', Date.now() - attemptStarted);
          await persistOutcome('failed', 499, provider.name, 'Client disconnected before completion.');
          return;
        }
        recordAttempt(provider, index, 'success', 'Upstream completed', Date.now() - attemptStarted);
        finalProvider = provider.name;
        await persistOutcome('success', upstream.status, finalProvider);
        return res.end();
      }
      const body = await upstream.text();
      let parsed: unknown;
      try { parsed = JSON.parse(body); }
      catch { parsed = undefined; }
      if (parsed !== undefined) {
        const usage = usageCounts(parsed);
        inputTokens = usage.inputTokens; outputTokens = usage.outputTokens;
      }
      recordAttempt(provider, index, 'success', 'Upstream completed', Date.now() - attemptStarted);
      finalProvider = provider.name;
      await persistOutcome('success', upstream.status, finalProvider);
      if (parsed !== undefined) return res.json(parsed);
      return res.status(upstream.status).type(contentType).send(body);
    } catch (error) {
      finalMessage = networkFailure(error);
      recordAttempt(provider, index, 'failed', finalMessage, Date.now() - attemptStarted);
      if (res.destroyed) {
        await persistOutcome('failed', 499, provider.name, 'Client disconnected before completion.');
        return;
      }
      if (res.headersSent) {
        // A live stream has already reached the caller; switching providers would duplicate partial output.
        await persistOutcome('failed', 502, provider.name, finalMessage);
        res.destroy();
        return;
      }
    }
  }
  finalMessage = `No API key returned a successful response after ${reportAttempts.length} upstream attempts. Last failure: ${finalMessage}`;
  await persistOutcome('failed', 502, finalProvider, finalMessage);
  return res.status(502).json({ error: { message: finalMessage, type: 'upstream_error', code: 'all_upstreams_failed' } });
}));


app.post('/v1/images/generations', asyncRoute(async (req: Request, res: Response) => {
  const requestStarted = Date.now();
  const requestId = randomUUID();
  const requestedModel = req.body?.model;
  const reportAttempts: ReportAttempt[] = [];
  let finalProvider: string | undefined;
  let imageCount: number | undefined;
  const persistOutcome = async (result: 'success' | 'failed', status: number, provider?: string, error?: string) => {
    const report: RequestReport = {
      id: requestId, at: new Date().toISOString(), model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)',
      task: 'image_generation', result, status, durationMs: Date.now() - requestStarted,
      ...(provider ? { provider } : {}), ...(imageCount !== undefined ? { imageCount } : {}),
      ...(error ? { error: error.slice(0, 240) } : {}), attempts: [...reportAttempts],
    };
    try { await saveReport(report); } catch { console.error('Could not append a local request report.'); }
  };
  const recordAttempt = (provider: Provider, keyIndex: number, result: 'success' | 'failed', detail: string, durationMs: number) => {
    reportAttempts.push({ provider: provider.name, keyIndex: keyIndex + 1, result, detail, durationMs });
    finalProvider = provider.name;
    if (result === 'success') preferredKeys.set(provider.id, provider.keys[keyIndex]);
    record({ id: randomUUID(), requestId, at: new Date().toISOString(), provider: provider.name, model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)', result, detail: `Key ${keyIndex + 1} · ${detail}`, durationMs });
  };
  if (typeof requestedModel !== 'string' || !requestedModel.trim() || typeof req.body?.prompt !== 'string' || !req.body.prompt.trim()) {
    await persistOutcome('failed', 400, undefined, 'A model and prompt are required.');
    return res.status(400).json({ error: { message: 'A model and prompt are required.', type: 'invalid_request_error' } });
  }
  const candidates = getModelRoutes().filter((route) => route.id === requestedModel && route.provider.imageModels.includes(route.upstreamModel));
  if (!candidates.length) {
    const message = `No image-generation route is enabled for model "${requestedModel}". Mark a selected provider model for image generation first.`;
    await persistOutcome('failed', 404, undefined, message);
    return res.status(404).json({ error: { message, type: 'model_not_found' } });
  }
  let finalMessage = 'All upstream attempts failed.';
  const attemptPlan = keyAttemptPlan(candidates);
  for (let attemptNumber = 0; attemptNumber < MAX_UPSTREAM_ATTEMPTS; attemptNumber += 1) {
    const { route, keyIndex: index, key } = attemptPlan[attemptNumber % attemptPlan.length];
    const provider = route.provider;
    const attemptStarted = Date.now();
    try {
      const upstream = await fetch(endpoint(provider.baseUrl, 'images/generations'), {
        method: 'POST', headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          ...(req.headers['user-agent'] ? { 'User-Agent': req.headers['user-agent'] } : {}),
        }, body: JSON.stringify({ ...req.body, model: route.upstreamModel }),
      });
      if (!upstream.ok) {
        await upstream.text(); // Drain the failed response before trying another key/provider.
        finalMessage = `Image provider returned HTTP ${upstream.status}.`;
        recordAttempt(provider, index, 'failed', `HTTP ${upstream.status}`, Date.now() - attemptStarted);
        continue;
      }
      const contentType = upstream.headers.get('content-type') || 'application/json';
      const body = await upstream.text();
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = undefined; }
      if (Array.isArray(parsed?.data)) imageCount = parsed.data.length;
      recordAttempt(provider, index, 'success', 'Image generation completed', Date.now() - attemptStarted);
      await persistOutcome('success', upstream.status, finalProvider);
      if (parsed !== undefined) return res.status(upstream.status).json(parsed);
      return res.status(upstream.status).type(contentType).send(body);
    } catch (error) {
      finalMessage = networkFailure(error);
      recordAttempt(provider, index, 'failed', finalMessage, Date.now() - attemptStarted);
      if (res.destroyed) {
        await persistOutcome('failed', 499, provider.name, 'Client disconnected before completion.');
        return;
      }
    }
  }
  finalMessage = `No API key returned a successful response after ${reportAttempts.length} upstream attempts. Last failure: ${finalMessage}`;
  await persistOutcome('failed', 502, finalProvider, finalMessage);
  return res.status(502).json({ error: { message: finalMessage, type: 'upstream_error', code: 'all_upstreams_failed' } });
}));

const webRoot = path.join(projectRoot, 'dist');
app.use(express.static(webRoot));
app.get('*', (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent || res.destroyed) return res.destroy();
  const candidateStatus = (error as { status?: unknown })?.status;
  const status = typeof candidateStatus === 'number' && candidateStatus >= 400 && candidateStatus < 600 ? candidateStatus : 500;
  const message = status < 500 && error instanceof Error ? error.message : 'Unexpected local gateway error.';
  res.status(status).json({ error: message });
});

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';
await loadStore();
const server = createServer(app);
// Disable Node's inbound request, header, socket-idle, and keep-alive deadlines.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 0;
server.on('error', (error) => console.error('HTTP server error; gateway process remains running:', error));
server.listen(port, host, () => console.log(`Multi-Router API listening on http://${host}:${port}`));
