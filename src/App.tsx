import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity as ActivityIcon, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ArrowUpRight, BarChart3, Boxes, Check, CheckCircle2,
  ChevronLeft, ChevronRight, ChevronDown, CircleHelp, Clock3, Code2, Command, Copy, Ellipsis,
  Gauge, Image as ImageIcon, Images as ImagesIcon, KeyRound, LayoutDashboard, LoaderCircle, LockKeyhole, Menu, Plus, Radio,
  MessageSquareText, RefreshCw, Route, Search, Send, Settings2, ShieldCheck, Sparkles, Terminal, ArrowUpDown, Link2, Maximize2,
  Pencil, Trash2, TriangleAlert, X, Zap,
} from 'lucide-react';

type Provider = {
  id: string; name: string; baseUrl: string; modelAlias: string; enabled: boolean;
  health?: { state: 'unknown' | 'healthy' | 'failing'; lastAttemptAt: string | null; lastError?: string };
  keyCount: number; keyHints: string[]; preferredKeyIndex: number | null; modelAliases: Record<string, string>; selectedModels: string[]; chatModels: string[]; imageModels: string[]; availableModelCount: number; modelsFetchedAt: string | null; createdAt: string;
};
type Activity = {
  id: string; requestId: string; at: string; provider: string; model: string; result: 'success' | 'failed'; detail: string; durationMs: number;
};
type RequestActivity = { requestId: string; at: string; model: string; result: 'success' | 'failed'; durationMs: number; attempts: Activity[]; successfulAttempt?: Activity };
type Status = { ok: boolean; ready?: boolean; providerCount: number; activeCount: number; keyCount: number; modelCount: number; uptime: number };
type ReportAttempt = { provider: string; keyIndex: number; result: 'success' | 'failed'; detail: string; durationMs: number };
type RequestReport = { id: string; at: string; model: string; task?: 'chat' | 'image_generation' | 'image_editing'; imageCount?: number; result: 'success' | 'failed'; durationMs: number; provider?: string; status?: number; inputTokens?: number; outputTokens?: number; error?: string; attempts: ReportAttempt[] };
type ReportPeriod = 'day' | 'week' | 'month' | 'lifetime';
type ReportData = {
  period: ReportPeriod; summary: { requests: number; imageRequests: number; successes: number; failures: number; inputTokens: number; outputTokens: number; usageRecords: number; unknownUsageRecords: number; averageDurationMs: number };
  series: Array<{ key: string; label: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>;
  providers: Array<{ provider: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>;
  models: Array<{ model: string; requests: number; successes: number; failures: number; inputTokens: number; outputTokens: number }>;
  records: RequestReport[]; offset: number; limit: number; hasMore: boolean; total: number;
};
type Page = 'Overview' | 'Providers' | 'API keys' | 'API key detail' | 'Models' | 'Model detail' | 'API access' | 'Reports' | 'Chat' | 'Images' | 'Library' | 'Activity';
type Draft = { id?: string; name: string; baseUrl: string };

const pagePaths: Record<Exclude<Page, 'API key detail' | 'Model detail'>, string> = {
  Overview: '/', Providers: '/provider', 'API keys': '/api-keys', Models: '/models', Chat: '/chat', Images: '/images', Library: '/library', Reports: '/reports', 'API access': '/api-access', Activity: '/activity',
};
const navItems: { label: Exclude<Page, 'API key detail' | 'Model detail'>; icon: typeof LayoutDashboard }[] = [
  { label: 'Overview', icon: LayoutDashboard }, { label: 'Providers', icon: Route },
  { label: 'API keys', icon: KeyRound }, { label: 'Models', icon: Boxes },
  { label: 'Chat', icon: MessageSquareText }, { label: 'Images', icon: ImageIcon }, { label: 'Library', icon: ImagesIcon }, { label: 'Reports', icon: BarChart3 },
  { label: 'API access', icon: Code2 }, { label: 'Activity', icon: ActivityIcon },
];
const emptyDraft: Draft = { name: '', baseUrl: '' };
const MODEL_ROW_HEIGHT_DESKTOP = 62;
const MODEL_ROW_HEIGHT_MOBILE = 100;
type ModelFilter = 'all' | 'selected' | 'unselected';

function gatewayFetch(url: string, options?: RequestInit) {
  const headers = new Headers(options?.headers);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(url, { ...options, headers });
}
async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await gatewayFetch(url, options);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message || data.error || `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
function shortUrl(value: string) { try { return new URL(value).host; } catch { return value; } }
function modelLeaf(modelId: string) { return modelId.split('/').at(-1) || modelId; }
function exposedModelId(model: string, provider: Provider, providers: Provider[], selectedModels = provider.selectedModels) {
  const leaf = modelLeaf(model);
  const eligible = providers.filter((item) => item.enabled && item.keyCount > 0);
  const entries = eligible.flatMap((item) => (item.id === provider.id ? selectedModels : item.selectedModels)
    .filter((itemModel) => modelLeaf(itemModel) === leaf).map((itemModel) => ({ provider: item, model: itemModel })));
  const perProvider = new Map<string, number>();
  for (const entry of entries) perProvider.set(entry.provider.id, (perProvider.get(entry.provider.id) ?? 0) + 1);
  if (perProvider.size < 2 || [...perProvider.values()].some((count) => count !== 1)) return model;
  const nativeIds = new Set(eligible.flatMap((item) => item.id === provider.id ? selectedModels : item.selectedModels));
  let id = `${provider.modelAlias}::${leaf}`;
  while (nativeIds.has(id)) id = `multi-router/${id}`;
  return id;
}
function groupRequests(activity: Activity[]): RequestActivity[] {
  const groups = new Map<string, Activity[]>();
  for (const entry of activity) groups.set(entry.requestId || entry.id, [...(groups.get(entry.requestId || entry.id) ?? []), entry]);
  return [...groups].map(([requestId, newestFirst]) => {
    const attempts = [...newestFirst].reverse();
    const successfulAttempt = attempts.find((entry) => entry.result === 'success');
    return { requestId, at: attempts[0].at, model: attempts[0].model, result: successfulAttempt ? 'success' : 'failed', durationMs: attempts.reduce((total, entry) => total + entry.durationMs, 0), attempts, successfulAttempt };
  });
}
function timeAgo(value: string) {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
function initials(name: string) { return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase(); }

export default function App() {
  const [pathname, setPathname] = useState(window.location.pathname);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');
  const [mobileNav, setMobileNav] = useState(false);
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);

  const navigate = useCallback((to: string) => {
    if (window.location.pathname !== to) window.history.pushState({}, '', to);
    setPathname(to);
    setMobileNav(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);
  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [providerData, activityData, statusData] = await Promise.all([
        api<{ providers: Provider[] }>('/api/providers'), api<{ activity: Activity[] }>('/api/activity'), api<Status>('/api/status'),
      ]);
      setProviders(providerData.providers); setActivity(activityData.activity); setStatus(statusData); setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect to the local gateway.');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(timer); }, [refresh]);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer); }, [toast]);


  const gatewayUrl = `${window.location.origin}/v1`;
  const modelMatch = pathname.match(/^\/models\/([^/]+)\/?$/);
  const keysMatch = pathname.match(/^\/api-keys\/([^/]+)\/?$/);
  const detailId = modelMatch?.[1] ?? keysMatch?.[1];
  const detailProvider = detailId ? providers.find((provider) => provider.id === decodeURIComponent(detailId)) : undefined;
  const currentPath = pathname.split('?')[0];
  const page: Page = modelMatch ? 'Model detail'
    : keysMatch ? 'API key detail'
    : currentPath === '/provider' ? 'Providers'
    : currentPath === '/api-keys' ? 'API keys'
    : currentPath === '/models' ? 'Models'
    : currentPath === '/api-access' ? 'API access'
    : currentPath === '/reports' ? 'Reports'
    : currentPath === '/chat' ? 'Chat'
    : currentPath === '/images' ? 'Images'
    : currentPath === '/library' ? 'Library'
    : currentPath === '/activity' ? 'Activity'
    : currentPath === '/' ? 'Overview' : 'Overview';
  const filteredProviders = useMemo(() => providers.filter((provider) => `${provider.name} ${provider.baseUrl} ${provider.selectedModels.join(' ')}`.toLowerCase().includes(search.toLowerCase())), [providers, search]);

  function updateProviderState(updated: Provider) {
    const next = providers.some((item) => item.id === updated.id)
      ? providers.map((item) => item.id === updated.id ? updated : item)
      : [...providers, updated];
    setProviders(next);
    setStatus((current) => current ? {
      ...current,
      providerCount: next.length,
      activeCount: next.filter((item) => item.enabled && item.keyCount > 0 && item.selectedModels.length > 0).length,
      keyCount: next.reduce((total, item) => total + item.keyCount, 0),
      modelCount: new Set(next.filter((item) => item.enabled && item.keyCount > 0).flatMap((item) => item.selectedModels)).size,
    } : current);
  }
  function openAdd() { setDraft(emptyDraft); setModal(true); }
  function openEdit(provider: Provider) { setDraft({ id: provider.id, name: provider.name, baseUrl: provider.baseUrl }); setModal(true); }
  async function saveProvider(event: React.FormEvent) {
    event.preventDefault(); setSaving(true);
    try {
      const payload = { name: draft.name, baseUrl: draft.baseUrl };
      if (draft.id) {
        const result = await api<{ provider: Provider }>(`/api/providers/${draft.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        updateProviderState(result.provider); setModal(false); setToast('Provider details updated');
      } else {
        const result = await api<{ provider: Provider }>('/api/providers', { method: 'POST', body: JSON.stringify(payload) });
        updateProviderState(result.provider); setModal(false); setToast('Provider added — add an API key next');
        navigate(`/api-keys/${result.provider.id}`);
      }
    } catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not save provider'); }
    finally { setSaving(false); }
  }
  async function toggleProvider(provider: Provider) {
    try {
      const result = await api<{ provider: Provider }>(`/api/providers/${provider.id}`, { method: 'PUT', body: JSON.stringify({ enabled: !provider.enabled }) });
      updateProviderState(result.provider); setToast(provider.enabled ? 'Provider paused' : 'Provider enabled');
    } catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not update provider'); }
  }
  async function moveProvider(provider: Provider, delta: number) {
    const from = providers.findIndex((item) => item.id === provider.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= providers.length) return;
    const ordered = [...providers]; [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    try {
      const result = await api<{ providers: Provider[] }>('/api/providers/reorder', { method: 'PUT', body: JSON.stringify({ providerIds: ordered.map((item) => item.id) }) });
      setProviders(result.providers); setToast('Failover priority updated');
    } catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not reorder providers'); }
  }
  async function removeProvider(provider: Provider) {
    if (!window.confirm(`Remove ${provider.name} and its saved API keys?`)) return;
    try {
      await api(`/api/providers/${provider.id}`, { method: 'DELETE' });
      const next = providers.filter((item) => item.id !== provider.id); setProviders(next);
      setStatus((current) => current ? { ...current, providerCount: next.length, activeCount: next.filter((item) => item.enabled && item.keyCount > 0 && item.selectedModels.length > 0).length, keyCount: next.reduce((total, item) => total + item.keyCount, 0), modelCount: new Set(next.filter((item) => item.enabled && item.keyCount > 0).flatMap((item) => item.selectedModels)).size } : current);
      setToast('Provider removed'); if (pathname.includes(provider.id)) navigate(pathname.startsWith('/api-keys/') ? '/api-keys' : pathname.startsWith('/models/') ? '/models' : '/provider');
    } catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not remove provider'); }
  }
  async function testProvider(provider: Provider) {
    try { const result = await api<{ message: string; durationMs: number }>(`/api/providers/${provider.id}/test`, { method: 'POST' }); setToast(`${result.message} · ${result.durationMs} ms`); }
    catch (cause) { setToast(cause instanceof Error ? cause.message : 'Connection test failed'); }
  }
  async function copy(text: string, label = 'Copied to clipboard') {
    try { await navigator.clipboard.writeText(text); setCopied(true); setToast(label); window.setTimeout(() => setCopied(false), 1800); }
    catch { setToast('Clipboard access is not available in this browser'); }
  }
  function linkClick(path: string) { return (event: React.MouseEvent<HTMLAnchorElement>) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate(path); }; }

  if (page === 'Images') return <ImagesPage navigate={navigate} />;
  return <div className="app-shell">
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
      <a href="/" className="brand brand-link" onClick={linkClick('/')}><span className="brand-mark"><Route size={20} strokeWidth={2.4} /></span><span>multi<span className="brand-light">router</span></span><span className="brand-beta">BETA</span></a>
      <div className="workspace-label">Workspace</div>
      <div className="workspace-card"><div className="workspace-avatar">L</div><div className="workspace-copy"><strong>Local gateway</strong><span>Personal workspace</span></div><ChevronDown size={15} /></div>
      <div className="workspace-label nav-caption">Routes and tools</div>
      <nav className="main-nav">{navItems.map(({ label, icon: Icon }) => <a key={label} href={pagePaths[label]} className={`nav-link ${page === label || (label === 'Models' && page === 'Model detail') || (label === 'API keys' && page === 'API key detail') ? 'active' : ''}`} onClick={linkClick(pagePaths[label])}><Icon size={18} strokeWidth={1.8} /><span>{label}</span>{label === 'Providers' && providers.length > 0 && <span className="nav-count">{providers.length}</span>}</a>)}</nav>
      <div className="sidebar-bottom">
        <div className="local-card"><div className="local-head"><span className="live-dot" />On this device</div><p>Your keys stay on this device. Nothing is sent to Multi-Router.</p><div className="local-line"><LockKeyhole size={13} /> Private by design</div></div>
        <a className="nav-link help-link" href="/api-access" onClick={linkClick('/api-access')}><CircleHelp size={17} /><span>Quick start guide</span><ArrowUpRight size={14} /></a>
        <div className="user-profile"><div className="profile-avatar">Y</div><div className="profile-copy"><strong>Your workspace</strong><span>Running on this device</span></div><Ellipsis size={18} /></div>
      </div>
    </aside>
    {mobileNav && <button className="mobile-scrim" aria-label="Close navigation" onClick={() => setMobileNav(false)} />}
    <main className="main-area">
      <header className="topbar"><button className="mobile-menu icon-button" aria-label="Open menu" onClick={() => setMobileNav(true)}><Menu size={19} /></button><div className="breadcrumbs"><span>Workspace</span><span className="crumb-sep">/</span><strong>{page === 'Model detail' || page === 'API key detail' ? detailProvider?.name || 'Provider' : page}</strong></div><div className="topbar-right"><div className="connection-state"><span className={`live-dot ${error ? 'offline' : ''}`} />{error ? 'Gateway offline' : !status ? 'Connecting…' : status.ready ? 'Gateway online' : 'No routes configured'}</div><button className="icon-button" aria-label="Refresh" onClick={() => void refresh()}><RefreshCw size={16} /></button><button className="top-avatar">Y</button></div></header>
      <div className="content-wrap">
        {error && <div className="notice notice-error"><TriangleAlert size={16} /><span>{error} Check that the API server is running.</span><button onClick={() => void refresh()}>Retry</button></div>}
        {page === 'Overview' && <Overview providers={providers} activity={activity} status={status} gatewayUrl={gatewayUrl} navigate={navigate} onAdd={openAdd} onCopy={copy} loading={loading} />}
        {page === 'Providers' && <ProvidersPage providers={filteredProviders} allProviders={providers} query={search} setQuery={setSearch} onAdd={openAdd} onOpen={(provider) => navigate(`/models/${provider.id}`)} onToggle={toggleProvider} onRemove={removeProvider} onMove={moveProvider} loading={loading} />}
        {page === 'API keys' && <ApiKeysPage providers={filteredProviders} query={search} setQuery={setSearch} onOpen={(provider) => navigate(`/api-keys/${provider.id}`)} loading={loading} />}
        {page === 'API key detail' && detailProvider && <ApiKeysDetail key={detailProvider.id} provider={detailProvider} onBack={() => navigate('/api-keys')} onUpdate={updateProviderState} onTest={() => void testProvider(detailProvider)} onEdit={() => openEdit(detailProvider)} onBrowseModels={() => navigate(`/models/${detailProvider.id}`)} onToast={setToast} />}
        {page === 'Models' && <ModelsPage providers={filteredProviders} query={search} setQuery={setSearch} onOpen={(provider) => navigate(`/models/${provider.id}`)} onAdd={openAdd} loading={loading} />}
        {page === 'Model detail' && detailProvider && <ProviderModels key={detailProvider.id} provider={detailProvider} allProviders={providers} onBack={() => navigate('/models')} onEdit={() => openEdit(detailProvider)} onManageKeys={() => navigate(`/api-keys/${detailProvider.id}`)} onUpdate={updateProviderState} onToast={setToast} />}
        {(page === 'Model detail' || page === 'API key detail') && !detailProvider && !loading && <div className="not-found panel"><div className="empty-icon"><Route size={19} /></div><h2>Provider not found</h2><p>This provider may have been removed or the link is incorrect.</p><button className="button button-secondary" onClick={() => navigate(page === 'API key detail' ? '/api-keys' : '/models')}>Back to {page === 'API key detail' ? 'API keys' : 'models'}</button></div>}
        {page === 'API access' && <ApiAccess gatewayUrl={gatewayUrl} providers={providers} onCopy={copy} copied={copied} navigate={navigate} />}
        {page === 'Reports' && <ReportsPage />}
        {page === 'Chat' && <ChatPage />}
        {page === 'Library' && <LibraryPage navigate={navigate} />}
        {page === 'Activity' && <ActivityPage activity={activity} />}
      </div>
    </main>
    {modal && <ProviderModal draft={draft} setDraft={setDraft} saving={saving} onClose={() => setModal(false)} onSave={saveProvider} provider={providers.find((item) => item.id === draft.id)} />}
    {toast && <div className="toast"><CheckCircle2 size={17} />{toast}</div>}
  </div>;
}

