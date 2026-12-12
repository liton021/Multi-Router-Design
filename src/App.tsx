import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity as ActivityIcon, ArrowRight, ArrowUpRight, Check, CheckCircle2,
  ChevronDown, CircleHelp, Clock3, Code2, Command, Copy, Ellipsis,
  Gauge, KeyRound, LayoutDashboard, LoaderCircle, LockKeyhole, Menu, Plus, Radio,
  RefreshCw, Route, Search, Settings2, ShieldCheck, Sparkles, Terminal,
  Trash2, TriangleAlert, X, Zap,
} from 'lucide-react';

type Provider = {
  id: string; name: string; baseUrl: string; publicModel: string; upstreamModel: string;
  enabled: boolean; keyCount: number; keyHints: string[]; createdAt: string;
};
type Activity = {
  id: string; at: string; provider: string; model: string; result: 'success' | 'failed'; detail: string; durationMs: number;
};
type Status = { ok: boolean; providerCount: number; activeCount: number; keyCount: number; modelCount: number; uptime: number };
type Page = 'Overview' | 'Providers' | 'API access' | 'Activity';
type Draft = { id?: string; name: string; baseUrl: string; publicModel: string; upstreamModel: string; keys: string; };

const navItems: { label: Page; icon: typeof LayoutDashboard }[] = [
  { label: 'Overview', icon: LayoutDashboard }, { label: 'Providers', icon: Route },
  { label: 'API access', icon: Code2 }, { label: 'Activity', icon: ActivityIcon },
];
const emptyDraft: Draft = { name: '', baseUrl: '', publicModel: '', upstreamModel: '', keys: '' };

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...options?.headers } });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message || data.error || `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function shortUrl(value: string) {
  try { return new URL(value).host; } catch { return value; }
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
  const [page, setPage] = useState<Page>('Overview');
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
  const [testing, setTesting] = useState('');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [providerData, activityData, statusData] = await Promise.all([
        api<{ providers: Provider[] }>('/api/providers'), api<{ activity: Activity[] }>('/api/activity'), api<Status>('/api/status'),
      ]);
      setProviders(providerData.providers);
      setActivity(activityData.activity);
      setStatus(statusData);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect to the local gateway.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(timer); }, [refresh]);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 3200); return () => window.clearTimeout(timer); }, [toast]);

  const gatewayUrl = `${window.location.origin}/v1`;
  const filteredProviders = useMemo(() => providers.filter((provider) => `${provider.name} ${provider.publicModel} ${provider.baseUrl}`.toLowerCase().includes(search.toLowerCase())), [providers, search]);

  function openAdd() { setDraft(emptyDraft); setModal(true); }
  function openEdit(provider: Provider) { setDraft({ id: provider.id, name: provider.name, baseUrl: provider.baseUrl, publicModel: provider.publicModel, upstreamModel: provider.upstreamModel, keys: '' }); setModal(true); }
  async function saveProvider(event: React.FormEvent) {
    event.preventDefault(); setSaving(true);
    try {
      const payload: Record<string, unknown> = { name: draft.name, baseUrl: draft.baseUrl, publicModel: draft.publicModel, upstreamModel: draft.upstreamModel };
      if (draft.keys.trim()) payload.keys = draft.keys.split(/[\n,]/).map((key) => key.trim()).filter(Boolean);
      if (draft.id) await api(`/api/providers/${draft.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      else {
        if (!draft.keys.trim()) throw new Error('Add at least one API key to connect this provider.');
        payload.keys = draft.keys.split(/[\n,]/).map((key) => key.trim()).filter(Boolean);
        await api('/api/providers', { method: 'POST', body: JSON.stringify(payload) });
      }
      setModal(false); setToast(draft.id ? 'Provider updated' : 'Provider connected'); await refresh();
    } catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not save provider'); }
    finally { setSaving(false); }
  }
  async function toggleProvider(provider: Provider) {
    try { await api(`/api/providers/${provider.id}`, { method: 'PUT', body: JSON.stringify({ enabled: !provider.enabled }) }); await refresh(); setToast(provider.enabled ? 'Route paused' : 'Route enabled'); }
    catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not update route'); }
  }
  async function removeProvider(provider: Provider) {
    if (!window.confirm(`Remove ${provider.name} and its saved API keys?`)) return;
    try { await api(`/api/providers/${provider.id}`, { method: 'DELETE' }); await refresh(); setToast('Provider removed'); }
    catch (cause) { setToast(cause instanceof Error ? cause.message : 'Could not remove provider'); }
  }
  async function testProvider(provider: Provider) {
    setTesting(provider.id);
    try { const result = await api<{ message: string; durationMs: number }>(`/api/providers/${provider.id}/test`, { method: 'POST' }); setToast(`${result.message} · ${result.durationMs} ms`); }
    catch (cause) { setToast(cause instanceof Error ? cause.message : 'Connection test failed'); }
    finally { setTesting(''); }
  }
  async function copy(text: string, label = 'Copied to clipboard') {
    try { await navigator.clipboard.writeText(text); setCopied(true); setToast(label); window.setTimeout(() => setCopied(false), 1800); }
    catch { setToast('Clipboard access is not available in this browser'); }
  }

  return <div className="app-shell">
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Route size={20} strokeWidth={2.4} /></div><span>multi<span className="brand-light">router</span></span><span className="brand-beta">BETA</span></div>
      <div className="workspace-label">WORKSPACE</div>
      <div className="workspace-card"><div className="workspace-avatar">L</div><div className="workspace-copy"><strong>Local gateway</strong><span>Personal workspace</span></div><ChevronDown size={15} /></div>
      <div className="workspace-label nav-caption">PLATFORM</div>
      <nav className="main-nav">{navItems.map(({ label, icon: Icon }) => <button key={label} className={`nav-link ${page === label ? 'active' : ''}`} onClick={() => { setPage(label); setMobileNav(false); }}><Icon size={18} strokeWidth={1.8} /><span>{label}</span>{label === 'Providers' && providers.length > 0 && <span className="nav-count">{providers.length}</span>}</button>)}</nav>
      <div className="sidebar-bottom">
        <div className="local-card"><div className="local-head"><span className="live-dot" />LOCAL MODE</div><p>Your keys stay on this device. Nothing is sent to Multi-Router.</p><div className="local-line"><LockKeyhole size={13} /> Private by design</div></div>
        <button className="nav-link help-link" onClick={() => setPage('API access')}><CircleHelp size={17} /><span>Quick start guide</span><ArrowUpRight size={14} /></button>
        <div className="user-profile"><div className="profile-avatar">Y</div><div className="profile-copy"><strong>Your workspace</strong><span>Running on this device</span></div><Ellipsis size={18} /></div>
      </div>
    </aside>
    {mobileNav && <button className="mobile-scrim" aria-label="Close navigation" onClick={() => setMobileNav(false)} />}
    <main className="main-area">
      <header className="topbar"><button className="mobile-menu icon-button" aria-label="Open menu" onClick={() => setMobileNav(true)}><Menu size={19} /></button><div className="breadcrumbs"><span>Workspace</span><span className="crumb-sep">/</span><strong>{page}</strong></div><div className="topbar-right"><div className="connection-state"><span className={`live-dot ${error ? 'offline' : ''}`} />{error ? 'Gateway offline' : 'Gateway online'}</div><button className="icon-button" aria-label="Refresh" onClick={() => void refresh()}><RefreshCw size={16} /></button><button className="top-avatar">Y</button></div></header>
      <div className="content-wrap">
        {error && <div className="notice notice-error"><TriangleAlert size={16} /><span>{error} Check that the API server is running.</span><button onClick={() => void refresh()}>Retry</button></div>}
        {page === 'Overview' && <Overview providers={providers} activity={activity} status={status} gatewayUrl={gatewayUrl} setPage={setPage} onAdd={openAdd} onCopy={copy} onTest={testProvider} testing={testing} loading={loading} />}
        {page === 'Providers' && <ProvidersPage providers={filteredProviders} query={search} setQuery={setSearch} onAdd={openAdd} onEdit={openEdit} onToggle={toggleProvider} onRemove={removeProvider} onTest={testProvider} testing={testing} loading={loading} />}
        {page === 'API access' && <ApiAccess gatewayUrl={gatewayUrl} providers={providers} onCopy={copy} copied={copied} setPage={setPage} />}
        {page === 'Activity' && <ActivityPage activity={activity} />}
      </div>
    </main>
    {modal && <ProviderModal draft={draft} setDraft={setDraft} saving={saving} onClose={() => setModal(false)} onSave={saveProvider} provider={providers.find((item) => item.id === draft.id)} />}
    {toast && <div className="toast"><CheckCircle2 size={17} />{toast}</div>}
  </div>;
}

