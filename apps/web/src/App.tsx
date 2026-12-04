import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Activity, ArrowDownUp, ArrowUpRight, Building2, Check, ChevronDown, CircleHelp, CreditCard, FileSpreadsheet, FileUp, FolderOpen, LayoutDashboard, Leaf, LockKeyhole, LogOut, Menu, Plug, Plus, Settings, ShieldCheck, Sparkles, Upload, X } from 'lucide-react';
import { can, plans } from '../../../packages/core/src/plans';
import { api, ApiError, clearPrivate, clearScope, draftList, scopeKey, type Billing, type Connection, type Draft, type Me, type Summary, type Workspace } from './data';
import { Imports, Review, Transactions } from './Imports';
import { Administration, BillingPage, Connections, SettingsPage, Workspaces } from './Workspace';

const sessionStorageKey = 'ledgerleaf.offline-identity';
const navigation = [
  { to: '/app', name: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/app/imports', name: 'Statement imports', icon: FileUp },
  { to: '/app/transactions', name: 'Transactions', icon: ArrowDownUp },
  { to: '/app/connections', name: 'Actual connections', icon: Plug },
  { to: '/app/workspaces', name: 'Workspaces', icon: Building2 },
  { to: '/app/billing', name: 'Plans & billing', icon: CreditCard },
  { to: '/app/settings', name: 'Settings', icon: Settings },
  { to: '/app/admin', name: 'Audit activity', icon: ShieldCheck, audit: true },
];
export type View = {
  me: Me; org: Workspace; billing?: Billing; connections: Connection[]; jobs: Summary[]; drafts: Draft[]; offline: boolean;
  scope: string; refresh: () => Promise<void>; refreshMe: () => Promise<void>; logout: () => Promise<void>;
  request: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
};
const initials = (value: string) => value.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('');
export const day = (value: string) => new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(new Date(value));
export const errorText = (error: unknown) => error instanceof TypeError ? 'The server is unreachable. Check your connection and try again.' : (error as Error).message;

export function Notice({ message, kind = 'error' }: { message: string; kind?: 'error' | 'ok' | 'info' }) {
  return <p className={'notice ' + kind} role={kind === 'error' ? 'alert' : 'status'}>{message}</p>;
}
export function Brand() {
  return <Link className="brand" to="/" aria-label="LedgerLeaf home"><span className="brand-icon"><Leaf size={21} strokeWidth={2.15} /></span>LedgerLeaf<span className="brand-period">.</span></Link>;
}
export function PageHeading({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1>{children && <p>{children}</p>}</div>{action}</div>;
}
export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon">{icon ?? <FolderOpen size={25} />}</span><h3>{title}</h3>{children && <p>{children}</p>}{action}</div>;
}
export function StateTag({ state }: { state: string }) {
  const label = { REVIEW_REQUIRED: 'Needs review', IMPORTED: 'Imported', APPROVED: 'Approved', REJECTED: 'Rejected', NEEDS_RECONCILIATION: 'Needs reconciliation' }[state]
    ?? state.toLowerCase().replaceAll('_', ' ');
  return <span className={'tag ' + state.toLowerCase()}>{label}</span>;
}

function Pricing({ action }: { action: (plan: keyof typeof plans) => ReactNode }) {
  return <div className="pricing-grid">{Object.entries(plans).map(([id, plan]) => <article className={'panel pricing-card ' + (id === 'standard' ? 'accent-card' : '')} key={id}>
    <h3>{plan.label}</h3><div className="price">₹{plan.price}<small> / month</small></div>
    <ul><li><Check size={16} /> Private processing and Actual connector</li>
      <li><Check size={16} /> {plan.members} workspace {plan.members === 1 ? 'member' : 'members'}</li>
      <li><Check size={16} /> {plan.connections} Actual {plan.connections === 1 ? 'connection' : 'connections'}</li>
      <li><Check size={16} /> {plan.ai} assistant messages / month</li>
      {!!plan.storage && <li><Check size={16} /> {plan.imports} shared imports / month</li>}</ul>
    {action(id as keyof typeof plans)}
  </article>)}</div>;
}
export { Pricing };

function Landing({ me }: { me: Me | null }) {
  return <div className="public">
    <header className="public-nav"><Brand /><nav aria-label="Main navigation"><a href="#workflow">How it works</a><a href="#pricing">Pricing</a></nav>
      <div className="public-actions">{!me && <Link className="btn ghost" to="/login">Sign in</Link>}<Link className="btn primary" to={me ? '/app' : '/register'}>{me ? 'Open workspace' : 'Get started'}</Link></div>
    </header>
    <main id="main-content">
      <section className="landing-hero"><div className="landing-copy"><span className="eyebrow"><span></span> LOCAL-FIRST STATEMENT IMPORTS</span>
        <h1>From bank statement<br />to <em>balanced books.</em></h1>
        <p>Turn PDFs and bank exports into transactions you can review and send to Actual Budget. Start on your device, or use a shared workspace to review together.</p>
        <div className="landing-cta"><Link className="btn primary large" to={me ? '/app/imports' : '/register'}><Plus size={19} /> Start importing</Link><a className="btn secondary large" href="#workflow">See how it works</a></div>
        <div className="public-privacy"><LockKeyhole size={15} /> Private mode processes statements in your browser</div>
      </div><div className="landing-visual">
        <div className="visual-decoration circle-one" /><div className="visual-decoration circle-two" />
        <div className="preview-card"><div className="preview-top"><span className="tile-icon green"><FileSpreadsheet size={22} /></span><div><strong>Statement review</strong><small>Synthetic statement example</small></div><span className="tag approved">Ready</span></div>
          <div className="preview-row header"><span>Transaction</span><span>Category</span><span>Amount</span></div>
          <div className="preview-row"><strong>Fern Coffee</strong><span>Dining</span><b>−$12.50</b></div>
          <div className="preview-row"><strong>Studio deposit</strong><span>Income</span><b className="amount-positive">+$850.00</b></div>
          <div className="preview-row"><strong>City Market</strong><span>Groceries</span><b>−$48.32</b></div>
          <div className="preview-footer"><ShieldCheck size={16} /> Reviewed before import</div>
        </div>
      </div></section>
      <section className="landing-section" id="workflow"><p className="eyebrow">THE STATEMENT WORKFLOW</p><h2>Keep every line accounted for.</h2>
        <div className="steps">{[[Upload, 'Bring your statement', 'Choose PDF, CSV, OFX or QFX. Map columns when your bank uses custom headings.'],
          [ShieldCheck, 'Review every transaction', 'Edit categories and amounts, compare balances and confirm suggested transfers.'],
          [Plug, 'Send to Actual Budget', 'Approve your review and verify the imported transactions in your budget.']].map(([Icon, title, description]) => {
          const StepIcon = Icon as typeof Upload;
          return <article key={String(title)}><span className="tile-icon green"><StepIcon size={23} /></span><h3>{String(title)}</h3><p>{String(description)}</p></article>;
        })}</div>
      </section>
      <section className="landing-section pricing-section" id="pricing"><p className="eyebrow">WORKSPACE PLANS</p><h2>A plan for how you work.</h2>
        <Pricing action={() => <Link className="btn secondary full" to={me ? '/app/billing' : '/register'}>{me ? 'View plan' : 'Create account'}</Link>} /></section>
    </main>
    <footer className="public-footer"><Brand /><p>Statement review and import for Actual Budget.</p><Link to={me ? '/app' : '/login'}>{me ? 'Your workspace' : 'Sign in'}</Link></footer>
  </div>;
}

function Auth({ register, refresh }: { register: boolean; refresh: () => Promise<void> }) {
  const navigate = useNavigate();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setError(''); setBusy(true);
    try { await api('/auth/' + (register ? 'register' : 'login'), { method: 'POST', body: fields }); await refresh(); navigate('/app'); }
    catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }
  return <div className="auth-layout"><div className="auth-aside"><Brand /><div><Leaf size={41} /><h1>Make your statements work for you.</h1><p>Review your transactions in one workspace and send them to Actual Budget when you’re ready.</p></div><span><ShieldCheck size={17} /> Private statement processing</span></div>
    <main className="auth-main" id="main-content"><div className="auth-card"><Link className="text-link" to="/">LedgerLeaf home</Link><h2>{register ? 'Create your account' : 'Welcome back'}</h2>
      <p>{register ? 'Start with a free personal workspace.' : 'Sign in to open your statement workspace.'}</p>
      <form onSubmit={submit} className="stack">
        {register && <label>Full name<input name="name" autoComplete="name" required minLength={2} maxLength={80} /></label>}
        <label>Email address<input type="email" name="email" autoComplete="username" placeholder="you@example.com" required /></label>
        <label>Password<input type="password" name="password" autoComplete={register ? 'new-password' : 'current-password'} minLength={10} required /></label>
        {error && <Notice message={error} />}<button className="btn primary full" disabled={busy}>{busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'}</button>
      </form><p>{register ? 'Already have an account?' : 'New to LedgerLeaf?'} <Link className="text-link" to={register ? '/login' : '/register'}>{register ? 'Sign in' : 'Create an account'}</Link></p>
      {!register && <Link className="text-link" to="/forgot-password">Forgot password?</Link>}
    </div></main></div>;
}

function AccountLink({ purpose, refresh }: { purpose: 'forgot' | 'reset' | 'verify'; refresh: () => Promise<void> }) {
  const { hash } = useLocation();
  const code = new URLSearchParams(hash.slice(1)).get('code') ?? '';
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [done, setDone] = useState(false);
  const titles = { forgot: 'Recover your account', reset: 'Set a new password', verify: 'Verify your email' };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      await api('/auth/' + { forgot: 'forgot-password', reset: 'reset-password', verify: 'verify-email' }[purpose],
        { method: 'POST', body: { ...values, ...(purpose === 'forgot' ? {} : { code }) } });
      if (purpose === 'verify') await refresh();
      setDone(true);
    } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }
  return <main className="auth-main" id="main-content"><div className="auth-card">
    <Brand /><h2>{titles[purpose]}</h2>
    {done ? <Notice kind="ok" message={{ forgot: 'If the account exists, a recovery link is available in the development mailbox.',
      reset: 'Password updated. Sign in again with your new password.', verify: 'Your email address is verified.' }[purpose]} /> :
      <form className="stack" onSubmit={submit}>
        {purpose === 'forgot' && <label>Email address<input type="email" name="email" autoComplete="username" required /></label>}
        {purpose === 'reset' && <label>New password<input type="password" name="password" autoComplete="new-password" minLength={10} maxLength={128} required /></label>}
        {!!error && <Notice message={error} />}
        {!code && purpose !== 'forgot' && <Notice message="Open the complete link from the development mailbox." />}
        <button className="btn primary" disabled={busy || (!code && purpose !== 'forgot')}>
          {{ forgot: 'Send recovery link', reset: 'Save new password', verify: 'Verify email' }[purpose]}
        </button>
      </form>}
    <p><Link className="text-link" to={purpose === 'verify' ? '/app/settings' : '/login'}>{purpose === 'verify' ? 'Back to settings' : 'Back to sign in'}</Link></p>
  </div></main>;
}