function PageHeading({ title, subtitle, action }: { eyebrow: string; title: string; subtitle: string; action?: React.ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div>{action}</div>;
}
function Overview({ providers, activity, status, gatewayUrl, navigate, onAdd, onCopy, loading }: {
  providers: Provider[]; activity: Activity[]; status: Status | null; gatewayUrl: string; navigate: (path: string) => void;
  onAdd: () => void; onCopy: (text: string, label?: string) => void; loading: boolean;
}) {
  const ready = providers.filter((provider) => provider.enabled && provider.keyCount > 0 && provider.selectedModels.length > 0);
  const completedRequests = groupRequests(activity);
  const successRate = completedRequests.length ? Math.round((completedRequests.filter((request) => request.result === 'success').length / completedRequests.length) * 100) : null;
  return <>
    <PageHeading eyebrow="YOUR AI CONTROL PLANE" title="Good things, routed." subtitle="One endpoint. All your AI providers. Zero key juggling." action={<button className="button button-primary" onClick={onAdd}><Plus size={17} /> Connect provider</button>} />
    <section className="welcome-banner relay-hero">
      <div className="relay-hero-copy">
        <div className="relay-signal-row"><span className={`relay-signal-dot ${status?.ready ? 'is-live' : ''}`} />{status?.ready ? `${status.activeCount} active route${status.activeCount === 1 ? '' : 's'}` : 'Your local gateway is standing by'}</div>
        <h2>One address.<br />Every route in reach.</h2>
        <p>{status?.ready ? 'Send requests to one local endpoint. Multi-Router handles provider and key failover on this device.' : 'Connect a provider, pick the models you need, and keep the rest of your setup on this device.'}</p>
        <div className="relay-hero-endpoint"><span>API base</span><code>{gatewayUrl}</code><button onClick={() => onCopy(gatewayUrl, 'Gateway URL copied')} aria-label="Copy gateway base URL"><Copy size={15} /></button></div>
        <button className="banner-link" onClick={() => navigate(providers.length ? '/models' : '/provider')}>{providers.length ? 'Configure models' : 'Connect a provider'}<ArrowRight size={15} /></button>
      </div>
      <div className="relay-network" aria-hidden="true">
        <svg viewBox="0 0 420 230" preserveAspectRatio="xMidYMid meet"><path d="M120 115H204C244 115 244 44 287 44H367M204 115H367M204 115C244 115 244 186 287 186H367"/><circle cx="204" cy="115" r="4"/><circle cx="287" cy="44" r="3"/><circle cx="287" cy="115" r="3"/><circle cx="287" cy="186" r="3"/></svg>
        <div className="relay-network-core"><Route size={20} /><span>Local gateway</span><code>127.0.0.1</code></div>
        {[0, 1, 2].map((index) => { const provider = providers[index]; return <div className={`relay-provider-node relay-provider-node-${index} ${provider ? '' : 'relay-provider-node-empty'}`} key={provider?.id ?? `empty-${index}`}><span className="relay-node-mark">{provider ? initials(provider.name) : <span />}</span><span>{provider?.name ?? (index === 0 && !providers.length ? 'Your provider' : 'Route slot')}</span></div>; })}
        <div className="relay-network-caption"><span /> Requests stay on this device until routed</div>
      </div>
    </section>
    <div className="stat-grid">
      <StatCard icon={Route} label="Ready providers" value={String(status?.activeCount ?? ready.length).padStart(2, '0')} note="Configured routes (upstream health shown per provider)" tone="violet" />
      <StatCard icon={KeyRound} label="API keys" value={String(status?.keyCount ?? providers.reduce((total, item) => total + item.keyCount, 0)).padStart(2, '0')} note="Stored locally on device" tone="amber" />
      <StatCard icon={Command} label="Selected models" value={String(status?.modelCount ?? new Set(ready.filter((item) => item.keyCount > 0).flatMap((item) => item.selectedModels)).size).padStart(2, '0')} note="Only selected models are exposed" tone="blue" />
      <StatCard icon={Gauge} label="Request success" value={successRate === null ? '—' : `${successRate}%`} note={completedRequests.length ? `Last ${completedRequests.length} gateway requests` : 'Waiting for first request'} tone="green" />
    </div>
    <div className="section-heading"><div><h2>Connected providers</h2><p>Manage provider credentials and model access in their dedicated pages</p></div><button className="text-button" onClick={() => navigate('/provider')}>View all <ArrowRight size={15} /></button></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading your workspace…</div> : providers.length === 0 ? <EmptyProviders onAdd={onAdd} /> : <div className="provider-grid">{providers.slice(0, 4).map((provider) => <ProviderCard key={provider.id} provider={provider} onOpen={() => navigate(`/models/${provider.id}`)} />)}</div>}
    <div className="bottom-grid"><div className="panel recent-panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Latest requests through your gateway</p></div><button className="icon-button" aria-label="View all activity" onClick={() => navigate('/activity')}><ArrowUpRight size={16} /></button></div>{activity.length === 0 ? <div className="empty-activity"><div className="empty-icon"><ActivityIcon size={18} /></div><div><strong>No activity just yet</strong><span>Requests will show here after they start flowing.</span></div></div> : completedRequests.slice(0, 4).map((request) => <ActivityRow key={request.requestId} request={request} />)}</div>
      <div className="panel endpoint-panel"><div className="panel-heading"><div><h2>Your API endpoint</h2><p>Use this URL in any OpenAI-compatible client</p></div><div className="endpoint-icon"><Code2 size={17} /></div></div><div className="endpoint-box"><span>{gatewayUrl}</span><button onClick={() => onCopy(gatewayUrl, 'Gateway URL copied')} aria-label="Copy gateway URL"><Copy size={15} /></button></div><div className="endpoint-foot"><span><span className="live-dot" /> Ready to receive requests</span><button className="text-button text-button-small" onClick={() => navigate('/api-access')}>Setup guide <ArrowRight size={13} /></button></div></div></div>
  </>;
}
function StatCard({ icon: Icon, label, value, note, tone }: { icon: typeof Route; label: string; value: string; note: string; tone: string }) {
  return <div className="stat-card"><div className={`stat-icon ${tone}`}><Icon size={17} /></div><div className="stat-label">{label}</div><div className="stat-value">{value}</div><div className="stat-note">{note}</div></div>;
}
function EmptyProviders({ onAdd }: { onAdd: () => void }) {
  return <div className="empty-state"><div className="empty-illustration"><div className="empty-circle"><Route size={26} /></div><div className="empty-spark spark-a">✦</div><div className="empty-spark spark-b">✳</div></div><h3>Nothing connected. Yet.</h3><p>Add a provider with its name and base URL. Then manage credentials in API keys and model access in Models.</p><button className="button button-secondary" onClick={onAdd}><Plus size={16} /> Connect your first provider</button><div className="security-note"><LockKeyhole size={13} /> Your API keys stay local on this device</div></div>;
}
function ProviderCard({ provider, onOpen }: { provider: Provider; onOpen: () => void }) {
  return <button className={`provider-card provider-card-button ${!provider.enabled ? 'provider-disabled' : ''}`} onClick={onOpen}><div className="provider-top"><div className="provider-logo">{initials(provider.name)}</div><div className="provider-title"><strong>{provider.name}</strong><span>{shortUrl(provider.baseUrl)}</span></div><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Enabled' : 'Paused'}</span></div><div className="provider-model"><span>Models selected</span><strong>{provider.selectedModels.length ? `${provider.selectedModels.length} model${provider.selectedModels.length === 1 ? '' : 's'} enabled` : 'No models selected yet'}</strong></div><div className="provider-divider" /><div className="provider-footer"><span className="key-count"><Route size={14} />{provider.enabled && provider.keyCount && provider.selectedModels.length ? 'Configured route' : provider.enabled ? 'Setup incomplete' : 'Paused'}</span><span className={`provider-health provider-health-${provider.health?.state ?? 'unknown'}`} title={provider.health?.lastError ?? 'Health is updated by tests and gateway requests'}><i />{provider.health?.state ?? 'Health unknown'}</span><span className="provider-open-link">Browse models <ArrowRight size={13} /></span></div></button>;
}
function ProvidersPage({ providers, allProviders, query, setQuery, onAdd, onOpen, onToggle, onRemove, onMove, loading }: {
  providers: Provider[]; allProviders: Provider[]; query: string; setQuery: (value: string) => void; onAdd: () => void; onOpen: (provider: Provider) => void;
  onToggle: (provider: Provider) => void; onRemove: (provider: Provider) => void; onMove: (provider: Provider, delta: number) => void; loading: boolean;
}) {
  return <><PageHeading eyebrow="ROUTING CONFIGURATION" title="Providers" subtitle="Add upstream APIs with just a name and base URL. Keys and model access have their own pages." action={<button className="button button-primary" onClick={onAdd}><Plus size={17} /> Add provider</button>} />
    <div className="providers-toolbar"><div className="search-wrap"><Search size={16} /><input placeholder="Search providers or model IDs…" value={query} onChange={(event) => setQuery(event.target.value)} /></div><div className="toolbar-status"><span className="live-dot" />{providers.filter((provider) => provider.enabled).length} enabled</div></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading providers…</div> : providers.length === 0 ? <EmptyProviders onAdd={onAdd} /> : <div className="provider-list">{providers.map((provider) => { const index = allProviders.findIndex((item) => item.id === provider.id); return <div className="provider-row provider-row-clickable" key={provider.id} onClick={() => onOpen(provider)}><div className="provider-logo">{initials(provider.name)}</div><div className="provider-row-main"><div className="provider-row-title"><strong>{provider.name}</strong><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Enabled' : 'Paused'}</span></div><span className="provider-url">{provider.baseUrl}</span><div className="provider-row-meta"><span><Route size={13} /> Fallback priority {index + 1} · first route tried first</span></div></div><div className="provider-priority-controls" onClick={(event) => event.stopPropagation()}><button className="icon-button" aria-label={`Move ${provider.name} higher priority`} disabled={index === 0} onClick={() => onMove(provider, -1)}><ArrowUp size={16} /></button><button className="icon-button" aria-label={`Move ${provider.name} lower priority`} disabled={index === allProviders.length - 1} onClick={() => onMove(provider, 1)}><ArrowDown size={16} /></button></div><button className={`toggle ${provider.enabled ? 'toggle-on' : ''}`} onClick={(event) => { event.stopPropagation(); onToggle(provider); }} aria-label={provider.enabled ? 'Pause provider' : 'Enable provider'}><span /></button><div className="row-menu"><button className="icon-button" aria-label={`Open ${provider.name}`} onClick={(event) => { event.stopPropagation(); onOpen(provider); }}><Settings2 size={16} /></button><button className="icon-button danger-hover" aria-label={`Remove ${provider.name}`} onClick={(event) => { event.stopPropagation(); onRemove(provider); }}><Trash2 size={16} /></button></div></div>; })}</div>}
    <div className="info-strip"><ShieldCheck size={17} /><div><strong>Your credentials remain yours.</strong><span>Keys are stored in a private local file with restricted permissions and are never displayed again.</span></div><LockKeyhole size={16} className="info-lock" /></div>
  </>;
}
function ModelsPage({ providers, query, setQuery, onOpen, onAdd, loading }: {
  providers: Provider[]; query: string; setQuery: (value: string) => void; onOpen: (provider: Provider) => void; onAdd: () => void; loading: boolean;
}) {
  return <><PageHeading eyebrow="MODEL CATALOG" title="Models" subtitle="Choose a provider to browse its model catalog and control what appears in your unified API." action={<button className="button button-secondary" onClick={onAdd}><Plus size={16} /> Add provider</button>} />
    <div className="models-intro panel"><div className="models-intro-icon"><Boxes size={19} /></div><div><strong>Only models you select are exposed</strong><span>Open a provider, load its available models, then tick the ones you want clients to see at <code>/v1/models</code>.</span></div><span className="models-total">{new Set(providers.flatMap((provider) => provider.selectedModels)).size} enabled</span></div>
    <div className="providers-toolbar"><div className="search-wrap"><Search size={16} /><input placeholder="Find a provider…" value={query} onChange={(event) => setQuery(event.target.value)} /></div><div className="toolbar-status">{providers.length} provider{providers.length === 1 ? '' : 's'}</div></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading providers…</div> : providers.length === 0 ? <EmptyProviders onAdd={onAdd} /> : <div className="model-provider-grid">{providers.map((provider) => <button key={provider.id} className="model-provider-card" onClick={() => onOpen(provider)}><div className="model-provider-top"><div className="provider-logo">{initials(provider.name)}</div><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Enabled' : 'Paused'}</span></div><h3>{provider.name}</h3><span className="provider-url">{shortUrl(provider.baseUrl)}</span><span className="model-provider-alias">Gateway namespace · {provider.modelAlias}</span><div className="model-provider-stats"><span><Boxes size={14} />{provider.selectedModels.length} selected model{provider.selectedModels.length === 1 ? '' : 's'}</span></div><div className="provider-divider" /><span className="model-card-link">Browse models <ArrowRight size={14} /></span></button>)}</div>}
  </>;
}

function ApiKeysPage({ providers, query, setQuery, onOpen, loading }: {
  providers: Provider[]; query: string; setQuery: (value: string) => void; onOpen: (provider: Provider) => void; loading: boolean;
}) {
  return <><PageHeading eyebrow="CREDENTIALS" title="API keys" subtitle="Choose a provider to view, add, or remove its API keys." />
    <div className="providers-toolbar"><div className="search-wrap"><Search size={16} /><input placeholder="Search providers…" value={query} onChange={(event) => setQuery(event.target.value)} /></div><div className="toolbar-status">{providers.length} provider{providers.length === 1 ? '' : 's'}</div></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading providers…</div> : providers.length === 0 ? <div className="empty-state"><div className="empty-icon"><KeyRound size={19} /></div><h3>No providers yet</h3><p>Add a provider first. Then come back here to manage its keys.</p></div> : <div className="model-provider-grid">{providers.map((provider) => <button key={provider.id} className="model-provider-card" onClick={() => onOpen(provider)}><div className="model-provider-top"><div className="provider-logo">{initials(provider.name)}</div><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Enabled' : 'Paused'}</span></div><h3>{provider.name}</h3><span className="provider-url">{shortUrl(provider.baseUrl)}</span><div className="key-page-count"><KeyRound size={15} /><strong>{provider.keyCount}</strong><span>saved API key{provider.keyCount === 1 ? '' : 's'}</span></div><div className="provider-divider" /><span className="model-card-link">Manage API keys <ArrowRight size={14} /></span></button>)}</div>}
  </>;
}

function ApiKeysDetail({ provider, onBack, onUpdate, onToast, onTest, onEdit, onBrowseModels }: {
  provider: Provider; onBack: () => void; onUpdate: (provider: Provider) => void; onToast: (message: string) => void;
  onTest: () => void; onEdit: () => void; onBrowseModels: () => void;
}) {
  const [keysInput, setKeysInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testingKey, setTestingKey] = useState<number | null>(null);
  const [keyResults, setKeyResults] = useState<Record<number, { ok: boolean; message: string; durationMs: number }>>({});
  async function addKeys(event: React.FormEvent) {
    event.preventDefault();
    const keys = keysInput.split(/[\n,]/).map((key) => key.trim()).filter(Boolean);
    if (!keys.length) { onToast('Paste at least one API key'); return; }
    setSaving(true);
    try {
      const result = await api<{ provider: Provider }>(`/api/providers/${provider.id}/keys`, { method: 'POST', body: JSON.stringify({ keys }) });
      onUpdate(result.provider); setKeysInput(''); onToast(`${keys.length} API key${keys.length === 1 ? '' : 's'} saved`);
    } catch (cause) { onToast(cause instanceof Error ? cause.message : 'Could not save API keys'); }
    finally { setSaving(false); }
  }
  async function removeKey(index: number) {
    if (!window.confirm(`Remove API key slot ${index + 1}?`)) return;
    try {
      const result = await api<{ provider: Provider }>(`/api/providers/${provider.id}/keys/${index}`, { method: 'DELETE' });
      onUpdate(result.provider); setKeyResults({}); onToast('API key removed');
    } catch (cause) { onToast(cause instanceof Error ? cause.message : 'Could not remove key'); }
  }
  async function testKey(index: number) {
    setTestingKey(index);
    try {
      const result = await api<{ ok: boolean; message: string; durationMs: number }>(`/api/providers/${provider.id}/keys/${index}/test`, { method: 'POST' });
      setKeyResults((current) => ({ ...current, [index]: result }));
    } catch (cause) { setKeyResults((current) => ({ ...current, [index]: { ok: false, message: cause instanceof Error ? cause.message : 'Test failed', durationMs: 0 } })); }
    finally { setTestingKey(null); }
  }
  async function moveKey(index: number, delta: number) {
    const to = index + delta;
    if (to < 0 || to >= provider.keyCount) return;
    const order = Array.from({ length: provider.keyCount }, (_, item) => item);
    [order[index], order[to]] = [order[to], order[index]];
    try {
      const result = await api<{ provider: Provider }>(`/api/providers/${provider.id}/keys/order`, { method: 'PUT', body: JSON.stringify({ order }) });
      onUpdate(result.provider); setKeyResults({}); onToast('Key fallback order updated');
    } catch (cause) { onToast(cause instanceof Error ? cause.message : 'Could not reorder keys'); }
  }
  return <>
    <button className="back-link" onClick={onBack}><ArrowLeft size={15} /> Back to API key providers</button>
    <PageHeading eyebrow="PROVIDER CREDENTIALS" title={provider.name} subtitle={provider.baseUrl} action={<div className="detail-heading-actions"><button className="button button-secondary" onClick={onTest}><Zap size={15} /> Test route</button><button className="button button-primary" onClick={onEdit}><Settings2 size={15} /> Provider settings</button></div>} />
    <section className="panel api-keys-detail-panel"><div className="api-keys-heading"><div className="endpoint-icon"><KeyRound size={18} /></div><div><h2>Keys for {provider.name}</h2><p>Add as many keys as you need. The gateway tries them in order when a request fails.</p></div><span className="key-count-pill">{provider.keyCount} saved</span></div>
      {provider.keyHints.length ? <div className="saved-key-list keys-detail-list">{provider.keyHints.map((hint, index) => <div className="saved-key-row key-managed-row" key={`${provider.id}-${index}`}><div className="key-row-icon"><KeyRound size={14} /></div><span className="key-slot-label">{hint}</span><small className="key-order-label">{index === (provider.preferredKeyIndex ?? 0) ? provider.preferredKeyIndex === null ? 'Start · configured' : 'Start · last success' : `Next #${((index - (provider.preferredKeyIndex ?? 0) + provider.keyCount) % provider.keyCount) + 1}`}</small>{keyResults[index] && <span className={`key-test-result ${keyResults[index].ok ? 'test-ok' : 'test-failed'}`} title={keyResults[index].message}>{keyResults[index].ok ? 'Working' : 'Failed'} · {keyResults[index].durationMs}ms</span>}<div className="key-row-actions"><button className="key-test-button" disabled={testingKey === index} onClick={() => void testKey(index)}>{testingKey === index ? <LoaderCircle size={14} className="spin" /> : <Zap size={14} />}{testingKey === index ? 'Testing' : 'Test'}</button><button className="icon-button" aria-label={`Move ${hint} earlier`} disabled={index === 0} onClick={() => void moveKey(index, -1)}><ArrowUp size={15} /></button><button className="icon-button" aria-label={`Move ${hint} later`} disabled={index === provider.keyCount - 1} onClick={() => void moveKey(index, 1)}><ArrowDown size={15} /></button><button className="icon-button danger-hover" aria-label={`Remove ${hint}`} onClick={() => void removeKey(index)}><Trash2 size={14} /></button></div></div>)}</div> : <div className="no-keys-note keys-empty-note"><LockKeyhole size={15} /><span>No API keys saved for this provider yet. Add one below to load its available models.</span></div>}
      <form className="add-key-form api-keys-add-form" onSubmit={addKeys}><label className="field-label">Add API keys <span>Paste one or more keys, one per line or comma-separated.</span><textarea rows={4} value={keysInput} onChange={(event) => setKeysInput(event.target.value)} placeholder={'sk-…\nsk-…'} /></label><div className="keys-form-footer"><span><LockKeyhole size={13} /> Stored locally. Keys are never shown again after saving.</span><button className="button button-primary" disabled={saving}>{saving ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}{saving ? 'Saving…' : 'Save keys'}</button></div></form>
      {provider.keyCount > 0 && <div className="keys-next-step"><span>Keys are ready. Choose which models to expose.</span><button className="text-button" onClick={onBrowseModels}>Go to model selection <ArrowRight size={14} /></button></div>}
    </section>
  </>;
}

function ProviderModels({ provider, allProviders, onBack, onEdit, onUpdate, onToast, onManageKeys }: {
  provider: Provider; allProviders: Provider[]; onBack: () => void; onEdit: () => void; onUpdate: (provider: Provider) => void;
  onToast: (message: string) => void; onManageKeys: () => void;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>(provider.selectedModels);
  const [chatModels, setChatModels] = useState<string[]>(provider.chatModels);
  const [imageModels, setImageModels] = useState<string[]>(provider.imageModels);
  const [modelAliases, setModelAliases] = useState<Record<string, string>>(provider.modelAliases ?? {});
  const [modelSearch, setModelSearch] = useState('');
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(400);
  const [modelRowHeight, setModelRowHeight] = useState(window.innerWidth <= 680 ? MODEL_ROW_HEIGHT_MOBILE : MODEL_ROW_HEIGHT_DESKTOP);
  const modelListRef = useRef<HTMLDivElement>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [savingModels, setSavingModels] = useState(false);
  const [modelError, setModelError] = useState('');
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const savedAliases = provider.modelAliases ?? {};
  const aliasKeys = Object.keys(modelAliases);
  const dirtyAliases = aliasKeys.length !== Object.keys(savedAliases).length || aliasKeys.some((model) => modelAliases[model] !== savedAliases[model]);
  const dirty = dirtyAliases || selected.length !== provider.selectedModels.length || selected.some((model) => !provider.selectedModels.includes(model)) || chatModels.length !== provider.chatModels.length || chatModels.some((model) => !provider.chatModels.includes(model)) || imageModels.length !== provider.imageModels.length || imageModels.some((model) => !provider.imageModels.includes(model));
  const matchingModels = models.filter((model) => model.toLowerCase().includes(modelSearch.toLowerCase()));
  const visibleModels = matchingModels.filter((model) => modelFilter === 'all' || (modelFilter === 'selected' ? selected.includes(model) : !selected.includes(model)));
  const selectedVisible = visibleModels.filter((model) => selected.includes(model)).length;
  const startIndex = Math.min(visibleModels.length, Math.max(0, Math.floor(listScrollTop / modelRowHeight) - 4));
  const endIndex = Math.min(visibleModels.length, Math.ceil((listScrollTop + listViewportHeight) / modelRowHeight) + 4);
  const renderedModels = visibleModels.slice(startIndex, endIndex);

  const loadModels = useCallback(async (force = false) => {
    if (!provider.keyCount) { setModelError('Add an API key first. API key management is on its own page.'); return; }
    setLoadingModels(true); setModelError('');
    try {
      const result = await api<{ models: string[]; fetchedAt: string | null; cached: boolean }>(`/api/providers/${provider.id}/models${force ? '?refresh=1' : ''}`);
      setModels(result.models); setFetchedAt(result.fetchedAt);
      setListScrollTop(0); modelListRef.current?.scrollTo({ top: 0 });
      setSelected((current) => current.filter((model) => result.models.includes(model)));
      setChatModels((current) => current.filter((model) => result.models.includes(model)));
      setImageModels((current) => current.filter((model) => result.models.includes(model)));
      setModelAliases((current) => Object.fromEntries(Object.entries(current).filter(([model]) => result.models.includes(model))));
    } catch (cause) { setModelError(cause instanceof Error ? cause.message : 'Could not load models.'); }
    finally { setLoadingModels(false); }
  }, [provider.id, provider.keyCount, provider.baseUrl, provider.selectedModels]);
  useEffect(() => { setSelected(provider.selectedModels); setChatModels(provider.chatModels); setImageModels(provider.imageModels); setModelAliases(provider.modelAliases ?? {}); setModels([]); setModelError(''); setFetchedAt(null); setListScrollTop(0); }, [provider.id, provider.baseUrl]);
  useEffect(() => { if (provider.keyCount) void loadModels(); }, [provider.id, provider.keyCount, provider.baseUrl]);
  useEffect(() => {
    const updateRowHeight = () => setModelRowHeight(window.innerWidth <= 680 ? MODEL_ROW_HEIGHT_MOBILE : MODEL_ROW_HEIGHT_DESKTOP);
    window.addEventListener('resize', updateRowHeight);
    return () => window.removeEventListener('resize', updateRowHeight);
  }, []);
  useEffect(() => {
    setListScrollTop(0); modelListRef.current?.scrollTo({ top: 0 });
  }, [modelSearch, modelFilter]);
  useEffect(() => {
    const node = modelListRef.current;
    if (!node) return;
    const measure = () => setListViewportHeight(node.clientHeight || 400);
    measure();
    if (typeof ResizeObserver === 'undefined') { window.addEventListener('resize', measure); return () => window.removeEventListener('resize', measure); }
    const observer = new ResizeObserver(measure); observer.observe(node);
    return () => observer.disconnect();
  }, [models.length]);

  async function saveSelection() {
    setSavingModels(true);
    try {
      const result = await api<{ provider: Provider }>(`/api/providers/${provider.id}`, { method: 'PUT', body: JSON.stringify({ selectedModels: selected, chatModels: chatModels.filter((model) => selected.includes(model)), imageModels: imageModels.filter((model) => selected.includes(model)), modelAliases: Object.fromEntries(Object.entries(modelAliases).filter(([model, alias]) => selected.includes(model) && alias.trim())) }) });
      onUpdate(result.provider); onToast(`Saved ${selected.length} models · ${chatModels.filter((model) => selected.includes(model)).length} chat · ${imageModels.filter((model) => selected.includes(model)).length} image routes`);
    } catch (cause) { onToast(cause instanceof Error ? cause.message : 'Could not save model selection'); }
    finally { setSavingModels(false); }
  }
  function toggleModel(model: string) {
    if (selected.includes(model)) {
      setSelected((current) => current.filter((item) => item !== model));
      setChatModels((current) => current.filter((item) => item !== model));
      setImageModels((current) => current.filter((item) => item !== model));
      setModelAliases((current) => { const next = { ...current }; delete next[model]; return next; });
    } else {
      setSelected((current) => [...current, model]);
      setChatModels((current) => [...new Set([...current, model])]);
    }
  }
  function toggleChatModel(model: string) { setChatModels((current) => current.includes(model) ? current.filter((item) => item !== model) : [...current, model]); }
  function toggleImageModel(model: string) { setImageModels((current) => current.includes(model) ? current.filter((item) => item !== model) : [...current, model]); }
  async function copyModelId(model: string, label: string) {
    try { await navigator.clipboard.writeText(model); onToast(`${label} copied`); }
    catch { onToast('Clipboard access is unavailable in this browser'); }
  }
  function renameModelGatewayId(model: string) {
    const defaultId = exposedModelId(model, provider, allProviders, selected);
    const currentId = modelAliases[model] ?? defaultId;
    const entered = window.prompt('Choose any non-empty gateway ID; hyphens and long IDs are supported. Leave blank to restore the default. The upstream model ID stays unchanged.', currentId);
    if (entered === null) return;
    const alias = entered.trim();
    if (!alias || alias === defaultId) {
      setModelAliases((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== model)));
    } else {
      setModelAliases((current) => Object.fromEntries([...Object.entries(current).filter(([id]) => id !== model), [model, alias]]));
    }
  }
  function toggleVisible() {
    if (selectedVisible === visibleModels.length) {
      setSelected((current) => current.filter((model) => !visibleModels.includes(model)));
      setChatModels((current) => current.filter((model) => !visibleModels.includes(model)));
      setImageModels((current) => current.filter((model) => !visibleModels.includes(model)));
      setModelAliases((current) => Object.fromEntries(Object.entries(current).filter(([model]) => !visibleModels.includes(model))));
    } else {
      setSelected((current) => [...new Set([...current, ...visibleModels])]);
      setChatModels((current) => [...new Set([...current, ...visibleModels])]);
    }
  }

  return <>
    <button className="back-link" onClick={onBack}><ArrowLeft size={15} /> Back to model providers</button>
    <PageHeading eyebrow="PROVIDER MODEL ACCESS" title={provider.name} subtitle={`${provider.baseUrl} · Gateway namespace ${provider.modelAlias}`} action={<button className="button button-primary" onClick={onEdit}><Settings2 size={15} /> Provider settings</button>} />
    {!provider.keyCount && <div className="notice notice-models"><KeyRound size={16} /><span>Add API keys on the separate API keys page before loading models.</span><button onClick={onManageKeys}>Manage keys</button></div>}
    <section className="panel model-manager-panel model-manager-full">
      <div className="detail-panel-heading"><div className="panel-heading"><div><h2>Available models</h2><p>Select models, set an optional gateway ID, then enable Chat and/or Image routes. Renaming never changes the provider’s upstream model ID.</p></div><button className="button button-secondary refresh-models" onClick={() => void loadModels(true)} disabled={loadingModels || !provider.keyCount}>{loadingModels ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}{loadingModels ? 'Loading…' : models.length ? 'Refresh catalog' : 'Load models'}</button></div></div>
      <div className="models-filter-row"><div className="search-wrap"><Search size={15} /><input aria-label="Search model IDs" placeholder="Search model IDs…" value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} /></div><span className="model-selected-count"><b>{selected.length}</b> selected</span></div>
      {fetchedAt && <div className="catalog-cache-note"><CheckCircle2 size={13} /> Catalog refreshed {new Date(fetchedAt).toLocaleString()}</div>}
      {modelError && <div className="model-error"><TriangleAlert size={15} /><span>{modelError}</span></div>}
      {!provider.keyCount ? <div className="models-empty"><div className="empty-icon"><KeyRound size={18} /></div><strong>API keys live on their own page</strong><span>Add a provider key first, then come back here to load models.</span><button className="button button-secondary" onClick={onManageKeys}>Go to API keys <ArrowRight size={14} /></button></div> : loadingModels && !models.length ? <div className="models-empty"><LoaderCircle size={19} className="spin" /><span>Fetching models from {provider.name}…</span></div> : models.length === 0 ? <div className="models-empty"><div className="empty-icon"><Boxes size={18} /></div><strong>No model catalog loaded</strong><span>Load the provider’s OpenAI-compatible /models catalog.</span></div> : <>
        <div className="model-filter-tabs" role="group" aria-label="Filter models"><button className={modelFilter === 'all' ? 'filter-active' : ''} onClick={() => setModelFilter('all')}>All <b>{matchingModels.length}</b></button><button className={modelFilter === 'selected' ? 'filter-active' : ''} onClick={() => setModelFilter('selected')}>Selected <b>{matchingModels.filter((model) => selected.includes(model)).length}</b></button><button className={modelFilter === 'unselected' ? 'filter-active' : ''} onClick={() => setModelFilter('unselected')}>Hidden <b>{matchingModels.filter((model) => !selected.includes(model)).length}</b></button></div>
        <div className="model-list-top"><label className="select-all"><input type="checkbox" checked={visibleModels.length > 0 && selectedVisible === visibleModels.length} onChange={toggleVisible} />Select all {visibleModels.length} filtered</label><span>{models.length} available</span></div>
        <div className="model-checkbox-list" ref={modelListRef} onScroll={(event) => setListScrollTop(event.currentTarget.scrollTop)}>
          <div className="virtual-spacer" style={{ height: startIndex * modelRowHeight }} />
          {renderedModels.map((model, index) => { const modelIndex = startIndex + index; const modelInputId = `model-${provider.id}-${modelIndex}`; const gatewayId = modelAliases[model] || exposedModelId(model, provider, allProviders, selected); return <div className={`model-checkbox-row ${selected.includes(model) ? 'model-checked' : ''}`} key={model}>
            <input id={modelInputId} type="checkbox" checked={selected.includes(model)} onChange={() => toggleModel(model)} />
            <label htmlFor={modelInputId} className="model-checkbox-select"><span className="model-checkbox-icon"><Boxes size={15} /></span><span className="model-checkbox-copy"><strong title={model}>{modelLeaf(model)}</strong><small title={`Gateway ID: ${gatewayId} · Upstream ID: ${model}`}>{selected.includes(model) ? `Gateway ID: ${gatewayId} · Upstream: ${model}` : 'Hidden from unified API'}</small></span></label>
            <div className="model-copy-actions"><button className="copy-model-button" title={`Copy gateway model ID ${gatewayId}`} aria-label={`Copy gateway model ID ${gatewayId}`} onClick={() => void copyModelId(gatewayId, 'Gateway model ID')}><Copy size={15} /></button><button className="copy-model-button rename-model-button" title={selected.includes(model) ? 'Rename gateway model ID' : 'Select this model before renaming its gateway ID'} aria-label={`Rename gateway model ID for ${model}`} disabled={!selected.includes(model)} onClick={() => renameModelGatewayId(model)}><Pencil size={14} /></button>{gatewayId !== model && <button className="copy-model-button copy-upstream-button" title={`Copy upstream model ID ${model}`} aria-label={`Copy upstream model ID ${model}`} onClick={() => void copyModelId(model, 'Upstream model ID')}><Code2 size={15} /></button>}</div>
            {selected.includes(model) && <><label className="model-capability-toggle chat-capability-toggle" title="Allow this model on /v1/chat/completions"><input type="checkbox" checked={chatModels.includes(model)} onChange={() => toggleChatModel(model)} /><MessageSquareText size={14} /><span>Chat</span></label><label className="model-capability-toggle" title="Allow this model on /v1/images/generations"><input type="checkbox" checked={imageModels.includes(model)} onChange={() => toggleImageModel(model)} /><ImageIcon size={14} /><span>Image</span></label></>}
            <span className={`model-access-badge ${selected.includes(model) ? 'is-included' : ''}`}>{selected.includes(model) ? 'Included' : 'Hidden'}</span>
          </div>; })}
          <div className="virtual-spacer" style={{ height: Math.max(0, (visibleModels.length - endIndex) * modelRowHeight) }} />
          {!visibleModels.length && <div className="no-search-results">No model IDs match these filters.</div>}
        </div>
        <div className="model-savebar"><span>{dirty ? 'Unsaved model or gateway ID changes' : 'Model settings are up to date'}</span><button className="button button-primary" onClick={() => void saveSelection()} disabled={!dirty || savingModels}>{savingModels ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}{savingModels ? 'Saving…' : 'Save model changes'}</button></div>
      </>}
    </section>
  </>;
}

function ApiAccess({ gatewayUrl, providers, onCopy, copied, navigate }: { gatewayUrl: string; providers: Provider[]; onCopy: (text: string, label?: string) => void; copied: boolean; navigate: (path: string) => void }) {
  const [modelNames, setModelNames] = useState<string[]>([]);
  useEffect(() => {
    let active = true;
    void api<{ data: Array<{ id: string; capabilities?: string[] }> }>('/v1/models').then((result) => {
      if (active) setModelNames(result.data.filter((model) => model.capabilities?.includes('chat')).map((model) => model.id));
    }).catch(() => { if (active) setModelNames([]); });
    return () => { active = false; };
  }, []);
  const apiKeyPlaceholder = 'not-used';
  const code = `curl ${gatewayUrl}/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{
    "model": "${modelNames[0] || 'select-a-model-first'}",
    "messages": [{ "role": "user", "content": "Hello!" }]
  }'`;
  return <><PageHeading eyebrow="DEVELOPER QUICK START" title="One endpoint. Your whole stack." subtitle="Point any OpenAI-compatible SDK at your local gateway. The router handles the rest." />
    {!modelNames.length && <div className="notice notice-models"><Boxes size={16} /><span>No models are exposed yet. Select models from a provider first.</span><button onClick={() => navigate('/models')}>Choose models</button></div>}
    <div className="access-layout"><div className="access-main"><section className="panel access-panel"><div className="step-heading"><div className="step-number">01</div><div><h2>Set your base URL</h2><p>Replace your provider URL with this single gateway address.</p></div></div><div className="copy-field"><div className="copy-field-icon"><Radio size={17} /></div><code>{gatewayUrl}</code><button className="copy-button" onClick={() => onCopy(gatewayUrl, 'Base URL copied')}><Copy size={14} /> Copy</button></div><div className="hint-line"><span className="hint-dot" /> Selected model IDs are listed at <code>{gatewayUrl}/models</code></div></section>
      <section className="panel access-panel"><div className="step-heading"><div className="step-number">02</div><div><h2>Send your first request</h2><p>Use an exact model ID that you selected in Models.</p></div><button className="copy-icon" onClick={() => onCopy(code, 'Example copied')} title="Copy example"><Copy size={15} /></button></div><div className="code-window"><div className="code-head"><div className="window-dots"><i /><i /><i /></div><span>cURL example</span><button onClick={() => onCopy(code, 'Example copied')}><Copy size={13} />{copied ? 'Copied' : 'Copy'}</button></div><pre><code>{code}</code></pre></div><p className="code-note"><LockKeyhole size={13} /> No gateway token is required. Provider keys are selected by the local gateway.</p></section>
      <section className="panel access-panel sdk-panel"><div className="step-heading"><div className="step-number">03</div><div><h2>Use any OpenAI SDK</h2><p>Just change the base URL. Keep your app code.</p></div></div><div className="sdk-row"><div className="sdk-name"><div className="sdk-icon"><Terminal size={16} /></div><div><strong>Node.js</strong><span>openai package</span></div></div><code className="sdk-install">npm install openai</code></div><div className="sdk-snippet"><pre>{`import OpenAI from "openai";\n\nconst ai = new OpenAI({\n  baseURL: "${gatewayUrl}",\n  apiKey: "${apiKeyPlaceholder}"\n});\n\nconst response = await ai.chat.completions.create({\n  model: "${modelNames[0] || 'select-a-model-first'}",\n  messages: [{ role: "user", content: "Hello!" }]\n});`}</pre></div></section></div>
    <aside className="access-aside"><div className="aside-card aside-security"><div className="aside-icon"><ShieldCheck size={18} /></div><h3>Local-first by default</h3><p>Your dashboard and credentials run on your device in Termux. No cloud account. No data collection.</p><div className="aside-line"><Check size={14} /> Keys stay on this device</div><div className="aside-line"><Check size={14} /> Only selected models are public</div><div className="aside-line"><Check size={14} /> Fail over automatically</div></div><div className="aside-card"><div className="aside-mini-heading"><span className="live-dot" />Route summary</div><div className="routing-metric"><strong>{providers.filter((provider) => provider.enabled && provider.keyCount > 0 && provider.selectedModels.length > 0).length}</strong><span>ready routes</span></div><div className="routing-metric"><strong>{modelNames.length}</strong><span>public models</span></div><div className="routing-progress"><span style={{ width: `${Math.min(modelNames.length * 25, 100)}%` }} /></div><button className="aside-action" onClick={() => navigate('/models')}>Manage models <ArrowRight size={14} /></button></div><div className="aside-tip"><div><Sparkles size={15} />Routing note</div><p>Enable the same model ID from more than one provider to create an automatic failover route.</p></div></aside></div>
  </>;
}
function formatTokens(value: number | undefined) { return value === undefined ? '—' : new Intl.NumberFormat().format(value); }
function ReportsPage() {
  const [period, setPeriod] = useState<ReportPeriod>('day');
  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const loadSequence = useRef(0);
  const load = useCallback(async (offset = 0, append = false) => {
    const sequence = ++loadSequence.current;
    if (append) setLoadingMore(true); else { setLoading(true); setLoadingMore(false); }
    setError('');
    try {
      const result = await api<ReportData>(`/api/reports?period=${period}&limit=50&offset=${offset}`);
      if (sequence === loadSequence.current) setData((current) => append && current ? { ...result, records: [...current.records, ...result.records] } : result);
    } catch (cause) {
      if (sequence === loadSequence.current) setError(cause instanceof Error ? cause.message : 'Could not load local reports.');
    } finally {
      if (sequence === loadSequence.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [period]);
  useEffect(() => { setData(null); void load(); }, [load]);
  const summary = data?.summary;
  return <>
    <PageHeading eyebrow="LOCAL USAGE ANALYTICS" title="Reports" subtitle="Request outcomes and provider-reported token usage, stored on this device." action={<button className="button button-secondary" onClick={() => void load()} disabled={loading || loadingMore}><RefreshCw size={15} className={loading ? 'spin' : ''} /> Refresh</button>} />
    <div className="report-toolbar"><div className="report-periods" role="group" aria-label="Report time range">{([['day','24 hours'],['week','7 days'],['month','30 days'],['lifetime','Lifetime']] as const).map(([key,label]) => <button key={key} className={period === key ? 'selected' : ''} onClick={() => { if (period !== key) { loadSequence.current += 1; setPeriod(key); } }}>{label}</button>)}</div><span className="report-local-note"><ShieldCheck size={14} /> Prompts and responses are never included in these reports</span></div>
    {error && <div className="notice notice-error"><TriangleAlert size={15} /><span>{error}</span><button onClick={() => void load()}>Retry</button></div>}
    {loading && !data ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading local reports…</div> : <>
      <div className="report-stat-grid">
        <ReportStat icon={ActivityIcon} label="Gateway requests" value={formatTokens(summary?.requests)} note={`${summary?.successes ?? 0} successful · ${summary?.failures ?? 0} failed`} tone="violet" />
        <ReportStat icon={CheckCircle2} label="Successful" value={formatTokens(summary?.successes)} note={summary?.requests ? `${Math.round((summary.successes / summary.requests) * 100)}% success rate` : 'No calls in this range'} tone="green" />
        <ReportStat icon={Boxes} label="Input tokens" value={formatTokens(summary?.inputTokens)} note={`${formatTokens(summary?.usageRecords)} calls reported usage`} tone="blue" />
        <ReportStat icon={MessageSquareText} label="Output tokens" value={formatTokens(summary?.outputTokens)} note={`${formatTokens(summary?.unknownUsageRecords)} calls had no usage data`} tone="amber" />
        <ReportStat icon={ImageIcon} label="Image calls" value={formatTokens(summary?.imageRequests)} note="Image generation & edit requests" tone="blue" />
        <ReportStat icon={Clock3} label="Avg. duration" value={`${formatTokens(summary?.averageDurationMs)} ms`} note="Includes upstream retries" tone="slate" />
      </div>
      <div className="report-chart-grid">
        <ReportLineChart title={period === 'day' ? 'Requests by hour' : period === 'lifetime' ? 'Requests by month' : 'Requests by day'} series={data?.series ?? []} lines={[{key:'successes',label:'Success',color:'#34a878'},{key:'failures',label:'Failed',color:'#df776c'}]} />
        <ReportLineChart title="Token usage" series={data?.series ?? []} lines={[{key:'inputTokens',label:'Input',color:'#6d59c5'},{key:'outputTokens',label:'Output',color:'#4a9bd5'}]} />
      </div>
      <div className="report-breakdown-grid">
        <ReportBreakdown title="Providers" empty="No provider calls in this range" rows={data?.providers.map((row) => ({name:row.provider,requests:row.requests,successes:row.successes,failures:row.failures,inputTokens:row.inputTokens,outputTokens:row.outputTokens})) ?? []} />
        <ReportBreakdown title="Models" empty="No model calls in this range" rows={data?.models.map((row) => ({name:row.model,requests:row.requests,successes:row.successes,failures:row.failures,inputTokens:row.inputTokens,outputTokens:row.outputTokens})) ?? []} />
      </div>
      <section className="panel report-records-panel"><div className="report-section-heading"><div><h2>Request history</h2><p>{data?.total ?? 0} gateway request{data?.total === 1 ? '' : 's'} in this range · individual route attempts are expandable</p></div><span className="report-local-badge"><LockKeyhole size={13} /> Local only</span></div>
        {!data?.records.length ? <div className="report-empty"><div className="empty-icon"><BarChart3 size={18} /></div><strong>No requests recorded for this range</strong><span>Calls through /v1/chat/completions will appear here, including failures.</span></div> : <div className="report-record-list">{data.records.map((record) => <ReportRecordRow key={record.id} record={record} />)}</div>}
        {data?.hasMore && <button className="button button-secondary report-load-more" disabled={loadingMore} onClick={() => void load(data.records.length, true)}>{loadingMore ? <LoaderCircle size={15} className="spin" /> : <ArrowDown size={15} />}{loadingMore ? 'Loading…' : 'Load older requests'}</button>}
      </section>
      <div className="report-footnote"><ShieldCheck size={15} /><span>Token counts come from provider usage fields when available. Some upstreams omit usage, especially for streamed responses; those requests are marked as unknown rather than counted as zero.</span></div>
    </>}
  </>;
}
function ReportStat({ icon: Icon, label, value, note, tone }: {icon: typeof ActivityIcon;label:string;value:string;note:string;tone:string}) {
  return <div className="report-stat-card"><div className={`report-stat-icon ${tone}`}><Icon size={17}/></div><span>{label}</span><strong>{value}</strong><small>{note}</small></div>;
}
type ReportLine = {key:'successes'|'failures'|'inputTokens'|'outputTokens';label:string;color:string};
function ReportLineChart({title,series,lines}:{title:string;series:ReportData['series'];lines:ReportLine[]}) {
  const max=Math.max(1,...series.flatMap((point)=>lines.map((line)=>point[line.key])));
  const x=(index:number)=>series.length<2?400:32+(index/(series.length-1))*736;
  const y=(value:number)=>174-(value/max)*144;
  const labelIndexes=new Set(series.length<=6?series.map((_,i)=>i):[0,Math.floor((series.length-1)/4),Math.floor((series.length-1)/2),Math.floor((series.length-1)*3/4),series.length-1]);
  return <section className="panel report-chart-card"><div className="report-chart-heading"><h2>{title}</h2><div>{lines.map((line)=><span key={line.key}><i style={{background:line.color}}/>{line.label}</span>)}</div></div>{!series.length?<div className="chart-no-data">Waiting for requests</div>:<><svg className="report-chart-svg" viewBox="0 0 800 200" role="img" aria-label={title}>{[0,1,2,3].map((n)=><g key={n}><line x1="30" x2="775" y1={30+n*48} y2={30+n*48} stroke="#edf0f3"/><text x="4" y={34+n*48} fill="#9aa3ad" fontSize="10">{Math.round(max*(3-n)/3)}</text></g>)}{lines.map((line)=><polyline key={line.key} points={series.map((point,index)=>`${x(index)},${y(point[line.key])}`).join(' ')} fill="none" stroke={line.color} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round"/>)}{lines.flatMap((line)=>series.map((point,index)=><circle key={`${line.key}-${index}`} cx={x(index)} cy={y(point[line.key])} r="3" fill={line.color}/>))}</svg><div className="report-chart-labels">{series.map((point,index)=>labelIndexes.has(index)?<span key={point.key}>{point.label}</span>:<span key={point.key}/>)}</div></>}</section>;
}
type BreakdownRow={name:string;requests:number;successes:number;failures:number;inputTokens:number;outputTokens:number};
function ReportBreakdown({title,empty,rows}:{title:string;empty:string;rows:BreakdownRow[]}) {
  return <section className="panel report-breakdown"><div className="report-section-heading"><div><h2>{title}</h2><p>Most active in selected range</p></div></div>{rows.length?<div className="breakdown-list">{rows.map((row)=><div className="breakdown-row" key={row.name}><div><strong title={row.name}>{row.name}</strong><span>{row.successes} ok · {row.failures} failed</span></div><b>{row.requests} req</b><small>{formatTokens(row.inputTokens)} in / {formatTokens(row.outputTokens)} out</small></div>)}</div>:<div className="breakdown-empty">{empty}</div>}</section>;
}
function ReportRecordRow({record}:{record:RequestReport}) {
  return <details className="report-record"><summary><span className={`report-result ${record.result}`}>{record.result}</span><span className="report-record-model" title={record.model}>{record.model}</span><span className="report-record-task">{record.task==='image_editing'?'Edit':record.task==='image_generation'?'Image':'Chat'}</span><span className="report-record-provider">{record.provider ?? 'No route'}</span><span className="report-record-tokens">{record.task==='image_generation'||record.task==='image_editing'?`${record.imageCount??'—'} image${record.imageCount===1?'':'s'}`:`${formatTokens(record.inputTokens)} in · ${formatTokens(record.outputTokens)} out`}</span><span className="report-record-time">{new Date(record.at).toLocaleString()}</span><span className="report-record-duration">{record.durationMs} ms</span></summary><div className="report-record-details">{record.error&&<p className="report-error-text">{record.error}{record.status?` · HTTP ${record.status}`:''}</p>}{record.attempts.length?<div className="report-attempts">{record.attempts.map((attempt,index)=><div key={`${record.id}-${index}`}><span className={`report-result ${attempt.result}`}>{attempt.result}</span><strong>{attempt.provider}</strong><span>Key slot {attempt.keyIndex} · {attempt.detail}</span><small>{attempt.durationMs} ms</small></div>)}</div>:<p>No upstream route attempt (invalid model or missing route).</p>}<small>Request ID: {record.id}</small></div></details>;
}
type ChatModel={id:string;owned_by:string;provider?:string;upstream_id?:string;capabilities?:string[]};
type ChatLine={id:string;role:'user'|'assistant';content:string;usage?:string};
function ChatPage() {
  const [models, setModels] = useState<ChatModel[]>([]);
  const [model, setModel] = useState('');
  const [messages, setMessages] = useState<ChatLine[]>([]);
  const [input, setInput] = useState('');
  const [loadingModels, setLoadingModels] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [modelError, setModelError] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const requestController = useRef<AbortController | null>(null);
  const loadModels = useCallback(async () => {
    setLoadingModels(true); setModelError('');
    try {
      const result = await api<{ data: ChatModel[] }>('/v1/models');
      const available = result.data.filter((item) => item.capabilities?.includes('chat'));
      setModels(available);
      setModel((current) => available.some((item) => item.id === current) ? current : available[0]?.id ?? '');
    } catch (cause) { setModelError(cause instanceof Error ? cause.message : 'Could not load gateway models.'); }
    finally { setLoadingModels(false); }
  }, []);
  useEffect(() => { void loadModels(); return () => requestController.current?.abort(); }, [loadModels]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, sending]);

  async function sendMessage(event?: React.FormEvent) {
    event?.preventDefault();
    const prompt = input.trim();
    if (!prompt || !model || sending) return;
    const userLine: ChatLine = { id: crypto.randomUUID(), role: 'user', content: prompt };
    const history = [...messages, userLine];
    const controller = new AbortController();
    requestController.current = controller;
    setMessages(history); setInput(''); setError(''); setSending(true);
    try {
      const response = await gatewayFetch('/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ model, messages: history.map(({ role, content }) => ({ role, content })), stream: false }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || payload.error || `Request failed (${response.status})`);
      const raw = payload.choices?.[0]?.message?.content;
      const content = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((part: any) => part.text ?? '').join('')
        : payload.choices?.[0]?.message?.tool_calls ? JSON.stringify(payload.choices[0].message.tool_calls, null, 2) : 'The provider returned an empty assistant message.';
      const usage = payload.usage ? `${formatTokens(payload.usage.prompt_tokens ?? payload.usage.input_tokens)} input · ${formatTokens(payload.usage.completion_tokens ?? payload.usage.output_tokens)} output tokens` : undefined;
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: 'assistant', content, usage }]);
    } catch (cause) {
      setError(controller.signal.aborted ? 'Request cancelled.' : cause instanceof Error ? cause.message : 'Request failed. Check the model/provider connection.');
    } finally {
      if (requestController.current === controller) requestController.current = null;
      setSending(false);
    }
  }
  function clearChat() { if (sending) return; setMessages([]); setError(''); }
  const selected = models.find((item) => item.id === model);
  return <><PageHeading eyebrow="LOCAL AI PLAYGROUND" title="Chat" subtitle="Test any exposed model through your local OpenAI-compatible gateway." action={sending
    ? <button className="button button-secondary" onClick={() => requestController.current?.abort()}><X size={15}/> Stop response</button>
    : <button className="button button-secondary" onClick={clearChat} disabled={!messages.length}><Trash2 size={15}/> Clear chat</button>} />
    <section className="panel chat-playground">
      <div className="chat-toolbar"><label><span>Model</span><select value={model} onChange={(event) => setModel(event.target.value)} disabled={loadingModels || !models.length}>{models.map((item) => <option key={item.id} value={item.id}>{item.id}{item.provider ? ` · ${item.provider}` : item.owned_by === 'multi-router' ? ' · pooled failover' : ''}</option>)}</select></label><button className="icon-button" aria-label="Refresh model list" onClick={() => void loadModels()} disabled={loadingModels}><RefreshCw size={16} className={loadingModels ? 'spin' : ''}/></button>{selected && <span className="chat-model-hint">{selected.provider ? `Pinned to ${selected.provider}` : selected.owned_by === 'multi-router' ? 'Provider failover pool' : `Provider · ${selected.owned_by}`}</span>}</div>
      {modelError && <div className="chat-error"><TriangleAlert size={15}/>{modelError}<button onClick={() => void loadModels()}>Retry</button></div>}
      {!loadingModels && !models.length && !modelError && <div className="chat-empty"><Boxes size={22}/><strong>No chat models enabled</strong><span>Open Models and enable the Chat capability for at least one selected model.</span></div>}
      <div className="chat-messages">{messages.length === 0 && !loadingModels && models.length > 0 && <div className="chat-welcome"><div className="chat-welcome-icon"><MessageSquareText size={22}/></div><h2>Try a model</h2><p>Choose a model above, send a prompt, and inspect its response. Chats are kept in this page only and are not written to reports.</p><button onClick={() => setInput('Explain what you can help me with in one paragraph.')}>Use a sample prompt <ArrowRight size={14}/></button></div>}{messages.map((message) => <article key={message.id} className={`chat-message ${message.role}`}><span className="chat-message-role">{message.role === 'user' ? 'You' : 'Assistant'}</span><div className="chat-message-content">{message.content}</div>{message.usage && <small>{message.usage}</small>}</article>)}{sending && <article className="chat-message assistant"><span className="chat-message-role">Assistant</span><div className="chat-typing"><i/><i/><i/> Trying providers · stop any time…</div></article>}<div ref={endRef}/></div>
      {error && <div className="chat-error"><TriangleAlert size={15}/><span>{error}</span></div>}
      <form className="chat-composer" onSubmit={(event) => void sendMessage(event)}><textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendMessage(); } }} placeholder={models.length ? 'Message your model…' : 'Select a model to start'} disabled={!model || sending} rows={2}/><div><span>Enter to send · Shift+Enter for new line</span><button className="button button-primary" disabled={!input.trim() || !model || sending}>{sending ? <LoaderCircle size={16} className="spin"/> : <Send size={16}/>}Send</button></div></form>
      <div className="chat-privacy"><LockKeyhole size={13}/><span>Prompts go to the selected upstream provider. They are not stored in local reports or activity logs.</span></div>
    </section>
  </>;
}

type StudioImageRecord = { id: string; mime: string; b64_json?: string; url?: string; revised_prompt?: string; createdAt: string };
type StudioMessageRecord = {
  id: string; threadId: string; role: 'user' | 'assistant'; kind: 'generate' | 'edit'; prompt: string;
  source?: string; sourceName?: string; status?: 'pending' | 'done' | 'error'; images?: StudioImageRecord[]; error?: string; createdAt: string;
};
type StudioThreadRecord = { id: string; createdAt: string; messages: StudioMessageRecord[] };

function imageUrlOf(image: StudioImageRecord): string {
  if (image.url) return image.url;
  if (image.b64_json) return `data:${image.mime || 'image/png'};base64,${image.b64_json}`;
  return '';
}

const SAMPLE_PROMPTS = [
  'A sunlit ceramic workshop shelf, portrait 4:5',
  'A neon-soaked cyberpunk city street, wide cinematic 21:9',
  'A cozy cabin fire inside a misty forest, square',
];

function readImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.readAsDataURL(file);
  });
}

function appendMessages(threads: StudioThreadRecord[], threadId: string, messages: StudioMessageRecord[]) {
  const index = threads.findIndex((thread) => thread.id === threadId);
  if (index === -1) return [...threads, { id: threadId, createdAt: messages[0]?.createdAt ?? new Date().toISOString(), messages }];
  const next = [...threads];
  const thread = next[index];
  next[index] = { ...thread, messages: [...thread.messages, ...messages.filter((message) => !thread.messages.some((existing) => existing.id === message.id))] };
  return next;
}

function updateMessage(threads: StudioThreadRecord[], messageId: string, updater: (message: StudioMessageRecord) => StudioMessageRecord) {
  return threads.map((thread) => ({ ...thread, messages: thread.messages.map((message) => message.id === messageId ? updater(message) : message) }));
}

function threadTitle(thread: StudioThreadRecord | undefined): string {
  if (!thread) return 'New conversation';
  const firstUser = thread.messages.find((message) => message.role === 'user');
  const prompt = firstUser?.prompt.trim();
  if (!prompt) return 'Untitled conversation';
  return prompt.length > 56 ? `${prompt.slice(0, 56)}…` : prompt;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch { return false; }
}

function ImagesPage({ navigate }: { navigate: (path: string) => void }) {
  const [models, setModels] = useState<ChatModel[]>([]);
  const [model, setModel] = useState('');
  const [threads, setThreads] = useState<StudioThreadRecord[] | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loadingModels, setLoadingModels] = useState(true);
  const [sending, setSending] = useState(false);
  const [modelError, setModelError] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sourceImage, setSourceImage] = useState<{ name: string; url: string } | null>(null);
  const [drawerPrompt, setDrawerPrompt] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [activeAssistantId, setActiveAssistantId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [imageCount, setImageCount] = useState(1);
  const [copiedAction, setCopiedAction] = useState<string | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const requestController = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const editTargetHandled = useRef(false);

  const loadModels = useCallback(async () => {
    setLoadingModels(true); setModelError('');
    try {
      const result = await api<{ data: ChatModel[] }>('/v1/models');
      const available = result.data.filter((item) => item.capabilities?.includes('image_generation'));
      setModels(available);
      setModel((current) => available.some((item) => item.id === current) ? current : available[0]?.id ?? '');
    } catch (cause) { setModelError(cause instanceof Error ? cause.message : 'Could not load image models.'); }
    finally { setLoadingModels(false); }
  }, []);
  useEffect(() => { void loadModels(); }, [loadModels]);

  useEffect(() => {
    let cancelled = false;
    void api<{ threads: StudioThreadRecord[] }>('/api/studio').then(({ threads: stored }) => {
      if (cancelled) return;
      const sorted = [...(stored ?? [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      setThreads(sorted);
      setActiveThreadId((current) => current ?? sorted[sorted.length - 1]?.id ?? null);
    }).catch(() => { if (!cancelled) setThreads([]); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [threads, sending, activeAssistantId]);

  // Editing an image from the Library: deep-link ?edit=<imageId>
  useEffect(() => {
    if (editTargetHandled.current || !threads) return;
    const params = new URLSearchParams(window.location.search);
    const imageId = params.get('edit');
    if (!imageId) return;
    editTargetHandled.current = true;
    window.history.replaceState({}, '', '/images');
    const found = threads.flatMap((thread) => thread.messages.flatMap((message) => (message.images ?? []).map((image) => ({ image, thread })))).find((item) => item.image.id === imageId);
    if (!found) return;
    setActiveThreadId(found.thread.id);
    setSourceImage({ name: 'Generated image', url: imageUrlOf(found.image) });
    setDrawerPrompt('');
    setDrawerOpen(true);
  }, [threads]);

  const messages: StudioMessageRecord[] = (threads?.find((thread) => thread.id === activeThreadId)?.messages) ?? [];

  const previewImages = useMemo(
    () => (threads?.find((thread) => thread.id === activeThreadId)?.messages ?? []).flatMap((message) => (message.images ?? []).map((image) => ({ image, message }))),
    [threads, activeThreadId],
  );

  useEffect(() => {
    if (previewIndex === null || !previewImages.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewIndex(null);
      else if (event.key === 'ArrowLeft') setPreviewIndex((current) => (current === null ? null : (current - 1 + previewImages.length) % previewImages.length));
      else if (event.key === 'ArrowRight') setPreviewIndex((current) => (current === null ? null : (current + 1) % previewImages.length));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewIndex, previewImages.length]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setSidebarOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);

  const attachFile = useCallback(async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) { setModelError('Only image files can be attached.'); return; }
    try {
      const url = await readImageFile(file);
      if (url.length > 16 * 1024 * 1024) { setModelError('This image is too large (12 MB max).'); return; }
      setSourceImage({ name: file.name, url });
      setModelError('');
      setDrawerOpen(true);
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : 'Could not read the image file.');
    }
  }, []);

  function handleDrop(event: React.DragEvent) {
    event.preventDefault();
    dragDepth.current = 0;
    setDropActive(false);
    if (sending) return;
    void attachFile(event.dataTransfer.files?.[0]);
  }

  async function persistAssistant(kind: 'generate' | 'edit', prompt: string, source: string | undefined, sourceName: string | undefined) {
    const userResp = await api<{ threadId: string; message: StudioMessageRecord }>('/api/studio/messages', { method: 'POST', body: JSON.stringify({ threadId: activeThreadId, role: 'user', kind, prompt, ...(source ? { source } : {}), ...(sourceName ? { sourceName } : {}) }) });
    const assistantResp = await api<{ threadId: string; message: StudioMessageRecord }>('/api/studio/messages', { method: 'POST', body: JSON.stringify({ threadId: userResp.threadId, role: 'assistant', kind, prompt }) });
    setThreads((current) => appendMessages(current ?? [], assistantResp.threadId, [userResp.message, assistantResp.message]));
    setActiveThreadId(assistantResp.threadId);
    return assistantResp.message;
  }

  function runRequest(controller: AbortController, assistantMessage: StudioMessageRecord, source: string | undefined, kind: 'generate' | 'edit', prompt: string, n: number) {
    const endpoint = kind === 'edit' ? '/v1/images/edits' : '/v1/images/generations';
    const body: Record<string, unknown> = { model, prompt, n };
    if (kind === 'edit') body.image = source;
    setActiveAssistantId(assistantMessage.id);
    void (async () => {
      try {
        const response = await gatewayFetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify(body),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error?.message || payload.error || `Image request failed (${response.status})`);
        if (!Array.isArray(payload.data) || !payload.data.length) throw new Error('The provider returned no image data.');
        try {
          const resolved = await api<{ threadId: string; message: StudioMessageRecord }>(`/api/studio/messages/${assistantMessage.id}/resolve`, { method: 'POST', body: JSON.stringify({ status: 'done', images: payload.data }) });
          setThreads((current) => updateMessage(current ?? [], assistantMessage.id, () => resolved.message));
        } catch (saveError) {
          // The image was generated but could not be archived (e.g. too large). Show it locally without claiming it is stored.
          setModelError(`The image was generated but could not be saved locally: ${saveError instanceof Error ? saveError.message : 'unknown error'}`);
          setThreads((current) => updateMessage(current ?? [], assistantMessage.id, (message) => ({
            ...message, status: 'done',
            images: (payload.data as Array<{ url?: string; b64_json?: string; revised_prompt?: string }>).map((img, i) => ({
              id: `local-${assistantMessage.id}-${i}`, mime: 'image/png', b64_json: img.b64_json, url: img.url, revised_prompt: img.revised_prompt, createdAt: new Date().toISOString(),
            })),
          })));
        }
      } catch (cause) {
        const message = controller.signal.aborted ? 'Request cancelled.' : cause instanceof Error ? cause.message : 'Image request failed. Check the provider and retry.';
        try {
          const resolved = await api<{ threadId: string; message: StudioMessageRecord }>(`/api/studio/messages/${assistantMessage.id}/resolve`, { method: 'POST', body: JSON.stringify({ status: 'error', error: message }) });
          setThreads((current) => updateMessage(current ?? [], assistantMessage.id, () => resolved.message));
        } catch { setThreads((current) => updateMessage(current ?? [], assistantMessage.id, (msg) => ({ ...msg, status: 'error', error: message }))); }
        if (controller.signal.aborted) setModelError('Request cancelled.');
      } finally {
        if (requestController.current === controller) requestController.current = null;
        setSending(false);
        setActiveAssistantId(null);
      }
    })();
  }

  async function launchRun(kind: 'generate' | 'edit', prompt: string, source?: string, sourceName?: string) {
    if (!model || sending) return;
    setSending(true);
    const controller = new AbortController();
    requestController.current = controller;
    try {
      const assistantMessage = await persistAssistant(kind, prompt, source, sourceName);
      if (controller.signal.aborted) {
        if (requestController.current === controller) requestController.current = null;
        setSending(false);
        return;
      }
      runRequest(controller, assistantMessage, source, kind, prompt, imageCount);
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : 'Could not save the conversation locally.');
      if (requestController.current === controller) requestController.current = null;
      setSending(false);
    }
  }

  function sendMessage(event?: React.FormEvent) {
    event?.preventDefault();
    const prompt = input.trim();
    if (!model || sending || !prompt) return;
    setInput('');
    void launchRun('generate', prompt);
  }

  function editImageFromDrawer(event?: React.FormEvent) {
    event?.preventDefault();
    const prompt = drawerPrompt.trim();
    if (!sourceImage || !prompt || !model || sending) return;
    const source = sourceImage.url;
    const sourceName = sourceImage.name;
    setDrawerOpen(false);
    setDrawerPrompt('');
    setSourceImage(null);
    void launchRun('edit', prompt, source, sourceName);
  }

  function editImageFromThread(image: StudioImageRecord) {
    const source = imageUrlOf(image);
    if (!source || sending) return;
    setSourceImage({ name: 'Generated image', url: source });
    setDrawerPrompt('');
    setDrawerOpen(true);
  }

  function rerunMessage(message: StudioMessageRecord) {
    if (sending) return;
    void launchRun(message.kind, message.prompt, message.source, message.sourceName);
  }

  async function clearConversation() {
    if (sending) return;
    if (!activeThreadId) { setThreads([]); return; }
    if (!window.confirm('Delete this conversation? Its images will disappear from the library too.')) return;
    try {
      await api(`/api/studio/threads/${activeThreadId}`, { method: 'DELETE' });
      setThreads((current) => (current ?? []).filter((thread) => thread.id !== activeThreadId));
      setActiveThreadId(null);
      setSourceImage(null);
      setDrawerPrompt('');
      setInput('');
    } catch (cause) { setModelError(cause instanceof Error ? cause.message : 'Could not delete the conversation.'); }
  }

  function stopRequest() { requestController.current?.abort(); }

  async function copyAction(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) { setCopiedAction(key); window.setTimeout(() => setCopiedAction((current) => current === key ? null : current), 1500); }
  }

  const sortedThreads = [...(threads ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const studioLoading = threads === null;
  const noModels = !studioLoading && !loadingModels && !models.length && !modelError;
  const preview = previewIndex === null ? null : previewImages[Math.min(previewIndex, previewImages.length - 1)] ?? null;
  const previewSrc = preview ? imageUrlOf(preview.image) : '';

  return <section className="image-screen">
    <aside className={`image-sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="Conversations">
      <div className="image-sidebar-head">
        <div className="image-sidebar-brand">
          <span className="image-sidebar-brand-mark"><ImageIcon size={17}/></span>
          <span className="image-sidebar-brand-text"><strong>Image Studio</strong><small>Local media · this app only</small></span>
        </div>
        <button className="icon-button image-sidebar-close" aria-label="Close conversation list" onClick={() => setSidebarOpen(false)}><X size={17}/></button>
      </div>
      <button className="image-sidebar-new" disabled={sending} onClick={() => { setActiveThreadId(null); setPreviewIndex(null); setSidebarOpen(false); }}><Plus size={15}/> New conversation</button>
      <div className="image-sidebar-label">Conversations</div>
      <div className="image-sidebar-list">
        {sortedThreads.length === 0 && <p className="image-sidebar-empty">No conversations yet — ask for an image to start one.</p>}
        {sortedThreads.map((thread) => (
          <button key={thread.id} type="button" disabled={sending} className={`image-sidebar-item ${thread.id === activeThreadId ? 'active' : ''}`} onClick={() => { setActiveThreadId(thread.id); setPreviewIndex(null); setSidebarOpen(false); }}>
            <span className="image-sidebar-item-title">{threadTitle(thread)}</span>
            <span className="image-sidebar-item-meta">{thread.messages.length} message{thread.messages.length === 1 ? '' : 's'} · {timeAgo(thread.createdAt)}</span>
          </button>
        ))}
      </div>
      <div className="image-sidebar-foot">
        <button className="image-sidebar-link" onClick={() => navigate('/library')}><ImagesIcon size={14}/> Library</button>
        <button className="image-sidebar-link" onClick={() => navigate('/')}><LayoutDashboard size={14}/> Dashboard</button>
        <button className="image-sidebar-link image-sidebar-clear" disabled={!activeThreadId || sending} onClick={() => { void clearConversation(); setPreviewIndex(null); }}><Trash2 size={14}/> Clear current</button>
      </div>
    </aside>
    {sidebarOpen && <button className="image-sidebar-scrim" aria-label="Close conversation list" onClick={() => setSidebarOpen(false)}/>}

    <div className="image-main">
      <header className="image-screen-topbar">
        <button className="icon-button image-hamburger" aria-label="Open conversation list" onClick={() => setSidebarOpen(true)}><Menu size={19}/></button>
        <button className="button button-secondary image-back" onClick={() => navigate('/')}><ArrowLeft size={15}/><span className="image-back-label">Dashboard</span></button>
        <div className="image-top-actions">
          <label className="image-model-select"><span>Image model</span><select value={model} onChange={(event) => setModel(event.target.value)} disabled={loadingModels || !models.length}>{models.map((item) => <option key={item.id} value={item.id}>{item.id}{item.provider ? ` · ${item.provider}` : ' · failover pool'}</option>)}</select></label>
        </div>
      </header>
      {modelError && <div className="chat-error image-screen-error"><TriangleAlert size={15}/><span>{modelError}</span><button onClick={() => void loadModels()}>Retry</button></div>}
      {studioLoading ? (
        <div className="image-screen-loading"><LoaderCircle size={20} className="spin"/> Loading your studio…</div>
      ) : noModels ? (
        <div className="image-screen-empty"><ImageIcon size={24}/><strong>No image models enabled</strong><span>Open Models, select a model, then check its Image capability.</span><button onClick={() => navigate('/models')}>Manage model capabilities <ArrowRight size={14}/></button></div>
      ) : (
        <>
          <div
            className={`image-thread ${dropActive ? 'drop-active' : ''}`}
            onDragEnter={() => { if (!sending) { dragDepth.current += 1; setDropActive(true); } }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDropActive(false); }}
            onDrop={handleDrop}
          >
          <div className="image-thread-inner">
            {messages.length === 0 ? (
              <div className="chat-welcome">
                <div className="chat-welcome-icon"><ImageIcon size={24}/></div>
                <h2>What will you create?</h2>
                <p>Tell me the image you want. Include the size or aspect ratio in your prompt (e.g. “wide cinematic 21:9” or “portrait 4:5”) — that’s what the model will generate.</p>
                <div className="image-samples">{SAMPLE_PROMPTS.map((sample) => <button key={sample} className="image-sample" onClick={() => setInput(sample)}>{sample}</button>)}</div>
              </div>
            ) : (
              messages.map((message) => message.role === 'user'
                ? (
                  <article key={message.id} className="chat-message user">
                    <span className="chat-message-role">You · {message.kind === 'edit' ? 'Edit image' : 'Generate image'}</span>
                    {message.source && <img className="image-source-thumb" src={message.source} alt={message.sourceName || 'Source image'}/>}
                    <div className="chat-message-content">{message.prompt}</div>
                  </article>
                )
                : (
                  <article key={message.id} className="chat-message assistant">
                    <span className="chat-message-role">Assistant{message.kind === 'edit' ? ' · edit' : ' · generate'}</span>
                    {message.status === 'pending' && message.id === activeAssistantId && <div className="chat-typing"><i/><i/><i/> {message.kind === 'edit' ? 'Editing your image' : 'Generating your image'} — stop any time…</div>}
                    {message.status === 'pending' && message.id !== activeAssistantId && <div className="chat-error image-thread-error"><TriangleAlert size={15}/><span>Generation was interrupted — the page was reloaded before it finished.</span><button onClick={() => rerunMessage(message)}><RefreshCw size={12}/> Re-run</button></div>}
                    {message.status === 'error' && <div className="chat-error image-thread-error"><TriangleAlert size={15}/><span>{message.error}</span><button onClick={() => rerunMessage(message)}><RefreshCw size={12}/> Re-run</button></div>}
                    {message.status === 'done' && message.images?.length ? (
                      <div className={`image-grid ${message.images.length > 1 ? 'is-grid' : ''}`}>
                        {message.images.map((image, index) => {
                          const src = imageUrlOf(image);
                          const imageIndex = previewImages.findIndex((item) => item.image.id === image.id);
                          return (
                            <figure className="studio-image-frame" key={`${message.id}-${index}`}>
                              {src ? (
                                <button type="button" className="studio-image-frame-btn" onClick={() => imageIndex >= 0 && setPreviewIndex(imageIndex)} aria-label={`Preview image ${index + 1}`}>
                                  <img src={src} alt={image.revised_prompt || `Generated image ${index + 1}`} loading="lazy"/>
                                  <span className="studio-image-frame-cta"><Maximize2 size={13}/> Preview</span>
                                </button>
                              ) : <div className="studio-image-fallback">No preview available for this response.</div>}
                              {src && <button className="studio-image-edit" onClick={() => editImageFromThread(image)}><Pencil size={12}/> Edit</button>}
                              {image.revised_prompt && <figcaption className="studio-image-caption">{image.revised_prompt}</figcaption>}
                            </figure>
                          );
                        })}
                      </div>
                    ) : null}
                    {message.status === 'done' && <div className="studio-message-actions">
                      <button className="text-button" onClick={() => void copyAction(`prompt-${message.id}`, message.prompt)}>{copiedAction === `prompt-${message.id}` ? <Check size={12}/> : <Copy size={12}/>} {copiedAction === `prompt-${message.id}` ? 'Copied' : 'Copy prompt'}</button>
                      {message.images?.some((image) => image.url && /^https?:\/\//i.test(image.url ?? '')) && <button className="text-button" onClick={() => void copyAction(`url-${message.id}`, message.images!.find((image) => image.url && /^https?:\/\//i.test(image.url ?? ''))?.url ?? '')}>{copiedAction === `url-${message.id}` ? <Check size={12}/> : <Link2 size={12}/>} {copiedAction === `url-${message.id}` ? 'Copied' : 'Copy link'}</button>}
                      <button className="text-button" onClick={() => rerunMessage(message)}><RefreshCw size={12}/> Re-run this prompt</button>
                    </div>}
                  </article>
                )
              )
            )}
            <div ref={endRef}/>
          </div>
          </div>
          <form className="image-composer" onSubmit={(event) => void sendMessage(event)}>
            <div className="image-count-row">
              <span className="image-count-label">Images</span>
              <div className="image-count" role="group" aria-label="Number of images">
                {[1, 2, 3, 4].map((n) => <button key={n} type="button" className={n === imageCount ? 'active' : ''} onClick={() => setImageCount(n)} disabled={sending} aria-pressed={n === imageCount}>{n}</button>)}
              </div>
            </div>
            <div className="image-composer-shell">
              <button type="button" className="image-composer-attach" aria-label="Attach a personal image" title="Attach a personal image" onClick={() => fileInputRef.current?.click()} disabled={sending}><Plus size={19}/></button>
              <textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void sendMessage(); } }} placeholder="Describe the image you want — include size / aspect ratio…" disabled={!model || sending || !models.length || loadingModels || studioLoading} rows={1}/>
              {sending
                ? <button type="button" className="button button-secondary image-composer-send" onClick={stopRequest}><X size={15}/> Stop</button>
                : <button type="submit" className="button button-primary image-composer-send" disabled={!input.trim() || !model || !models.length || loadingModels || studioLoading}><ImageIcon size={16}/> Generate</button>}
            </div>
            <p className="image-composer-hint">Enter to send · Shift+Enter for a new line · Sizes go in the prompt</p>
            <div className="image-privacy"><LockKeyhole size={13}/><span>Prompts and attached images go to the chosen provider. History is stored locally and shown only in this app.</span></div>
            <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={(event) => { void attachFile(event.target.files?.[0]); event.target.value = ''; }}/>
          </form>
        </>
      )}
    </div>

    {dropActive && <div className="image-drop-overlay"><ImageIcon size={24}/><span>Drop to attach and edit this image</span></div>}

    {preview && previewSrc !== '' && (
      <div className="studio-preview-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewIndex(null); }}>
        <div className="studio-preview" role="dialog" aria-modal="true" aria-label="Image preview">
          <div className="studio-preview-bar">
            <span className="studio-preview-count">{(previewIndex ?? 0) + 1} / {previewImages.length}</span>
            <span className="studio-preview-kind">{preview.message.kind === 'edit' ? 'Edit' : 'Generate'}</span>
            <div className="studio-preview-bar-actions">
              <a className="studio-preview-btn" aria-label="Download image" title="Download image" href={previewSrc} download={`multi-router-image.png`} target="_blank" rel="noreferrer"><ArrowDown size={15}/></a>
              <button className="studio-preview-btn" aria-label="Copy prompt" title="Copy prompt" onClick={() => void copyAction(`preview-prompt-${preview.image.id}`, preview.message.prompt)}>{copiedAction === `preview-prompt-${preview.image.id}` ? <Check size={15}/> : <Copy size={15}/>}</button>
              {preview.image.url && /^https?:\/\//i.test(preview.image.url) && <button className="studio-preview-btn" aria-label="Copy link" title="Copy link" onClick={() => void copyAction(`preview-url-${preview.image.id}`, preview.image.url!)}>{copiedAction === `preview-url-${preview.image.id}` ? <Check size={15}/> : <Link2 size={15}/>}</button>}
              <button className="studio-preview-btn" aria-label="Edit this image" title="Edit this image" onClick={() => { setPreviewIndex(null); editImageFromThread(preview.image); }}><Pencil size={15}/></button>
              <button className="icon-button studio-preview-close" aria-label="Close preview" onClick={() => setPreviewIndex(null)}><X size={17}/></button>
            </div>
          </div>
          <div className="studio-preview-stage" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewIndex(null); }}>
            <img src={previewSrc} alt={preview.image.revised_prompt || preview.message.prompt} onClick={() => setPreviewIndex(null)}/>
          </div>
          <div className="studio-preview-foot">
            {previewImages.length > 1 && (
              <div className="studio-preview-nav">
                <button className="studio-preview-btn" aria-label="Previous image" onClick={() => setPreviewIndex((current) => (current === null ? null : (current - 1 + previewImages.length) % previewImages.length))}><ChevronLeft size={16}/></button>
                <button className="studio-preview-btn" aria-label="Next image" onClick={() => setPreviewIndex((current) => (current === null ? null : (current + 1) % previewImages.length))}><ChevronRight size={16}/></button>
              </div>
            )}
            <div className="studio-preview-caption"><strong>{preview.message.prompt}</strong>{preview.image.revised_prompt && <span>{preview.image.revised_prompt}</span>}</div>
          </div>
        </div>
      </div>
    )}

    {drawerOpen && (
      <>
        <button className="image-drawer-scrim" aria-label="Close editor" onClick={() => setDrawerOpen(false)}/>
        <aside className="image-drawer" aria-label="Edit image" onDragOver={(event) => event.preventDefault()} onDrop={handleDrop}>
          <div className="image-drawer-header">
            <div><strong>Edit image</strong><span>Describe the edit and apply it.</span></div>
            <button className="icon-button" aria-label="Close editor" onClick={() => setDrawerOpen(false)}><X size={18}/></button>
          </div>
          <div className="image-drawer-body">
            {sourceImage ? (
              <>
                <figure className="image-drawer-preview">
                  <img src={sourceImage.url} alt={sourceImage.name || 'Source image'}/>
                  <figcaption>{sourceImage.name}</figcaption>
                </figure>
                <form className="image-drawer-form" onSubmit={(event) => void editImageFromDrawer(event)}>
                  <label className="field-label">What should I change?<textarea value={drawerPrompt} onChange={(event) => setDrawerPrompt(event.target.value)} placeholder="e.g. Make the sky golden, add a small lantern…" disabled={sending} rows={4}/></label>
                  <button className="button button-primary image-drawer-send" disabled={!drawerPrompt.trim() || !model || sending}><Pencil size={15}/> Apply edit</button>
                  <button type="button" className="button button-quiet image-drawer-remove" onClick={() => { setSourceImage(null); setDrawerPrompt(''); }} disabled={sending}><Trash2 size={14}/> Remove image</button>
                </form>
              </>
            ) : (
              <div className="image-drawer-empty">
                <button type="button" className="image-drawer-attach" onClick={() => fileInputRef.current?.click()}><Plus size={26}/><strong>Attach a personal image</strong><span>Drop an image anywhere on this screen, or click to choose a file.</span></button>
              </div>
            )}
          </div>
          {sourceImage && <div className="image-drawer-footer"><LockKeyhole size={13}/><span>Edits are sent to the chosen provider and are not stored in local reports.</span></div>}
        </aside>
      </>
    )}
  </section>;
}

function LibraryPage({ navigate }: { navigate: (path: string) => void }) {
  const [threads, setThreads] = useState<StudioThreadRecord[] | null>(null);
  const [error, setError] = useState('');
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'generate' | 'edit'>('all');
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [copiedAction, setCopiedAction] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const result = await api<{ threads: StudioThreadRecord[] }>('/api/studio');
      setThreads(result.threads);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load the library.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const items = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = (threads ?? [])
      .flatMap((thread) => thread.messages.flatMap((message) => (message.images ?? []).map((image) => ({ image, thread, message }))))
      .filter(({ message, image }) => (kindFilter === 'all' || message.kind === kindFilter) && (!needle || message.prompt.toLowerCase().includes(needle) || (image.revised_prompt ?? '').toLowerCase().includes(needle)));
    filtered.sort((a, b) => sortOrder === 'newest' ? Date.parse(b.image.createdAt) - Date.parse(a.image.createdAt) : Date.parse(a.image.createdAt) - Date.parse(b.image.createdAt));
    return filtered;
  }, [threads, query, kindFilter, sortOrder]);

  const selectedItem = items.find((item) => item.image.id === selectedImageId) ?? null;

  async function deleteImage(imageId: string) {
    if (!window.confirm('Delete this image? It will disappear from this library and any conversation it came from.')) return;
    try {
      await api(`/api/studio/images/${imageId}`, { method: 'DELETE' });
      setSelectedImageId(null);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not delete the image.'); }
  }

  async function clearLibrary() {
    if (!window.confirm('Erase the entire image library? Every stored image will be removed.')) return;
    try {
      await api('/api/studio', { method: 'DELETE' });
      setSelectedImageId(null);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not clear the library.'); }
  }

  async function copyAction(key: string, text: string) {
    const ok = await copyText(text);
    if (ok) { setCopiedAction(key); window.setTimeout(() => setCopiedAction((current) => current === key ? null : current), 1500); }
  }

  return <><PageHeading eyebrow="LOCAL MEDIA" title="Library"
 subtitle="Every image generated or edited through this gateway. Stored locally on this device — viewable only in this app." action={<div className="library-header-actions"><button className="button button-secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/> Refresh</button>{items.length > 0 && <button className="button button-secondary library-clear" onClick={() => void clearLibrary()}><Trash2 size={15}/> Clear all</button>}</div>} />
    {!!items.length && <div className="library-toolbar">
      <div className="search-wrap library-search"><Search size={15}/><input placeholder="Search prompts…" value={query} onChange={(event) => setQuery(event.target.value)}/></div>
      <div className="library-filter" role="group" aria-label="Filter by kind">
        {(['all', 'generate', 'edit'] as const).map((kind) => <button key={kind} type="button" className={kindFilter === kind ? 'active' : ''} onClick={() => setKindFilter(kind)}>{kind === 'all' ? 'All' : kind === 'generate' ? 'Generate' : 'Edit'}</button>)}
      </div>
      <button className="button button-secondary library-sort" onClick={() => setSortOrder((current) => current === 'newest' ? 'oldest' : 'newest')}><ArrowUpDown size={14}/> {sortOrder === 'newest' ? 'Newest first' : 'Oldest first'}</button>
    </div>}
    {error && <div className="notice notice-error"><TriangleAlert size={16}/><span>{error}</span><button onClick={() => void load()}>Retry</button></div>}
    {loading && !threads && <div className="loading-card"><LoaderCircle size={18} className="spin"/> Loading your library…</div>}
    {!loading && !items.length && !error && <div className="chat-empty library-empty"><div className="chat-welcome-icon"><ImagesIcon size={22}/></div><h2>No images yet</h2><p>Images you generate or edit in the studio will appear here — and only here.</p><button onClick={() => navigate('/images')}><Pencil size={14}/> Open Image Studio</button></div>}
    {!!items.length && <div className="library-grid">{items.map(({ image, message }) => {
      const src = imageUrlOf(image);
      return (
        <article className="library-card" key={image.id}>
          <button className="library-card-image" onClick={() => setSelectedImageId(image.id)}>
            {src ? <img src={src} alt={image.revised_prompt || message.prompt} loading="lazy"/> : <span className="library-card-fallback">No preview</span>}
          </button>
          <div className="library-card-meta">
            <span className={`library-kind ${message.kind}`}>{message.kind === 'edit' ? 'Edit' : 'Generate'}</span>
            <span className="library-card-date">{timeAgo(image.createdAt)}</span>
          </div>
          <p className="library-card-prompt" title={message.prompt}>{message.prompt}</p>
          <div className="library-card-actions">
            <button className="text-button" onClick={() => navigate(`/images?edit=${image.id}`)}><Pencil size={13}/> Edit</button>
            <button className="text-button" onClick={() => void copyAction(`prompt-${image.id}`, message.prompt)}>{copiedAction === `prompt-${image.id}` ? <Check size={13}/> : <Copy size={13}/>} {copiedAction === `prompt-${image.id}` ? 'Copied' : 'Copy prompt'}</button>
            {image.url && /^https?:\/\//i.test(image.url) && <button className="text-button" onClick={() => void copyAction(`url-${image.id}`, image.url!)}>{copiedAction === `url-${image.id}` ? <Check size={13}/> : <Link2 size={13}/>} {copiedAction === `url-${image.id}` ? 'Copied' : 'Copy link'}</button>}
            {src && <a className="text-button library-card-download" href={src} download={`multi-router-image.png`} target="_blank" rel="noreferrer"><ImageIcon size={13}/> Download</a>}
            <button className="text-button library-card-delete" onClick={() => void deleteImage(image.id)}><Trash2 size={13}/> Delete</button>
          </div>
        </article>
      );
    })}</div>}
    {selectedItem && (
      <div className="library-lightbox-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedImageId(null); }}>
        <div className="library-lightbox" role="dialog" aria-modal="true" aria-label="Image detail">
          <div className="library-lightbox-head">
            <span className={`library-kind ${selectedItem.message.kind}`}>{selectedItem.message.kind === 'edit' ? 'Edit' : 'Generate'}</span>
            <span className="library-card-date">{timeAgo(selectedItem.image.createdAt)}</span>
            <button className="icon-button" aria-label="Close" onClick={() => setSelectedImageId(null)}><X size={18}/></button>
          </div>
          <div className="library-lightbox-image">{imageUrlOf(selectedItem.image) ? <img src={imageUrlOf(selectedItem.image)} alt={selectedItem.image.revised_prompt || selectedItem.message.prompt}/> : <span className="library-card-fallback">No preview</span>}</div>
          <div className="library-lightbox-body">
            <h3>{selectedItem.message.prompt}</h3>
            {selectedItem.image.revised_prompt && <p className="library-lightbox-revised">{selectedItem.image.revised_prompt}</p>}
            <div className="library-lightbox-actions">
              <button className="button button-primary" onClick={() => navigate(`/images?edit=${selectedItem.image.id}`)}><Pencil size={15}/> Edit in studio</button>
              <button className="button button-secondary" onClick={() => void copyAction(`lightbox-prompt-${selectedItem.image.id}`, selectedItem.message.prompt)}>{copiedAction === `lightbox-prompt-${selectedItem.image.id}` ? <Check size={15}/> : <Copy size={15}/>} {copiedAction === `lightbox-prompt-${selectedItem.image.id}` ? 'Copied' : 'Copy prompt'}</button>
              {selectedItem.image.url && /^https?:\/\//i.test(selectedItem.image.url) && <button className="button button-secondary" onClick={() => void copyAction(`lightbox-url-${selectedItem.image.id}`, selectedItem.image.url!)}>{copiedAction === `lightbox-url-${selectedItem.image.id}` ? <Check size={15}/> : <Link2 size={15}/>} {copiedAction === `lightbox-url-${selectedItem.image.id}` ? 'Copied' : 'Copy link'}</button>}
              <a className="button button-secondary" href={imageUrlOf(selectedItem.image)} download={`multi-router-image.png`} target="_blank" rel="noreferrer"><ImageIcon size={15}/> Open / download</a>
              <button className="button button-quiet" onClick={() => void deleteImage(selectedItem.image.id)}><Trash2 size={15}/> Delete</button>
            </div>
          </div>
        </div>
      </div>
    )}
  </>;
}

function ActivityPage({ activity }: { activity: Activity[] }) {
  const requests = groupRequests(activity);
  return <><PageHeading eyebrow="GATEWAY OBSERVABILITY" title="Activity" subtitle="Gateway requests are grouped here; open each row to see provider and key attempts." />
    <div className="panel activity-panel"><div className="activity-table-head"><span>Result</span><span>Provider / model</span><span>Route attempts</span><span>When</span><span>Time</span></div>{activity.length === 0 ? <div className="activity-empty-large"><div className="empty-icon"><ActivityIcon size={20} /></div><h3>Waiting for your first request</h3><p>When you send a request through the gateway, its route and result will show up here.</p></div> : requests.map((request) => <ActivityTableRow key={request.requestId} request={request} />)}</div>
    <div className="info-strip activity-retention"><ShieldCheck size={17} /><div><strong>Activity is stored locally.</strong><span>History includes provider, model, outcome, timing, and key slot—not prompt or response content.</span></div></div>
  </>;
}
function ActivityRow({ request }: { request: RequestActivity }) {
  const route = request.successfulAttempt?.provider ?? request.attempts.map((attempt) => attempt.provider).join(' → ');
  return <div className="activity-row"><div className={`activity-result-icon ${request.result}`}><Check size={13} /></div><div className="activity-row-copy"><strong>{request.model}</strong><span>{route} · {request.attempts.length} route attempt{request.attempts.length === 1 ? '' : 's'}</span></div><span className="activity-time">{timeAgo(request.at)}</span><span className={`activity-outcome ${request.result}`}>{request.result === 'success' ? 'Success' : 'Failed'}</span></div>;
}
function ActivityTableRow({ request }: { request: RequestActivity }) {
  const route = request.successfulAttempt?.provider ?? request.attempts.map((attempt) => attempt.provider).join(' → ');
  const details = request.attempts.map((attempt) => `${attempt.provider}: ${attempt.result} (${attempt.detail})`).join(' · ');
  return <details className="activity-request"><summary className="activity-table-row"><span className={`table-result ${request.result}`}><i />{request.result}</span><div className="table-provider"><strong>{route}</strong><span>{request.model}</span></div><span className="table-detail">{request.attempts.length} provider/key attempt{request.attempts.length === 1 ? '' : 's'} · {details}</span><span className="table-time">{timeAgo(request.at)}</span><span className="table-duration"><Clock3 size={13} />{request.durationMs} ms</span></summary><div className="request-attempt-list">{request.attempts.map((attempt) => <div key={attempt.id} className="request-attempt"><span className={`table-result ${attempt.result}`}><i />{attempt.result}</span><strong>{attempt.provider}</strong><span>{attempt.detail}</span><small>{attempt.durationMs} ms</small></div>)}</div></details>;
}
function ProviderModal({ draft, setDraft, saving, onClose, onSave, provider }: {
  draft: Draft; setDraft: (draft: Draft) => void; saving: boolean; onClose: () => void; onSave: (event: React.FormEvent) => void; provider?: Provider;
}) {
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><form className="provider-modal" onSubmit={onSave}><div className="modal-header"><div><div className="eyebrow">{provider ? 'PROVIDER SETTINGS' : 'CONNECT AN UPSTREAM'}</div><h2>{provider ? 'Edit provider' : 'Add a provider'}</h2><p>Start with a name and OpenAI-compatible API base URL. Add keys and select models after connecting.</p></div><button type="button" className="icon-button" onClick={onClose}><X size={18} /></button></div><div className="modal-fields"><label className="field-label">Provider name<input required placeholder="e.g. OpenAI, My inference server" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label><label className="field-label">API base URL <span>Include /v1 if the provider uses it.</span><input required type="url" placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} /></label><div className="modal-security"><LockKeyhole size={15} /><span>That’s all we need to create the provider. You’ll add API keys and choose its models on the next screen.</span></div></div><div className="modal-actions"><button type="button" className="button button-quiet" onClick={onClose}>Cancel</button><button className="button button-primary" disabled={saving}>{saving ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}{saving ? 'Saving…' : provider ? 'Save changes' : 'Add provider'}</button></div></form></div>;
}
