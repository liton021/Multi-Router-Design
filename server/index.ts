import express, { type NextFunction, type Request, type Response } from 'express';
import { Agent, setGlobalDispatcher } from 'undici';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, copyFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Provider = {
  id: string;
  name: string;
  baseUrl: string;
  modelAlias: string;
  modelAliases: Record<string, string>;
  keys: string[];
  selectedModels: string[];
  chatModels: string[];
  imageModels: string[];
  availableModels: string[];
  modelsFetchedAt: string | null;
  enabled: boolean;
  createdAt: string;
};
type ProviderHealth = { state: 'unknown' | 'healthy' | 'failing'; lastAttemptAt: string | null; lastError?: string };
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
  id: string; at: string; model: string; task: 'chat' | 'image_generation' | 'image_editing'; result: 'success' | 'failed'; durationMs: number;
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
const dataDir = process.env.MULTI_ROUTER_DATA_DIR ? path.resolve(process.env.MULTI_ROUTER_DATA_DIR) : path.join(projectRoot, 'data');
const storePath = path.join(dataDir, 'multi-router.json');
const reportsPath = path.join(dataDir, 'request-reports.jsonl');
const emptyStore = (): Store => ({ providers: [], activity: [] });
let store: Store = emptyStore();
let writeQueue = Promise.resolve();
let activitySaveTimer: ReturnType<typeof setTimeout> | undefined;
let activeGatewayRequests = 0;
const providerHealth = new Map<string, ProviderHealth>();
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
  const snapshot = JSON.stringify(store, null, 2);
  const write = writeQueue.catch(() => undefined).then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const backupPath = `${storePath}.bak`;
    try {
      await copyFile(storePath, backupPath);
      await chmod(backupPath, 0o600).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const tempPath = `${storePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, snapshot, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(tempPath, 0o600).catch(() => undefined);
      await rename(tempPath, storePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  });
  writeQueue = write.catch(() => undefined);
  return write;
}
let reportWriteQueue = Promise.resolve();
const MAX_REPORT_FILE_BYTES = 16 * 1024 * 1024;
const REPORT_RETAIN_BYTES = 12 * 1024 * 1024;
async function saveReport(report: RequestReport) {
  const write = reportWriteQueue.then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await appendFile(reportsPath, `${JSON.stringify(report)}\n`, { encoding: 'utf8', mode: 0o600 });
    await chmod(reportsPath, 0o600).catch(() => undefined);
    const info = await stat(reportsPath);
    if (info.size > MAX_REPORT_FILE_BYTES) {
      const contents = await readFile(reportsPath, 'utf8');
      const tail = contents.slice(-REPORT_RETAIN_BYTES);
      const firstNewline = tail.indexOf('\n');
      const retained = firstNewline < 0 ? `${JSON.stringify(report)}\n` : tail.slice(firstNewline + 1);
      const tempPath = `${reportsPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tempPath, retained, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await chmod(tempPath, 0o600).catch(() => undefined);
        await rename(tempPath, reportsPath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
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
  let raw: string;
  try { raw = await readFile(storePath, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      raw = await readFile(`${storePath}.bak`, 'utf8');
      console.error('Primary configuration is missing; recovering the atomic backup.');
    } catch (backupError) {
      if ((backupError as NodeJS.ErrnoException).code !== 'ENOENT') throw backupError;
      store = emptyStore(); return;
    }
  }
  let loaded: Partial<Store>;
  try {
    loaded = JSON.parse(raw) as Partial<Store>;
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded) || !Array.isArray(loaded.providers)) {
      throw new Error('Configuration must contain a provider list.');
    }
  }
  catch (error) {
    const corruptPath = `${storePath}.corrupt-${Date.now()}`;
    await rename(storePath, corruptPath).catch(() => undefined);
    try {
      loaded = JSON.parse(await readFile(`${storePath}.bak`, 'utf8')) as Partial<Store>;
      console.error(`Configuration JSON was damaged; recovered the previous atomic backup. Damaged copy: ${corruptPath}`);
    } catch {
      store = emptyStore();
      console.error(`Configuration JSON could not be read; preserved the damaged copy at ${corruptPath}. Starting with an empty in-memory configuration.`);
      return;
    }
  }
  const usedAliases = new Set<string>();
  store = {
    providers: Array.isArray(loaded.providers) ? loaded.providers.map((item: any) => ({
      ...item,
      modelAlias: typeof item.modelAlias === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.modelAlias) && !usedAliases.has(item.modelAlias)
        ? (usedAliases.add(item.modelAlias), item.modelAlias)
        : uniqueModelAlias(typeof item.name === 'string' ? item.name : 'provider', usedAliases),
      modelAliases: item.modelAliases && typeof item.modelAliases === 'object' && !Array.isArray(item.modelAliases)
        ? Object.fromEntries(Object.entries(item.modelAliases).filter(([model, alias]) => typeof model === 'string' && typeof alias === 'string')) as Record<string, string>
        : {},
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
}
function updateProviderHealth(provider: Provider, result: 'success' | 'failed', detail?: string) {
  providerHealth.set(provider.id, {
    state: result === 'success' ? 'healthy' : 'failing',
    lastAttemptAt: new Date().toISOString(),
    ...(result === 'failed' && detail ? { lastError: detail.slice(0, 160) } : {}),
  });
}
function publicProvider(provider: Provider) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    modelAlias: provider.modelAlias,
    modelAliases: provider.modelAliases ?? {},
    enabled: provider.enabled,
    health: providerHealth.get(provider.id) ?? { state: 'unknown', lastAttemptAt: null },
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
  if (activitySaveTimer) clearTimeout(activitySaveTimer);
  activitySaveTimer = setTimeout(() => {
    activitySaveTimer = undefined;
    void saveStore().catch(() => console.error('Could not persist local activity history.'));
  }, 1000);
}

function cleanBaseUrl(input: string) {
  return input.trim().replace(/\/+$/, '');
}

function endpoint(baseUrl: string, resource: string) {
  const base = cleanBaseUrl(baseUrl);
  return `${base}${base.endsWith('/v1') ? '' : '/v1'}/${resource}`;
}

function isRetryable(status: number) {
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}
function retryAfterMilliseconds(headers: Headers) {
  const milliseconds = headers.get('retry-after-ms');
  if (milliseconds && Number.isFinite(Number(milliseconds)) && Number(milliseconds) >= 0) return Number(milliseconds);
  const seconds = headers.get('retry-after');
  if (!seconds) return 0;
  if (Number.isFinite(Number(seconds)) && Number(seconds) >= 0) return Number(seconds) * 1000;
  const date = Date.parse(seconds);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
async function honorRetryAfter(headers: Headers, signal: AbortSignal) {
  let remaining = retryAfterMilliseconds(headers);
  while (remaining > 0 && !signal.aborted) {
    const wait = Math.min(remaining, 2_147_000_000);
    try { await sleep(wait, undefined, { signal }); } catch { return false; }
    remaining -= wait;
  }
  return !signal.aborted;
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
    const customId = provider.modelAliases?.[upstreamModel];
    if (customId && customId !== id) return;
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
  for (const provider of eligible) for (const [upstreamModel, customId] of Object.entries(provider.modelAliases ?? {})) {
    if (provider.selectedModels.includes(upstreamModel)) append(customId, upstreamModel, provider);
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
const MAX_CONCURRENT_REQUESTS = 128;
app.use((req, res, next) => {
  if (activeGatewayRequests >= MAX_CONCURRENT_REQUESTS) {
    req.resume();
    res.set('Retry-After', '1');
    return res.status(503).json({ error: { message: 'Gateway is at its concurrent request capacity; retry shortly.', type: 'server_busy' } });
  }
  activeGatewayRequests += 1;
  let released = false;
  const release = () => { if (!released) { released = true; activeGatewayRequests = Math.max(0, activeGatewayRequests - 1); } };
  res.once('finish', release);
  res.once('close', release);
  next();
});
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
    ready: active.length > 0,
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
    id: randomUUID(), name: name.trim(), baseUrl: cleanBaseUrl(baseUrl), modelAlias: uniqueModelAlias(name.trim(), usedAliases), modelAliases: {}, keys: [],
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
  const { name, baseUrl, enabled, selectedModels, chatModels, imageModels, modelAliases } = req.body ?? {};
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
  const baseUrlChanged = baseUrl !== undefined && cleanBaseUrl(baseUrl) !== provider.baseUrl;
  let nextModelAliases: Record<string, string> = Object.fromEntries(
    Object.entries(provider.modelAliases ?? {}).filter(([model]) => resultingSelection.has(model)),
  );
  if (modelAliases !== undefined) {
    if (!modelAliases || typeof modelAliases !== 'object' || Array.isArray(modelAliases)) {
      return res.status(400).json({ error: 'Model aliases must be an object mapping selected upstream model IDs to gateway IDs.' });
    }
    const entries = Object.entries(modelAliases);
    if (entries.some(([model, alias]) => !resultingSelection.has(model) || typeof alias !== 'string' || !alias.trim())) {
      return res.status(400).json({ error: 'Aliases must map selected models to non-empty gateway IDs.' });
    }
    const aliases = entries.map(([, alias]) => (alias as string).trim());
    if (new Set(aliases).size !== aliases.length) return res.status(400).json({ error: 'Each selected model must have a unique gateway ID.' });
    nextModelAliases = Object.fromEntries(entries.map(([model, alias]) => [model, (alias as string).trim()]));
  }
  if (baseUrlChanged) nextModelAliases = {};
  const previousProviderStates = store.providers.map((item) => ({ provider: item, selectedModels: item.selectedModels, modelAliases: item.modelAliases, enabled: item.enabled, keys: item.keys }));
  let futureRoutes: ModelRoute[];
  try {
    for (const item of store.providers) { item.enabled = true; if (!item.keys.length) item.keys = ['__route-validation__']; }
    provider.selectedModels = [...resultingSelection];
    provider.modelAliases = nextModelAliases;
    futureRoutes = getModelRoutes();
  } finally {
    for (const previous of previousProviderStates) {
      previous.provider.selectedModels = previous.selectedModels;
      previous.provider.modelAliases = previous.modelAliases;
      previous.provider.enabled = previous.enabled;
      previous.provider.keys = previous.keys;
    }
  }
  for (const [upstreamModel, alias] of Object.entries(nextModelAliases)) {
    if (futureRoutes.some((route) => route.id === alias && (route.provider.id !== provider.id || route.upstreamModel !== upstreamModel))) {
      return res.status(409).json({ error: `Gateway model ID "${alias}" is already in use by another model route.` });
    }
  }
  if (name !== undefined) provider.name = name.trim();
  if (baseUrlChanged) {
    provider.baseUrl = cleanBaseUrl(baseUrl);
    provider.availableModels = [];
    provider.modelsFetchedAt = null;
    provider.selectedModels = [];
    provider.chatModels = [];
    provider.imageModels = [];
    provider.modelAliases = {};
  }
  if (typeof enabled === 'boolean') provider.enabled = enabled;
  if (selectedModels !== undefined) provider.selectedModels = [...new Set(selectedModels as string[])];
  provider.modelAliases = nextModelAliases;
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
  providerHealth.delete(String(req.params.id));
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
    if (response.ok) { updateProviderHealth(provider, 'success'); return res.json({ ok: true, message: 'Key is accepted by the provider.', status: response.status, durationMs }); }
    updateProviderHealth(provider, 'failed', `HTTP ${response.status}`);
    return res.json({ ok: false, message: `Provider returned HTTP ${response.status}.`, status: response.status, durationMs });
  } catch (error) {
    const message = networkFailure(error); updateProviderHealth(provider, 'failed', message);
    return res.json({ ok: false, message, durationMs: Date.now() - started });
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
        updateProviderHealth(provider, 'success');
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
      updateProviderHealth(provider, 'failed', lastError);
      if (!isRetryable(upstream.status)) break;
    } catch (error) {
      lastError = networkFailure(error); updateProviderHealth(provider, 'failed', lastError);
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
      if (response.ok) { updateProviderHealth(provider, 'success'); return res.json({ ok: true, message: 'Connection looks good.', durationMs: Date.now() - start }); }
      lastError = `Provider returned HTTP ${response.status}.`;
      updateProviderHealth(provider, 'failed', lastError);
      if (!isRetryable(response.status)) break;
    } catch (error) {
      lastError = networkFailure(error); updateProviderHealth(provider, 'failed', lastError);
    }
  }
  res.status(502).json({ ok: false, error: lastError, durationMs: Date.now() - start });
}));