function PageHeading({ eyebrow, title, subtitle, action }: { eyebrow: string; title: string; subtitle: string; action?: React.ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{subtitle}</p></div>{action}</div>;
}

function Overview({ providers, activity, status, gatewayUrl, setPage, onAdd, onCopy, onTest, testing, loading }: {
  providers: Provider[]; activity: Activity[]; status: Status | null; gatewayUrl: string; setPage: (page: Page) => void;
  onAdd: () => void; onCopy: (text: string, label?: string) => void; onTest: (provider: Provider) => void; testing: string; loading: boolean;
}) {
  const active = providers.filter((provider) => provider.enabled);
  const successRate = activity.length ? Math.round((activity.filter((entry) => entry.result === 'success').length / activity.length) * 100) : null;
  return <>
    <PageHeading eyebrow="YOUR AI CONTROL PLANE" title="Good things, routed." subtitle="One endpoint. All your AI providers. Zero key juggling." action={<button className="button button-primary" onClick={onAdd}><Plus size={17} /> Connect provider</button>} />
    <div className="welcome-banner"><div className="banner-orb orb-one" /><div className="banner-orb orb-two" /><div className="banner-content"><div className="banner-icon"><Sparkles size={18} /></div><div><div className="banner-kicker">YOUR GATEWAY IS READY</div><h2>All your models. One simple connection.</h2><p>Connect a provider to start routing requests through your local gateway.</p></div></div><button className="banner-link" onClick={() => setPage(providers.length ? 'API access' : 'Providers')}>{providers.length ? 'View API setup' : 'Get started'}<ArrowRight size={16} /></button></div>
    <div className="stat-grid">
      <StatCard icon={Route} label="Connected providers" value={String(status?.activeCount ?? active.length).padStart(2, '0')} note={`${providers.length} configured in total`} tone="violet" />
      <StatCard icon={KeyRound} label="API keys" value={String(status?.keyCount ?? providers.reduce((total, item) => total + item.keyCount, 0)).padStart(2, '0')} note="Stored locally on device" tone="amber" />
      <StatCard icon={Command} label="Available models" value={String(status?.modelCount ?? new Set(active.map((item) => item.publicModel)).size).padStart(2, '0')} note="Ready at your endpoint" tone="blue" />
      <StatCard icon={Gauge} label="Request success" value={successRate === null ? '—' : `${successRate}%`} note={activity.length ? `${activity.length} recent attempts` : 'Waiting for first request'} tone="green" />
    </div>
    <div className="section-heading"><div><h2>Connected providers</h2><p>Your routes and their current state</p></div><button className="text-button" onClick={() => setPage('Providers')}>View all <ArrowRight size={15} /></button></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading your workspace…</div> : providers.length === 0 ? <EmptyProviders onAdd={onAdd} /> : <div className="provider-grid">{providers.slice(0, 4).map((provider) => <ProviderCard key={provider.id} provider={provider} onTest={onTest} testing={testing === provider.id} />)}</div>}
    <div className="bottom-grid"><div className="panel recent-panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Latest requests through your gateway</p></div><button className="icon-button" aria-label="View all activity" onClick={() => setPage('Activity')}><ArrowUpRight size={16} /></button></div>{activity.length === 0 ? <div className="empty-activity"><div className="empty-icon"><ActivityIcon size={18} /></div><div><strong>No activity just yet</strong><span>Once requests start flowing, you’ll see them here.</span></div></div> : activity.slice(0, 4).map((entry) => <ActivityRow key={entry.id} entry={entry} />)}</div>
      <div className="panel endpoint-panel"><div className="panel-heading"><div><h2>Your API endpoint</h2><p>Use this URL in any OpenAI-compatible client</p></div><div className="endpoint-icon"><Code2 size={17} /></div></div><div className="endpoint-box"><span>{gatewayUrl}</span><button onClick={() => onCopy(gatewayUrl, 'Gateway URL copied')} aria-label="Copy gateway URL"><Copy size={15} /></button></div><div className="endpoint-foot"><span><span className="live-dot" /> Ready to receive requests</span><button className="text-button text-button-small" onClick={() => setPage('API access')}>Setup guide <ArrowRight size={13} /></button></div></div></div>
  </>;
}