function Overview({ view }: { view: View }) {
  const waiting = view.drafts.filter((draft) => draft.state === 'REVIEW_REQUIRED').length + view.jobs.filter((job) => job.state === 'REVIEW_REQUIRED').length;
  const stats = [
    { label: 'Statements', value: view.drafts.length + view.jobs.length, icon: FolderOpen, color: 'green', detail: 'In this workspace', to: '/app/imports' },
    { label: 'Needs review', value: waiting, icon: Activity, color: 'amber', detail: 'Ready for your attention', to: '/app/imports' },
    { label: 'Actual connections', value: view.connections.length, icon: Plug, color: 'blue', detail: 'Connected budgets', to: '/app/connections' },
  ];
  const recent = [...view.drafts.map((draft) => ({ title: draft.statement.filename, at: draft.created, state: draft.state, to: '/app/imports/private/' + draft.statement.id })),
    ...view.jobs.map((job) => ({ title: job.filename, at: job.created_at, state: job.state, to: '/app/imports/shared/' + job.id }))]
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5);
  return <>
    <PageHeading title="Overview" action={<Link className="btn primary" to="/app/imports"><Plus size={18} /> New import</Link>}>Keep track of statements, reviews, and your Actual Budget connections.</PageHeading>
    <section className="dashboard-hero"><div className="hero-copy"><span className="hero-label"><Leaf size={14} /> YOUR STATEMENT WORKSPACE</span>
      <h2>Welcome, {view.me.name.split(' ')[0]}.</h2><p>Upload a statement, review the details, and send approved transactions to Actual Budget.</p>
      <Link className="btn hero-btn" to="/app/imports"><Upload size={17} /> Import a statement</Link></div>
      <div className="hero-art" aria-hidden="true"><i /><i /><div className="paper paper-back"><span /><span /></div><div className="paper paper-front"><FileSpreadsheet size={35} strokeWidth={1.4} /><span /><span /><span /></div><span className="hero-check"><Check size={25} /></span></div>
    </section>
    <div className="stats-grid">{stats.map(({ icon: Icon, ...item }) => <Link key={item.label} to={item.to} className="panel stat">
      <span className={'tile-icon ' + item.color}><Icon size={21} /></span><ArrowUpRight className="stat-arrow" size={17} />
      <div><span className="stat-label">{item.label}</span><strong>{item.value}</strong><small>{item.detail}</small></div></Link>)}</div>
    <div className="dashboard-columns"><section className="panel">
      <div className="panel-heading"><div><h2>Recent imports</h2><p>Statements and reviews in this workspace</p></div><Link className="text-link" to="/app/imports">View imports</Link></div>
      {recent.length ? <div className="activity-list">{recent.map((item) => <Link to={item.to} className="activity" key={item.to}>
        <span className="tile-icon green"><FileSpreadsheet size={19} /></span><div><strong>{item.title}</strong><small>{day(item.at)}</small></div><StateTag state={item.state} />
      </Link>)}</div> : <Empty icon={<FileSpreadsheet size={26} />} title="No statements yet" action={<Link className="btn secondary" to="/app/imports"><Plus size={17} /> Start your first import</Link>}>Your uploads and review progress will appear here.</Empty>}
    </section><aside className="side-panels"><section className="panel"><div className="panel-heading"><div><h2>Quick actions</h2><p>Manage your statement workflow</p></div></div>
      <div className="quick-actions">
        <Link to="/app/imports"><span className="tile-icon green"><Upload size={19} /></span><div><strong>Upload a statement</strong><small>PDF, CSV, OFX or QFX</small></div><ArrowUpRight size={16} /></Link>
        <Link to="/app/connections"><span className="tile-icon blue"><Plug size={19} /></span><div><strong>Connect Actual Budget</strong><small>Choose your target budget</small></div><ArrowUpRight size={16} /></Link>
        <Link to="/app/workspaces"><span className="tile-icon amber"><Building2 size={19} /></span><div><strong>Manage workspaces</strong><small>Switch, create, or join</small></div><ArrowUpRight size={16} /></Link>
      </div></section><div className="privacy-card"><ShieldCheck size={22} /><div><strong>Private by choice</strong><p>Private imports stay in this browser until you export them to your device.</p></div></div></aside>
    </div>
  </>;
}