app.get('/api/activity', (_req, res) => res.json({ activity: store.activity }));

async function* reportLines(end?: number) {
  if (end !== undefined && end < 0) return;
  try {
    const input = createReadStream(reportsPath, { encoding: 'utf8', ...(end === undefined ? {} : { end }) });
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) yield line;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
function parseReportLine(line: string): RequestReport | undefined {
  try {
    const value = JSON.parse(line) as RequestReport;
    if (!value || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return undefined;
    return { ...value, task: value.task === 'image_generation' || value.task === 'image_editing' ? value.task : 'chat', attempts: Array.isArray(value.attempts) ? value.attempts : [] };
  } catch { return undefined; }
}

app.get('/api/reports', asyncRoute(async (req, res) => {
  const period = ['day', 'week', 'month', 'lifetime'].includes(String(req.query.period)) ? String(req.query.period) : 'day';
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  try {
    const reportSize = await stat(reportsPath).then((info) => info.size).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    const reportEnd = reportSize - 1;
    const now = Date.now();
    const windows: Record<string, number> = { day: 24 * 60 * 60_000, week: 7 * 24 * 60 * 60_000, month: 30 * 24 * 60 * 60_000 };
    const since = period === 'lifetime' ? 0 : now - windows[period];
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
    }
    let total = 0; let chatRequests = 0; let successes = 0; let failures = 0;
    let inputTokens = 0; let outputTokens = 0; let usageRecords = 0; let totalDuration = 0;
    const providers = new Map<string, { provider: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>();
    const models = new Map<string, { model: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>();
    const updateRow = (map: Map<string, any>, name: string, field: 'provider' | 'model', item: RequestReport, input: number, output: number) => {
      const row = map.get(name) ?? { [field]: name, requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
      row.requests += 1; row.successes += item.result === 'success' ? 1 : 0; row.failures += item.result === 'failed' ? 1 : 0;
      row.inputTokens += input; row.outputTokens += output; map.set(name, row);
    };
    for await (const line of reportLines(reportEnd)) {
      const item = parseReportLine(line);
      if (!item || Date.parse(item.at) < since) continue;
      total += 1;
      if (item.task !== 'image_generation' && item.task !== 'image_editing') chatRequests += 1;
      if (item.result === 'success') successes += 1; else failures += 1;
      totalDuration += Number.isFinite(item.durationMs) ? item.durationMs : 0;
      const input = Number.isFinite(item.inputTokens) ? item.inputTokens! : 0;
      const output = Number.isFinite(item.outputTokens) ? item.outputTokens! : 0;
      if (item.task !== 'image_generation' && item.task !== 'image_editing' && (item.inputTokens !== undefined || item.outputTokens !== undefined)) usageRecords += 1;
      inputTokens += input; outputTokens += output;
      const date = new Date(item.at);
      let bucketKey: string; let bucketLabel: string;
      if (period === 'day') {
        bucketKey = String(Math.floor(date.getTime() / 3_600_000) * 3_600_000);
        bucketLabel = date.toLocaleTimeString([], { hour: 'numeric' });
      } else if (period === 'lifetime') {
        bucketKey = date.toISOString().slice(0, 7);
        bucketLabel = date.toLocaleDateString([], { month: 'short', year: '2-digit', timeZone: 'UTC' });
      } else {
        bucketKey = date.toISOString().slice(0, 10);
        bucketLabel = date.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
      }
      addBucket(bucketKey, bucketLabel);
      const bucket = bucketMap.get(bucketKey)!;
      bucket.requests += 1; bucket.successes += item.result === 'success' ? 1 : 0; bucket.failures += item.result === 'failed' ? 1 : 0;
      bucket.inputTokens += input; bucket.outputTokens += output;
      updateRow(providers, item.provider || 'No provider', 'provider', item, input, output);
      updateRow(models, item.model || '(no model)', 'model', item, input, output);
    }
    if (period === 'lifetime' && bucketMap.size) {
      const firstKey = [...bucketMap.keys()].sort()[0];
      const cursor = new Date(`${firstKey}-01T00:00:00.000Z`);
      const end = new Date(now); end.setUTCDate(1); end.setUTCHours(0, 0, 0, 0);
      while (cursor <= end) {
        const key = cursor.toISOString().slice(0, 7);
        addBucket(key, cursor.toLocaleDateString([], { month: 'short', year: '2-digit', timeZone: 'UTC' }));
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
    }
    const records: RequestReport[] = [];
    if (total > offset) {
      const firstChronologicalIndex = Math.max(0, total - offset - limit);
      const lastChronologicalIndex = total - offset;
      let chronologicalIndex = 0;
      for await (const line of reportLines(reportEnd)) {
        const item = parseReportLine(line);
        if (!item || Date.parse(item.at) < since) continue;
        if (chronologicalIndex >= firstChronologicalIndex && chronologicalIndex < lastChronologicalIndex) records.push(item);
        chronologicalIndex += 1;
      }
      records.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    }
    res.json({
      period,
      summary: { requests: total, imageRequests: total - chatRequests, successes, failures, inputTokens, outputTokens, usageRecords,
        unknownUsageRecords: chatRequests - usageRecords, averageDurationMs: total ? Math.round(totalDuration / total) : 0 },
      series: [...bucketMap.values()].sort((a, b) => a.key.localeCompare(b.key)),
      providers: [...providers.values()].sort((a, b) => b.requests - a.requests).slice(0, 8),
      models: [...models.values()].sort((a, b) => b.requests - a.requests).slice(0, 8),
      records, offset, limit, hasMore: offset + records.length < total, total,
    });
  } catch (error) {
    console.error('Could not read local request reports:', error);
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
  const upstreamController = new AbortController();
  res.once('close', () => { if (!res.writableEnded) upstreamController.abort(); });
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
    updateProviderHealth(provider, result, detail);
    if (result === 'success') preferredKeys.set(provider.id, provider.keys[keyIndex]);
    record({ id: randomUUID(), requestId, at: new Date().toISOString(), provider: provider.name, model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)', result, detail: `Key ${keyIndex + 1} · ${detail}`, durationMs });
  };
  const validMessages = Array.isArray(req.body?.messages) && req.body.messages.length > 0
    && req.body.messages.every((message: any) => message && typeof message === 'object'
      && typeof message.role === 'string' && message.role.trim().length > 0
      && (message.content === null || message.content === undefined
        || typeof message.content === 'string' || Array.isArray(message.content)));
  if (typeof requestedModel !== 'string' || !requestedModel.trim() || !validMessages) {
    const message = 'A model and at least one valid chat message are required.';
    await persistOutcome('failed', 400, undefined, message);
    return res.status(400).json({ error: { message, type: 'invalid_request_error' } });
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
        signal: upstreamController.signal,
      });
      if (!upstream.ok) {
        await upstream.text(); // Drain the failed response before trying another key/provider.
        finalMessage = `Upstream returned HTTP ${upstream.status}.`;
        recordAttempt(provider, index, 'failed', `HTTP ${upstream.status}`, Date.now() - attemptStarted);
        if ([429, 503].includes(upstream.status) && !await honorRetryAfter(upstream.headers, upstreamController.signal)) {
          await persistOutcome('failed', 499, provider.name, 'Client disconnected before retry.');
          return;
        }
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
  const upstreamController = new AbortController();
  res.once('close', () => { if (!res.writableEnded) upstreamController.abort(); });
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
    updateProviderHealth(provider, result, detail);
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
        }, body: JSON.stringify({ ...req.body, model: route.upstreamModel }), signal: upstreamController.signal,
      });
      if (!upstream.ok) {
        await upstream.text(); // Drain the failed response before trying another key/provider.
        finalMessage = `Image provider returned HTTP ${upstream.status}.`;
        recordAttempt(provider, index, 'failed', `HTTP ${upstream.status}`, Date.now() - attemptStarted);
        if ([429, 503].includes(upstream.status) && !await honorRetryAfter(upstream.headers, upstreamController.signal)) {
          await persistOutcome('failed', 499, provider.name, 'Client disconnected before retry.');
          return;
        }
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

function parseImagePayload(value: unknown): { bytes: Uint8Array<ArrayBuffer>; mime: string } | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let base64 = value.trim();
  let mime = 'image/png';
  const dataUrl = base64.match(/^data:([^;,]+);base64,(.*)$/s);
  if (dataUrl) { mime = dataUrl[1]; base64 = dataUrl[2]; }
  else {
    const prefixed = base64.match(/^([^;,]+);base64,(.*)$/s);
    if (prefixed) { mime = prefixed[1]; base64 = prefixed[2]; }
  }
  const raw = Buffer.from(base64, 'base64');
  if (!raw.length) return null;
  const bytes = new Uint8Array(raw.length);
  bytes.set(raw);
  return { bytes, mime };
}

app.post('/v1/images/edits', asyncRoute(async (req: Request, res: Response) => {
  const requestStarted = Date.now();
  const requestId = randomUUID();
  const upstreamController = new AbortController();
  res.once('close', () => { if (!res.writableEnded) upstreamController.abort(); });
  const requestedModel = req.body?.model;
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const imagePayload = parseImagePayload(req.body?.image);
  const maskPayload = typeof req.body?.mask === 'string' ? parseImagePayload(req.body.mask) : null;
  const reportAttempts: ReportAttempt[] = [];
  let finalProvider: string | undefined;
  let imageCount: number | undefined;
  const persistOutcome = async (result: 'success' | 'failed', status: number, provider?: string, error?: string) => {
    const report: RequestReport = {
      id: requestId, at: new Date().toISOString(), model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)',
      task: 'image_editing', result, status, durationMs: Date.now() - requestStarted,
      ...(provider ? { provider } : {}), ...(imageCount !== undefined ? { imageCount } : {}),
      ...(error ? { error: error.slice(0, 240) } : {}), attempts: [...reportAttempts],
    };
    try { await saveReport(report); } catch { console.error('Could not append a local request report.'); }
  };
  const recordAttempt = (provider: Provider, keyIndex: number, result: 'success' | 'failed', detail: string, durationMs: number) => {
    reportAttempts.push({ provider: provider.name, keyIndex: keyIndex + 1, result, detail, durationMs });
    finalProvider = provider.name;
    updateProviderHealth(provider, result, detail);
    if (result === 'success') preferredKeys.set(provider.id, provider.keys[keyIndex]);
    record({ id: randomUUID(), requestId, at: new Date().toISOString(), provider: provider.name, model: typeof requestedModel === 'string' ? requestedModel.slice(0, 256) : '(missing model)', result, detail: `Key ${keyIndex + 1} · ${detail}`, durationMs });
  };
  if (typeof requestedModel !== 'string' || !requestedModel.trim() || !prompt || !imagePayload) {
    await persistOutcome('failed', 400, undefined, 'A model, prompt, and source image are required.');
    return res.status(400).json({ error: { message: 'A model, prompt, and source image are required.', type: 'invalid_request_error' } });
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
      const form = new FormData();
      form.append('model', route.upstreamModel);
      form.append('prompt', prompt);
      form.append('image', new Blob([imagePayload.bytes], { type: imagePayload.mime }), 'image.png');
      if (typeof req.body?.n === 'number' && Number.isFinite(req.body.n) && req.body.n > 0) form.append('n', String(Math.min(Math.floor(req.body.n), 10)));
      if (typeof req.body?.size === 'string' && req.body.size.trim()) form.append('size', req.body.size.trim());
      if (maskPayload) form.append('mask', new Blob([maskPayload.bytes], { type: maskPayload.mime }), 'mask.png');
      const upstream = await fetch(endpoint(provider.baseUrl, 'images/edits'), {
        method: 'POST', headers: {
          Authorization: `Bearer ${key}`,
          ...(req.headers['user-agent'] ? { 'User-Agent': req.headers['user-agent'] } : {}),
        }, body: form, signal: upstreamController.signal,
      });
      if (!upstream.ok) {
        await upstream.text(); // Drain the failed response before trying another key/provider.
        finalMessage = `Image provider returned HTTP ${upstream.status}.`;
        recordAttempt(provider, index, 'failed', `HTTP ${upstream.status}`, Date.now() - attemptStarted);
        if ([429, 503].includes(upstream.status) && !await honorRetryAfter(upstream.headers, upstreamController.signal)) {
          await persistOutcome('failed', 499, provider.name, 'Client disconnected before retry.');
          return;
        }
        continue;
      }
      const contentType = upstream.headers.get('content-type') || 'application/json';
      const body = await upstream.text();
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = undefined; }
      if (Array.isArray(parsed?.data)) imageCount = parsed.data.length;
      recordAttempt(provider, index, 'success', 'Image edit completed', Date.now() - attemptStarted);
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

// ---------- Image studio history (persisted locally, hidden from other places) ----------
// Images are NOT written as files on disk — the device file viewer/Explorer can never
// render them. Everything lives in this append-only log; only the Library endpoints expose it.
type StudioImageRecord = { id: string; mime: string; b64_json?: string; url?: string; revised_prompt?: string; createdAt: string };
type StudioMessageRecord = {
  id: string; threadId: string; role: 'user' | 'assistant'; kind: 'generate' | 'edit'; prompt: string;
  source?: string; sourceName?: string; status?: 'pending' | 'done' | 'error';
  images?: StudioImageRecord[]; error?: string; createdAt: string;
};
type StudioThreadRecord = { id: string; createdAt: string; messages: StudioMessageRecord[] };
type StudioOp =
  | { op: 'create-thread'; threadId: string; createdAt: string }
  | { op: 'append-message'; threadId: string; message: StudioMessageRecord }
  | { op: 'resolve-message'; messageId: string; status: 'done' | 'error'; images?: StudioImageRecord[]; error?: string }
  | { op: 'delete-image'; imageId: string }
  | { op: 'delete-thread'; threadId: string };

const studioPath = path.join(dataDir, 'studio.jsonl');
const MAX_STUDIO_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_STUDIO_SOURCE_BYTES = 12 * 1024 * 1024;
let studioWriteQueue = Promise.resolve();

function isValidStudioImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  return /^https?:\/\//i.test(value.trim()) || /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=\s]+$/.test(value.trim());
}

async function loadStudio(): Promise<StudioThreadRecord[]> {
  const threads = new Map<string, StudioThreadRecord>();
  try {
    const raw = await readFile(studioPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const op = JSON.parse(trimmed) as StudioOp;
        if (!op || typeof op !== 'object') continue;
        if (op.op === 'create-thread') {
          if (typeof op.threadId === 'string' && typeof op.createdAt === 'string') threads.set(op.threadId, { id: op.threadId, createdAt: op.createdAt, messages: [] });
        } else if (op.op === 'append-message') {
          if (typeof op.threadId !== 'string' || !op.message || typeof op.message !== 'object') continue;
          const thread = threads.get(op.threadId) ?? { id: op.threadId, createdAt: op.message.createdAt ?? new Date().toISOString(), messages: [] };
          if (!thread.messages.some((item) => item.id === op.message.id)) thread.messages.push(op.message);
          threads.set(op.threadId, thread);
        } else if (op.op === 'resolve-message') {
          for (const thread of threads.values()) {
            thread.messages = thread.messages.map((item) => {
              if (item.id !== op.messageId) return item;
              return { ...item, status: op.status, ...(op.images ? { images: op.images } : {}), ...(op.error ? { error: op.error } : {}) };
            });
          }
        } else if (op.op === 'delete-image') {
          for (const thread of threads.values()) {
            thread.messages = thread.messages.map((item) => item.images ? { ...item, images: item.images.filter((image) => image.id !== op.imageId) } : item);
          }
        } else if (op.op === 'delete-thread') {
          threads.delete(op.threadId);
        }
      } catch { /* ignore a corrupt line and move on */ }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Could not read studio history:', error);
  }
  return [...threads.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

async function appendStudioOp(op: StudioOp) {
  const write = studioWriteQueue.then(async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await appendFile(studioPath, `${JSON.stringify(op)}\n`, { encoding: 'utf8', mode: 0o600 });
    await chmod(studioPath, 0o600).catch(() => undefined);
  });
  studioWriteQueue = write.catch(() => undefined);
  return write;
}

async function normalizeStudioImage(img: unknown): Promise<StudioImageRecord | null> {
  if (!img || typeof img !== 'object') return null;
  const source = img as Record<string, unknown>;
  const id = randomUUID();
  const revised_prompt = typeof source.revised_prompt === 'string' ? source.revised_prompt.slice(0, 1000) : undefined;
  const createdAt = new Date().toISOString();
  const mimeCandidate = typeof source.mime === 'string' ? source.mime : '';
  const mime = /^image\/[\w.+-]+$/.test(mimeCandidate) ? mimeCandidate : 'image/png';
  if (typeof source.b64_json === 'string' && source.b64_json.trim()) {
    const raw = Buffer.from(source.b64_json.trim(), 'base64');
    if (!raw.length) return null;
    if (raw.length > MAX_STUDIO_IMAGE_BYTES) throw new Error('An image in this response is too large (32 MB limit).');
    return { id, mime, b64_json: source.b64_json.trim(), revised_prompt, createdAt };
  }
  if (typeof source.url === 'string' && source.url.trim()) {
    const url = source.url.trim();
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
      const upstream = await fetch(parsed, { signal: AbortSignal.timeout(30_000) });
      if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
      const contentLength = Number(upstream.headers.get('content-length')) || 0;
      if (contentLength > MAX_STUDIO_IMAGE_BYTES) throw new Error('Image is too large.');
      const contentType = upstream.headers.get('content-type')?.split(';')[0]?.trim();
      const storedMime = /^image\/[\w.+-]+$/.test(contentType ?? '') ? contentType! : 'image/png';
      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (!buffer.length) return null;
      if (buffer.length > MAX_STUDIO_IMAGE_BYTES) throw new Error('An image in this response is too large (32 MB limit).');
      return { id, mime: storedMime, b64_json: buffer.toString('base64'), revised_prompt, createdAt };
    } catch {
      return { id, mime, url, revised_prompt, createdAt };
    }
  }
  return null;
}

app.get('/api/studio', asyncRoute(async (_req, res) => {
  res.json({ threads: await loadStudio() });
}));

app.post('/api/studio/messages', asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const role = body.role;
  const kind = body.kind;
  if (role !== 'user' && role !== 'assistant') return res.status(400).json({ error: 'role must be user or assistant.' });
  if (kind !== 'generate' && kind !== 'edit') return res.status(400).json({ error: 'kind must be generate or edit.' });
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return res.status(400).json({ error: 'A prompt is required.' });
  if (prompt.length > 16000) return res.status(400).json({ error: 'Prompt is too long (16000 characters max).' });
  const source = typeof body.source === 'string' ? body.source.trim() : undefined;
  if (source && !isValidStudioImageUrl(source)) return res.status(400).json({ error: 'Source image is not a valid image URL or data URL.' });
  if (source) {
    const rawBytes = Math.round((source.length - 20) * 0.75); // rough base64 overhead check
    if (rawBytes > MAX_STUDIO_SOURCE_BYTES) return res.status(400).json({ error: 'Source image is too large (12 MB max).' });
  }
  const sourceName = typeof body.sourceName === 'string' ? body.sourceName.trim().slice(0, 200) : undefined;
  const status = role === 'assistant' ? (['pending', 'done', 'error'].includes(body.status) ? body.status : 'pending') : undefined;
  const threads = await loadStudio();
  let threadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : null;
  if (!threadId || !threads.some((thread) => thread.id === threadId)) {
    threadId = randomUUID();
    await appendStudioOp({ op: 'create-thread', threadId, createdAt: new Date().toISOString() });
  }
  const message: StudioMessageRecord = {
    id: randomUUID(), threadId, role, kind, prompt,
    ...(source ? { source } : {}), ...(sourceName ? { sourceName } : {}),
    ...(status ? { status } : {}), createdAt: new Date().toISOString(),
  };
  await appendStudioOp({ op: 'append-message', threadId, message });
  res.status(201).json({ threadId, message });
}));

app.post('/api/studio/messages/:id/resolve', asyncRoute(async (req, res) => {
  const { status, images, error } = req.body ?? {};
  const id = String(req.params.id);
  if (status !== 'done' && status !== 'error') return res.status(400).json({ error: 'status must be done or error.' });
  const threads = await loadStudio();
  const thread = threads.find((item) => item.messages.some((message) => message.id === id));
  if (!thread) return res.status(404).json({ error: 'Message not found.' });
  let normalizedImages: StudioImageRecord[] = [];
  if (status === 'done') {
    const raw = Array.isArray(images) ? images.slice(0, 10) : [];
    try {
      for (const rawImage of raw) {
        const normalized = await normalizeStudioImage(rawImage);
        if (normalized) normalizedImages.push(normalized);
      }
    } catch (cause) {
      return res.status(400).json({ error: cause instanceof Error ? cause.message : 'Could not store the image.' });
    }
    if (!normalizedImages.length) return res.status(400).json({ error: 'No usable image data in this response.' });
  }
  const errorText = typeof error === 'string' && error.trim() ? error.trim().slice(0, 500) : undefined;
  await appendStudioOp({ op: 'resolve-message', messageId: id, status, ...(status === 'done' ? { images: normalizedImages } : {}), ...(errorText ? { error: errorText } : {}) });
  const updated = (await loadStudio()).flatMap((item) => item.messages).find((message) => message.id === id);
  if (!updated) return res.status(404).json({ error: 'Message not found.' });
  res.json({ threadId: updated.threadId, message: updated });
}));

app.delete('/api/studio/images/:id', asyncRoute(async (req, res) => {
  await appendStudioOp({ op: 'delete-image', imageId: String(req.params.id) });
  res.json({ ok: true });
}));

app.delete('/api/studio/threads/:id', asyncRoute(async (req, res) => {
  await appendStudioOp({ op: 'delete-thread', threadId: String(req.params.id) });
  res.json({ ok: true });
}));

app.delete('/api/studio', asyncRoute(async (_req, res) => {
  await rm(studioPath, { force: true }).catch(() => undefined);
  res.json({ ok: true });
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
const requestedHost = process.env.HOST || '127.0.0.1';
const isLoopback = /^(localhost|::1|127(?:\.\d{1,3}){3})$/i.test(requestedHost);
const host = isLoopback ? requestedHost : '127.0.0.1';
if (host !== requestedHost) console.error('Gateway is loopback-only; forcing the bind to 127.0.0.1.');
await loadStore();
const server = createServer(app);
// Disable Node's inbound request, header, socket-idle, and keep-alive deadlines.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 0;
server.on('error', (error) => console.error('HTTP server error; gateway process remains running:', error));
server.listen(port, host, () => console.log(`Multi-Router API listening on http://${host}:${port}`));