function StatCard({ icon: Icon, label, value, note, tone }: { icon: typeof Route; label: string; value: string; note: string; tone: string }) {
  return <div className="stat-card"><div className={`stat-icon ${tone}`}><Icon size={17} /></div><div className="stat-label">{label}</div><div className="stat-value">{value}</div><div className="stat-note">{note}</div></div>;
}

function EmptyProviders({ onAdd }: { onAdd: () => void }) {
  return <div className="empty-state"><div className="empty-illustration"><div className="empty-circle"><Route size={26} /></div><div className="empty-spark spark-a">✦</div><div className="empty-spark spark-b">✳</div></div><h3>Nothing connected. Yet.</h3><p>Add your first provider and Multi-Router will give you one endpoint for all its keys and models.</p><button className="button button-secondary" onClick={onAdd}><Plus size={16} /> Connect your first provider</button><div className="security-note"><LockKeyhole size={13} /> Your API keys stay local on this device</div></div>;
}

function ProviderCard({ provider, onTest, testing }: { provider: Provider; onTest: (provider: Provider) => void; testing: boolean }) {
  return <div className={`provider-card ${!provider.enabled ? 'provider-disabled' : ''}`}><div className="provider-top"><div className={`provider-logo ${provider.name.toLowerCase().includes('openai') ? 'logo-openai' : ''}`}>{initials(provider.name)}</div><div className="provider-title"><strong>{provider.name}</strong><span>{shortUrl(provider.baseUrl)}</span></div><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Active' : 'Paused'}</span></div><div className="provider-model"><span>PUBLIC MODEL</span><strong>{provider.publicModel}</strong></div><div className="provider-divider" /><div className="provider-footer"><span className="key-count"><KeyRound size={14} />{provider.keyCount} {provider.keyCount === 1 ? 'key' : 'keys'}</span><button className="small-test" onClick={() => onTest(provider)} disabled={testing || !provider.enabled}>{testing ? <LoaderCircle size={13} className="spin" /> : <Zap size={13} />}{testing ? 'Testing' : 'Test route'}</button></div></div>;
}