function Assistant({ view, close }: { view: View; close: () => void }) {
  const [messages, setMessages] = useState<Array<{ question: string; answer: string }>>([]);
  const [input, setInput] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  async function send(question: string) {
    if (!question.trim() || busy) return;
    setInput(''); setBusy(true); setError('');
    try { const result = await view.request<{ answer: string }>('/ai', 'POST', { message: question }); setMessages((old) => [...old, { question, answer: result.answer }]); }
    catch (error) { setInput(question); setError(errorText(error)); } finally { setBusy(false); }
  }
  return <aside className="assistant panel" aria-label="Leaf Assistant"><div className="panel-heading"><div><h2><Sparkles size={19} /> Leaf Assistant</h2><p>Deterministic local assistant</p></div><button className="icon-button" aria-label="Close Leaf Assistant" onClick={close}><X size={20} /></button></div>
    <div className="assistant-content" aria-live="polite">{messages.length === 0 && <><p>Ask about statement review, duplicate warnings, or Actual Budget.</p>
      <div className="action-row"><button className="btn secondary" onClick={() => void send('How do duplicates work?')} disabled={busy || view.offline}>How do duplicates work?</button>
        <button className="btn secondary" onClick={() => void send('Summarize recent shared imports')} disabled={busy || view.offline}>Summarize shared imports</button></div></>}
      {messages.map((entry, index) => <div key={index}><p className="chat-question">{entry.question}</p><p className="chat-answer">{entry.answer}</p></div>)}</div>
    <form onSubmit={(event) => { event.preventDefault(); void send(input); }} className="assistant-form"><label className="sr-only" htmlFor="assistant-input">Message</label>
      {error && <Notice message={error} />}<div className="form-inline"><input id="assistant-input" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask Leaf Assistant…" maxLength={1000} /><button className="btn primary" disabled={busy || view.offline}>Send</button></div></form>
  </aside>;
}