function ProvidersPage({ providers, query, setQuery, onAdd, onEdit, onToggle, onRemove, onTest, testing, loading }: {
  providers: Provider[]; query: string; setQuery: (value: string) => void; onAdd: () => void; onEdit: (provider: Provider) => void;
  onToggle: (provider: Provider) => void; onRemove: (provider: Provider) => void; onTest: (provider: Provider) => void; testing: string; loading: boolean;
}) {
  return <><PageHeading eyebrow="ROUTING CONFIGURATION" title="Providers" subtitle="Manage your upstreams, credentials, and model routes." action={<button className="button button-primary" onClick={onAdd}><Plus size={17} /> Add provider</button>} />
    <div className="providers-toolbar"><div className="search-wrap"><Search size={16} /><input placeholder="Search providers or models…" value={query} onChange={(event) => setQuery(event.target.value)} /></div><div className="toolbar-status"><span className="live-dot" />{providers.filter((provider) => provider.enabled).length} active</div></div>
    {loading && providers.length === 0 ? <div className="loading-card"><LoaderCircle className="spin" size={20} /> Loading providers…</div> : providers.length === 0 ? <EmptyProviders onAdd={onAdd} /> : <div className="provider-list">{providers.map((provider) => <div className="provider-row" key={provider.id}><div className={`provider-logo ${provider.name.toLowerCase().includes('openai') ? 'logo-openai' : ''}`}>{initials(provider.name)}</div><div className="provider-row-main"><div className="provider-row-title"><strong>{provider.name}</strong><span className={`status-pill ${provider.enabled ? 'status-on' : 'status-off'}`}><i />{provider.enabled ? 'Active' : 'Paused'}</span></div><span className="provider-url">{provider.baseUrl}</span><div className="provider-row-meta"><span><Code2 size={13} /> {provider.publicModel}</span><span><KeyRound size={13} /> {provider.keyCount} {provider.keyCount === 1 ? 'key' : 'keys'}</span><span><ArrowRight size={13} /> upstream: {provider.upstreamModel}</span></div></div><button className="small-test" onClick={() => onTest(provider)} disabled={testing === provider.id || !provider.enabled}>{testing === provider.id ? <LoaderCircle size={13} className="spin" /> : <Zap size={13} />}{testing === provider.id ? 'Testing' : 'Test'}</button><button className={`toggle ${provider.enabled ? 'toggle-on' : ''}`} onClick={() => onToggle(provider)} aria-label={provider.enabled ? 'Pause route' : 'Enable route'}><span /></button><div className="row-menu"><button className="icon-button" aria-label={`Edit ${provider.name}`} onClick={() => onEdit(provider)}><Settings2 size={16} /></button><button className="icon-button danger-hover" aria-label={`Remove ${provider.name}`} onClick={() => onRemove(provider)}><Trash2 size={16} /></button></div></div>)}</div>}
    <div className="info-strip"><ShieldCheck size={17} /><div><strong>Your credentials remain yours.</strong><span>Keys are stored in a private local file with restricted permissions and are never displayed again.</span></div><LockKeyhole size={16} className="info-lock" /></div>
  </>;
}

function ApiAccess({ gatewayUrl, providers, onCopy, copied, setPage }: { gatewayUrl: string; providers: Provider[]; onCopy: (text: string, label?: string) => void; copied: boolean; setPage: (page: Page) => void }) {
  const modelNames = [...new Set(providers.filter((provider) => provider.enabled).map((provider) => provider.publicModel))];
  const code = `curl ${gatewayUrl}/chat/completions \\\n  -H "Authorization: Bearer anything" \\\n  -H "Content-Type: application/json" \\\n  -d '{
    "model": "${modelNames[0] || 'your-public-model-name'}",
    "messages": [{ "role": "user", "content": "Hello!" }]
  }'`;
  return <><PageHeading eyebrow="DEVELOPER QUICK START" title="One endpoint. Your whole stack." subtitle="Point any OpenAI-compatible SDK at your local gateway. The router handles the rest." />
    <div className="access-layout"><div className="access-main"><section className="panel access-panel"><div className="step-heading"><div className="step-number">01</div><div><h2>Set your base URL</h2><p>Replace your provider URL with this single gateway address.</p></div></div><div className="copy-field"><div className="copy-field-icon"><Radio size={17} /></div><code>{gatewayUrl}</code><button className="copy-button" onClick={() => onCopy(gatewayUrl, 'Base URL copied')}><Copy size={14} /> Copy</button></div><div className="hint-line"><span className="hint-dot" /> Available models are listed at <code>{gatewayUrl}/models</code></div></section>
      <section className="panel access-panel"><div className="step-heading"><div className="step-number">02</div><div><h2>Send your first request</h2><p>Use the model name you assigned to a provider route.</p></div><button className="copy-icon" onClick={() => onCopy(code, 'Example copied')} title="Copy example"><Copy size={15} /></button></div><div className="code-window"><div className="code-head"><div className="window-dots"><i /><i /><i /></div><span>TERMINAL · CURL</span><button onClick={() => onCopy(code, 'Example copied')}><Copy size={13} />{copied ? 'Copied' : 'Copy'}</button></div><pre><code>{code}</code></pre></div><p className="code-note"><LockKeyhole size={13} /> The gateway is local, so the Authorization value is not used for provider authentication. Your upstream keys stay in your local configuration.</p></section>
      <section className="panel access-panel sdk-panel"><div className="step-heading"><div className="step-number">03</div><div><h2>Use any OpenAI SDK</h2><p>Just change the base URL. Keep your app code.</p></div></div><div className="sdk-row"><div className="sdk-name"><div className="sdk-icon"><Terminal size={16} /></div><div><strong>Node.js</strong><span>openai package</span></div></div><code className="sdk-install">npm install openai</code></div><div className="sdk-snippet"><pre>{`import OpenAI from "openai";

const ai = new OpenAI({
  baseURL: "${gatewayUrl}",
  apiKey: "local-gateway"
});

const response = await ai.chat.completions.create({
  model: "${modelNames[0] || 'your-model'}",
  messages: [{ role: "user", content: "Hello!" }]
});`}</pre></div></section></div>
    <aside className="access-aside"><div className="aside-card aside-security"><div className="aside-icon"><ShieldCheck size={18} /></div><h3>Local-first by default</h3><p>Your dashboard and credentials run on your device in Termux. No cloud account. No data collection.</p><div className="aside-line"><Check size={14} /> Keys stay on this device</div><div className="aside-line"><Check size={14} /> Configure once, route everywhere</div><div className="aside-line"><Check size={14} /> Fail over automatically</div></div><div className="aside-card"><div className="aside-mini-heading"><span className="live-dot" />ROUTING STATUS</div><div className="routing-metric"><strong>{providers.filter((provider) => provider.enabled).length}</strong><span>active routes</span></div><div className="routing-metric"><strong>{modelNames.length}</strong><span>public models</span></div><div className="routing-progress"><span style={{ width: `${Math.min(modelNames.length * 25, 100)}%` }} /></div><button className="aside-action" onClick={() => setPage('Providers')}>Manage providers <ArrowRight size={14} /></button></div><div className="aside-tip"><div><Sparkles size={15} />TIP</div><p>Give the same public model name to multiple providers to create an automatic failover route.</p></div></aside></div>
  </>;
}