function Shell({ me, refreshMe, onLogout }: { me: Me; refreshMe: () => Promise<void>; onLogout: () => void }) {
  const navigate = useNavigate(), location = useLocation();
  const saved = 'ledgerleaf.workspace.' + me.id;
  const [workspace, setWorkspace] = useState(() => localStorage.getItem(saved) ?? '');
  const org = me.workspaces.find((item) => item.id === workspace) ?? me.workspaces[0];
  const [assistant, showAssistant] = useState(false), [menu, showMenu] = useState(false), [alerts, setAlerts] = useState('');
  const [resources, setResources] = useState<{ org?: string; billing?: Billing; connections: Connection[]; jobs: Summary[]; drafts: Draft[] }>({ connections: [], jobs: [], drafts: [] });
  const scope = org ? scopeKey(me.id, org.id) : '';
  const offline = !me.csrf;
  const request = useCallback(<T,>(path: string, method = 'GET', body?: unknown) =>
    api<T>('/organizations/' + org?.id + path, { method, csrf: me.csrf, body }), [org?.id, me.csrf]);
  const refresh = useCallback(async () => {
    if (!org) return;
    if (!org.offline_allowed) await clearScope(scope);
    const drafts = org.offline_allowed ? await draftList(scope) : [];
    if (offline) { setResources({ org: org.id, drafts, connections: [], jobs: [] }); return; }
    const [billing, connections, jobs] = await Promise.allSettled([request<Billing>('/billing'), request<Connection[]>('/connections'), request<Summary[]>('/imports')]);
    setResources({ org: org.id, drafts, billing: billing.status === 'fulfilled' ? billing.value : undefined,
      connections: connections.status === 'fulfilled' ? connections.value : [], jobs: jobs.status === 'fulfilled' ? jobs.value : [] });
  }, [scope, org, offline, request]);
  useEffect(() => { void refresh().catch((error) => setAlerts(errorText(error))); }, [refresh]);
  useEffect(() => { showMenu(false); }, [location.pathname]);
  const logout = async () => {
    await clearPrivate(me.id);
    if (me.csrf) {
      try { await api('/auth/logout', { method: 'POST', csrf: me.csrf }); }
      catch (error) { if (!(error instanceof ApiError && error.status === 401)) throw error; }
    }
    onLogout(); navigate('/login', { replace: true });
  };
  if (!org) return <main className="content"><PageHeading title="No active workspace" /><button className="btn secondary" onClick={() => void logout()}>Sign out</button></main>;
  const visible = resources.org === org.id ? resources : { connections: [], jobs: [], drafts: [], billing: undefined };
  const view = { ...visible, me, org, scope, offline, refresh, refreshMe, request, logout };
  const plan = visible.billing?.subscription.effective;
  const active = [...navigation].reverse().find((item) => item.end ? location.pathname === item.to : location.pathname.startsWith(item.to));
  return <div className="app-shell">
    <a className="skip-link" href="#main-content">Skip to content</a>
    {menu && <button className="mobile-scrim" onClick={() => showMenu(false)} aria-label="Close navigation" />}
    <aside className={'sidebar ' + (menu ? 'open' : '')}><Brand />
      <div className="workspace-select"><span className="workspace-icon">{org.personal ? <Leaf size={20} /> : <Building2 size={19} />}</span><div>
        <label htmlFor="workspace">Workspace</label><select id="workspace" value={org.id} onChange={(event) => {
          const id = event.target.value; setWorkspace(id); localStorage.setItem(saved, id); showAssistant(false); navigate('/app');
        }}>{me.workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><ChevronDown size={15} aria-hidden="true" /></div>
      <nav aria-label="Workspace navigation"><p>WORKSPACE</p>{navigation.slice(0, 4).map(({ name, icon: Icon, to, end }) => <NavLink key={to} to={to} end={end}><Icon size={19} />{name}</NavLink>)}
        <p>MANAGE</p>{navigation.slice(4).filter((item) => !item.audit || can(org.role, 'audit')).map(({ name, icon: Icon, to }) => <NavLink key={to} to={to}><Icon size={19} />{name}</NavLink>)}</nav>
      <div className="sidebar-bottom"><Link className="plan-box" to="/app/billing"><span className="tile-icon green"><CreditCard size={17} /></span><div><strong>{plan ? plans[plan].label + ' plan' : 'Workspace plan'}</strong><small>View plan and usage</small></div><ArrowUpRight size={15} /></Link>
        <div className="sidebar-user"><span className="avatar">{initials(me.name)}</span><div><strong>{me.name}</strong><small>{me.email}</small></div>
          <button className="icon-button" onClick={() => void logout().catch((error) => setAlerts(errorText(error)))} title="Sign out" aria-label="Sign out" disabled={offline}><LogOut size={18} /></button></div></div>
    </aside>
    <div className="main-shell"><header className="topbar"><div><button className="icon-button menu-toggle" aria-label="Open navigation" aria-expanded={menu} onClick={() => showMenu(!menu)}><Menu size={22} /></button>
      <span className="breadcrumb">Workspace <span>/</span> <strong>{active?.name ?? 'Overview'}</strong></span></div>
      <div><button className="btn assistant-trigger" onClick={() => showAssistant(!assistant)} aria-expanded={assistant}><Sparkles size={17} /> <span>Leaf Assistant</span></button>
        <Link className="icon-button" to="/#workflow" aria-label="Workflow help"><CircleHelp size={21} /></Link><Link className="avatar top-avatar" to="/app/settings" aria-label="Account settings">{initials(me.name)}</Link></div>
    </header><main id="main-content" className="content" key={org.id}>
      {offline && <Notice kind="info" message="You’re offline. This workspace’s private drafts are available on this device." />}{alerts && <Notice message={alerts} />}
      <Routes><Route index element={<Overview view={view} />} /><Route path="imports" element={<Imports view={view} />} />
        <Route path="imports/:mode/:id" element={<Review view={view} />} /><Route path="transactions" element={<Transactions view={view} />} />
        <Route path="workspaces" element={<Workspaces view={view} />} /><Route path="connections" element={<Connections view={view} />} />
        <Route path="billing" element={<BillingPage view={view} />} /><Route path="settings" element={<SettingsPage view={view} />} />
        <Route path="admin" element={<Administration view={view} />} /><Route path="*" element={<Navigate to="/app" replace />} /></Routes>
    </main></div>
    {assistant && <Assistant key={org.id} view={view} close={() => showAssistant(false)} />}
  </div>;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null), [loading, setLoading] = useState(true);
  const { hash, pathname } = useLocation();
  useEffect(() => {
    if (hash) window.requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView());
    else window.scrollTo(0, 0);
  }, [hash, pathname]);
  const refreshMe = useCallback(async () => {
    try {
      const user = await api<Me>('/me');
      const previous = localStorage.getItem(sessionStorageKey);
      if (previous) {
        const cached = JSON.parse(previous) as Me;
        if (cached.id === user.id) {
          const allowed = new Set(user.workspaces.filter((org) => org.offline_allowed).map((org) => org.id));
          await Promise.all(cached.workspaces.filter((org) => !allowed.has(org.id)).map((org) => clearScope(scopeKey(user.id, org.id))));
        }
      }
      localStorage.setItem(sessionStorageKey, JSON.stringify({ ...user, csrf: undefined }));
      setMe(user);
    } catch (error) {
      const saved = localStorage.getItem(sessionStorageKey);
      if (error instanceof ApiError && error.status === 401) {
        localStorage.removeItem(sessionStorageKey); setMe(null);
      } else if (saved) {
        const cached = JSON.parse(saved) as Me;
        if (new Date(cached.expires).getTime() > Date.now()) setMe({ ...cached, workspaces: cached.workspaces.filter((org) => org.offline_allowed) });
      }
    } finally { setLoading(false); }
  }, []);
  useEffect(() => {
    void refreshMe();
    const offline = () => setMe((user) => user ? { ...user, csrf: undefined, workspaces: user.workspaces.filter((org) => org.offline_allowed) } : user);
    const online = () => void refreshMe();
    window.addEventListener('online', online); window.addEventListener('offline', offline);
    return () => { window.removeEventListener('online', online); window.removeEventListener('offline', offline); };
  }, [refreshMe]);
  return <Routes><Route path="/" element={<Landing me={me} />} /><Route path="/login" element={<Auth key="login" register={false} refresh={refreshMe} />} />
    <Route path="/register" element={<Auth key="register" register refresh={refreshMe} />} />
    <Route path="/forgot-password" element={<AccountLink key="forgot" purpose="forgot" refresh={refreshMe} />} />
    <Route path="/reset-password" element={<AccountLink key="reset" purpose="reset" refresh={refreshMe} />} />
    <Route path="/verify-email" element={<AccountLink key="verify" purpose="verify" refresh={refreshMe} />} />
    <Route path="/app/*" element={loading ? <div className="loading">Opening your workspace…</div> : me ? <Shell key={me.id} me={me} refreshMe={refreshMe} onLogout={() => { localStorage.removeItem(sessionStorageKey); setMe(null); }} /> : <Navigate to="/login" replace />} />
    <Route path="*" element={<Navigate to="/" replace />} /></Routes>;
}