function ActivityPage({ activity }: { activity: Activity[] }) {
  return <><PageHeading eyebrow="GATEWAY OBSERVABILITY" title="Activity" subtitle="A local, privacy-friendly history of requests and route attempts." />
    <div className="panel activity-panel"><div className="activity-table-head"><span>RESULT</span><span>PROVIDER / MODEL</span><span>DETAILS</span><span>WHEN</span><span>TIME</span></div>{activity.length === 0 ? <div className="activity-empty-large"><div className="empty-icon"><ActivityIcon size={20} /></div><h3>Waiting for your first request</h3><p>When you send a request through the gateway, its route and result will show up here.</p></div> : activity.map((entry) => <ActivityTableRow key={entry.id} entry={entry} />)}</div>
    <div className="info-strip activity-retention"><ShieldCheck size={17} /><div><strong>Activity is stored locally.</strong><span>History only includes provider, model, outcome, timing, and key slot. Prompt and response content are never stored.</span></div></div>
  </>;
}

function ActivityRow({ entry }: { entry: Activity }) {
  return <div className="activity-row"><div className={`activity-result-icon ${entry.result}`}><Check size={13} /></div><div className="activity-row-copy"><strong>{entry.model}</strong><span>{entry.provider} · {entry.detail}</span></div><span className="activity-time">{timeAgo(entry.at)}</span><span className={`activity-outcome ${entry.result}`}>{entry.result === 'success' ? 'Success' : 'Failed'}</span></div>;
}
function ActivityTableRow({ entry }: { entry: Activity }) {
  return <div className="activity-table-row"><span className={`table-result ${entry.result}`}><i />{entry.result}</span><div className="table-provider"><strong>{entry.provider}</strong><span>{entry.model}</span></div><span className="table-detail">{entry.detail}</span><span className="table-time">{timeAgo(entry.at)}</span><span className="table-duration"><Clock3 size={13} />{entry.durationMs} ms</span></div>;
}

function ProviderModal({ draft, setDraft, saving, onClose, onSave, provider }: {
  draft: Draft; setDraft: (draft: Draft) => void; saving: boolean; onClose: () => void; onSave: (event: React.FormEvent) => void; provider?: Provider;
}) {
  const change = (field: keyof Draft, value: string) => setDraft({ ...draft, [field]: value });
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><form className="provider-modal" onSubmit={onSave}><div className="modal-header"><div><div className="eyebrow">{provider ? 'ROUTE SETTINGS' : 'CONNECT AN UPSTREAM'}</div><h2>{provider ? 'Edit provider' : 'Add a provider'}</h2><p>Configure the upstream API and the keys you want Multi-Router to cycle through.</p></div><button type="button" className="icon-button" onClick={onClose}><X size={18} /></button></div><div className="modal-fields"><label className="field-label">Provider name <span>How you recognize this upstream</span><input required placeholder="e.g. OpenAI, My Cloudflare Worker" value={draft.name} onChange={(event) => change('name', event.target.value)} /></label><label className="field-label">API base URL <span>OpenAI-compatible API root. Include /v1 if required.</span><input required type="url" placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(event) => change('baseUrl', event.target.value)} /></label><div className="field-row"><label className="field-label">Public model name <span>What your app requests</span><input required placeholder="fast-chat" value={draft.publicModel} onChange={(event) => change('publicModel', event.target.value)} /></label><label className="field-label">Upstream model <span>Sent to the provider</span><input required placeholder="provider-model-id" value={draft.upstreamModel} onChange={(event) => change('upstreamModel', event.target.value)} /></label></div><label className="field-label">API keys <span>{provider ? `Currently ${provider.keyCount} saved. Leave blank to keep them.` : 'One per line or comma-separated. Try the next key automatically if one fails.'}</span><textarea placeholder={provider ? 'Leave blank to keep current keys, or paste replacement keys here' : 'sk-…\nsk-…'} rows={3} value={draft.keys} onChange={(event) => change('keys', event.target.value)} />{provider && <span className="saved-key-hints">Saved slots: {provider.keyHints.join(' · ')}</span>}</label><div className="modal-security"><LockKeyhole size={15} /><span>Saved locally in a private data file. Keys are never shown again after saving.</span></div></div><div className="modal-actions"><button type="button" className="button button-quiet" onClick={onClose}>Cancel</button><button className="button button-primary" disabled={saving}>{saving ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}{saving ? 'Saving…' : provider ? 'Save changes' : 'Connect provider'}</button></div></form></div>;
}
