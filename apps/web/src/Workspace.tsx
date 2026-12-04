import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Building2, CreditCard, KeyRound, Leaf, LockKeyhole, Plug, Plus, ShieldCheck, Users } from 'lucide-react';
import { can, plans, type Plan, type Role } from '../../../packages/core/src/plans';
import { day, Empty, errorText, Notice, PageHeading, Pricing, StateTag, type View } from './App';
import { api, clearScope, download } from './data';

function useAction() {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const run = async (action: () => Promise<string | void>) => {
    setBusy(true); setError(''); setSuccess('');
    try { setSuccess(await action() ?? ''); } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  };
  const feedback = <>{error && <Notice message={error} />}{success && <Notice kind="ok" message={success} />}</>;
  return { busy, run, feedback };
}
const fields = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget));
};

type Member = { id: string; name: string; email: string; role: Role; status: string };
export function Workspaces({ view }: { view: View }) {
  const [members, setMembers] = useState<Member[]>([]), [invite, setInvite] = useState(''), [queryError, setQueryError] = useState('');
  const action = useAction();
  const invitationCode = new URLSearchParams(useLocation().hash.slice(1)).get('code') ?? '';
  const manage = can(view.org.role, 'members') && !view.offline;
  const request = view.request;
  const refresh = useCallback(async () => {
    if (manage) setMembers(await request<Member[]>('/members'));
  }, [manage, request]);
  useEffect(() => { void refresh().catch((error) => setQueryError(errorText(error))); }, [refresh]);
  const mutate = (path: string, body: object) => api('/organizations' + path, { method: 'POST', csrf: view.me.csrf, body });
  const change = (id: string, verb: string, role?: string) => action.run(async () => {
    await request('/members/' + id, 'PATCH', { action: verb, role }); await refresh(); await view.refreshMe();
    return 'Membership updated.';
  });
  return <><PageHeading title="Workspaces">Manage access to personal and team statements.</PageHeading>{action.feedback}{queryError && <Notice message={queryError} />}
    <div className="dashboard-columns"><section className="panel">
      <div className="panel-heading"><div><h2>Your workspaces</h2><p>Switch workspaces using the sidebar selector.</p></div><span className="tile-icon green"><Building2 size={22} /></span></div>
      <div className="activity-list">{view.me.workspaces.map((org) => <div className="activity" key={org.id}><span className="tile-icon green">{org.personal ? <Leaf size={19} /> : <Building2 size={19} />}</span>
        <div><strong>{org.name}</strong><small>{org.personal ? 'Personal workspace' : 'Team workspace'}</small></div><span className="tag">{org.role}</span></div>)}</div>
    </section><section className="panel"><div className="panel-heading"><div><h2>Create or join</h2><p>Set up a team or use a code to join.</p></div></div>
      <div className="section-body stack">
        <form className="stack" onSubmit={(event) => { const body = fields(event); void action.run(async () => { await mutate('', body); await view.refreshMe(); return 'Workspace created. Select it in the sidebar.'; }); }}>
          <label>Workspace name<input name="name" required minLength={2} maxLength={100} /></label><button className="btn primary" disabled={action.busy || view.offline}><Plus size={17} /> Create workspace</button></form>
        <form className="stack ruled" onSubmit={(event) => { const body = fields(event); void action.run(async () => { await mutate('/join', body); return 'Membership request sent for review.'; }); }}>
          <label>Workspace join code<input name="code" required placeholder="Workspace code" /></label><button className="btn secondary" disabled={action.busy || view.offline}>Request membership</button></form>
        <form className="stack ruled" onSubmit={(event) => { const body = fields(event); void action.run(async () => { await mutate('/invitations/accept', body); await view.refreshMe(); return 'Invitation accepted. Select the workspace in the sidebar.'; }); }}>
          <label>Invitation code<input name="code" required placeholder="Invitation code" defaultValue={invitationCode} /></label><button className="btn secondary" disabled={action.busy || view.offline}>Accept invitation</button></form>
      </div></section></div>
    {manage && <section className="panel history-panel"><div className="panel-heading"><div><h2>{view.org.name} members</h2><p>Review memberships and manage roles.</p></div><Users size={21} /></div>
      <div className="section-body stack">
        {!view.org.personal && view.org.join_code && <label>Share this workspace join code<input readOnly value={view.org.join_code} onFocus={(event) => event.target.select()} /></label>}
        {!view.org.personal && <form className="form-grid three" onSubmit={(event) => { const body = fields(event); void action.run(async () => {
          const result = await request<{ code: string }>('/invitations', 'POST', body); setInvite(result.code); return 'Invitation created. Share the code with this email address.';
        }); }}><label>Invite email<input name="email" type="email" required /></label><label>Invite role<select name="role" defaultValue="member">
          {['viewer', 'member', 'reviewer', ...(view.org.role === 'owner' ? ['admin'] : [])].map((role) => <option key={role}>{role}</option>)}</select></label>
          <button className="btn primary aligned" disabled={action.busy}>Generate invitation</button></form>}
        {invite && <label>Invitation code<input readOnly value={invite} onFocus={(event) => event.target.select()} /></label>}
      </div>
      <div className="table-wrap"><table><thead><tr><th>Member</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{members.map((member) => {
          const editable = member.id !== view.me.id && member.role !== 'owner' && (member.role !== 'admin' || view.org.role === 'owner');
          return <tr key={member.id}><td><strong>{member.name}</strong><small>{member.email}</small></td><td>{editable && member.status === 'active' ? <select aria-label={member.name + ' role'} value={member.role} disabled={action.busy} onChange={(event) => void change(member.id, 'role', event.target.value)}>
            {['viewer', 'member', 'reviewer', ...(view.org.role === 'owner' ? ['admin'] : [])].map((role) => <option key={role}>{role}</option>)}</select> : member.role}</td><td><StateTag state={member.status} /></td>
            <td><div className="action-row table-actions">{editable && <>
              {member.status !== 'active' && <button className="btn secondary compact" disabled={action.busy} onClick={() => void change(member.id, 'approve')}>Approve</button>}
              {member.status === 'pending' && <button className="btn secondary compact" disabled={action.busy} onClick={() => void change(member.id, 'reject')}>Reject</button>}
              {member.status === 'active' && <button className="btn secondary compact" disabled={action.busy} onClick={() => void change(member.id, 'suspend')}>Suspend</button>}
              {member.status === 'active' && view.org.role === 'owner' && <button className="btn secondary compact" disabled={action.busy} onClick={() => { if (window.confirm('Transfer ownership to ' + member.name + '?')) void change(member.id, 'transfer'); }}>Transfer ownership</button>}
              <button className="btn danger compact" disabled={action.busy} onClick={() => { if (window.confirm('Remove ' + member.name + ' from this workspace?')) void change(member.id, 'remove'); }}>Remove</button>
            </>}</div></td></tr>;
        })}</tbody></table></div></section>}
  </>;
}

export function Connections({ view }: { view: View }) {
  const action = useAction();
  const [budgets, setBudgets] = useState<Array<{ id: string; name: string }>>([]);
  const [password, setPassword] = useState(''), [budgetId, setBudget] = useState('');
  const canManage = can(view.org.role, 'connections') && !view.offline;
  return <><PageHeading title="Actual connections">Connect a budget for verified transaction imports.</PageHeading>{action.feedback}
    <div className="dashboard-columns"><section className="panel"><div className="panel-heading"><div><h2>Connected budgets</h2><p>Account and category information comes from Actual Budget.</p></div><span className="tile-icon green"><Plug size={22} /></span></div>
      {view.connections.length ? <div className="activity-list">{view.connections.map((item) => <div className="activity connection-row" key={item.id}><span className="tile-icon green"><Plug size={19} /></span>
        <div><strong>{item.label}</strong><small>{item.currency} · {item.accounts.length} accounts · {item.categories.length} categories</small>
          <small>{item.accounts.map(({ name }) => name).join(', ')}</small></div>
        {canManage && <button className="btn danger compact" disabled={action.busy} onClick={() => { if (window.confirm('Disconnect ' + item.label + '?')) void action.run(async () => {
          await view.request('/connections/' + item.id, 'DELETE'); await view.refresh(); return 'Budget disconnected.';
        }); }}>Disconnect</button>}</div>)}</div>
        : <Empty icon={<Plug size={27} />} title="No budgets connected">Add the local Actual server to use shared imports.</Empty>}
    </section>{canManage && <section className="panel"><div className="panel-heading"><div><h2>Add a connection</h2><p>Use the Actual server configured for this instance.</p></div></div>
      <div className="section-body stack"><form className="stack" onSubmit={(event) => { event.preventDefault(); void action.run(async () => {
        const result = await view.request<{ budgets: Array<{ name: string; id: string }> }>('/connections/discover', 'POST', { password });
        setBudgets(result.budgets); setBudget(result.budgets[0]?.id ?? '');
        return result.budgets.length ? 'Choose a budget to finish setup.' : 'Actual connected. Create a budget on that server first.';
      }); }}><label>Actual server password<input type="password" value={password} autoComplete="off" required onChange={(event) => { setPassword(event.target.value); setBudgets([]); }} /></label>
        <button className="btn secondary" disabled={action.busy}>Discover budgets</button></form>
        {budgets.length > 0 && <form className="stack ruled" onSubmit={(event) => {
          const body = fields(event); void action.run(async () => {
            await view.request('/connections', 'POST', { ...body, budgetId, password }); await view.refresh();
            setBudgets([]); setBudget(''); setPassword(''); return 'Actual Budget connected.';
          });
        }}><label>Budget<select aria-label="Budget" value={budgetId} onChange={(event) => setBudget(event.target.value)}>{budgets.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Connection name<input name="label" defaultValue="Actual Budget" maxLength={100} required /></label>
          <div className="form-grid two"><label>Currency<input name="currency" defaultValue="USD" maxLength={3} minLength={3} required /></label>
            <label>Budget encryption password<input name="budgetPassword" type="password" placeholder="Optional" autoComplete="off" /></label></div>
          <button className="btn primary" disabled={action.busy || !budgetId}><Plug size={18} /> Save connection</button></form>}
      </div></section>}</div>
    <div className="privacy-card standalone"><LockKeyhole size={22} /><div><strong>Import a private draft with the connector</strong><p>Download the approved package from its review screen, then use the local connector to preview, commit, and generate a receipt on your device.</p></div></div>
  </>;
}

export function BillingPage({ view }: { view: View }) {
  const action = useAction();
  const [selection, select] = useState<Plan>();
  const [scenario, setScenario] = useState('renew');
  const current = view.billing?.subscription.effective ?? 'free';
  const allowed = can(view.org.role, 'billing') && !view.offline && !!view.billing;
  const limits = plans[current];
  return <><PageHeading title="Plans & billing">Compare plans and see this workspace’s monthly usage.</PageHeading>{action.feedback}
    <section className="panel billing-status"><div className="panel-heading"><div><h2><CreditCard size={20} /> {limits.label} plan</h2><p>{view.billing?.provider ?? 'Workspace billing'}</p></div><StateTag state={view.billing?.subscription.status ?? 'unavailable'} /></div>
      <div className="section-body meter-grid">{(['imports', 'ai', 'ocr'] as const).map((meter) => {
        const count = view.billing?.usage.find((usage) => usage.meter === meter)?.count ?? 0;
        return <div key={meter}><strong>{{ imports: 'Managed imports', ai: 'Assistant messages', ocr: 'OCR pages' }[meter]}</strong><small>{count} / {limits[meter]}</small>
          <progress aria-label={meter + ' usage'} value={count} max={limits[meter] || 1} /></div>;
      })}</div></section>
    <Pricing action={(id) => <button className={'btn full ' + (id === 'standard' ? 'primary' : 'secondary')} disabled={id === current || !allowed || action.busy} onClick={() => select(id)}>{id === current ? 'Current plan' : 'Choose ' + plans[id].label}</button>} />
    {selection && <section className="panel history-panel"><div className="panel-heading"><div><h2>Simulated checkout</h2><p>Change this workspace to {plans[selection].label}. No money will be collected.</p></div></div>
      <div className="section-body action-row"><button className="btn secondary" onClick={() => select(undefined)}>Cancel</button><button className="btn primary" disabled={action.busy} onClick={() => void action.run(async () => {
        await view.request('/billing/checkout', 'POST', { plan: selection }); select(undefined); await view.refresh(); return 'Workspace plan updated after webhook verification.';
      })}>Confirm simulated change</button></div></section>}
    {allowed && view.billing?.subscription.plan !== 'free' && <section className="panel history-panel section-body stack">
      <details><summary>Simulate subscription events</summary><div className="form-grid two">
        <label>Subscription event<select value={scenario} onChange={(event) => setScenario(event.target.value)}>
          <option value="renew">Successful renewal</option><option value="decline">Failed payment and grace period</option>
          <option value="halt">Halt after failed renewal</option><option value="cancel">Cancel subscription</option><option value="expire">Expire subscription</option>
        </select></label><button className="btn secondary aligned" disabled={action.busy} onClick={() => void action.run(async () => {
          await view.request('/billing/checkout', 'POST', { scenario }); await view.refresh(); return 'The signed simulation updated this workspace’s subscription.';
        })}>Run simulation</button>
      </div></details></section>}
  </>;
}

export function SettingsPage({ view }: { view: View }) {
  const action = useAction();
  const [dark, setDark] = useState(() => localStorage.getItem('ledgerleaf.theme') === 'dark');
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; localStorage.setItem('ledgerleaf.theme', dark ? 'dark' : 'light'); }, [dark]);
  return <><PageHeading title="Settings">Manage your account, workspace privacy, and device preferences.</PageHeading>{action.feedback}
    <div className="dashboard-columns"><section className="panel"><div className="panel-heading"><div><h2>Account security</h2><p>{view.me.email}</p></div><span className="tile-icon green"><KeyRound size={22} /></span></div>
      <div className="section-body stack"><p className="muted">{view.me.emailVerified ? 'Email verified' : 'Email verification pending'} · Local identity provider</p>
        {!view.me.emailVerified && <button className="btn secondary" disabled={action.busy || view.offline} onClick={() => void action.run(async () => {
          await api('/auth/send-verification', { method: 'POST', csrf: view.me.csrf }); return 'Open the verification link in the development mailbox.';
        })}>Send verification link</button>}
        <button className="btn secondary" disabled={action.busy || view.offline} onClick={() => void action.run(async () => {
          await api('/auth/revoke', { method: 'POST', csrf: view.me.csrf }); return 'Other sessions were signed out.';
        })}>Sign out other sessions</button>
        <button className="btn secondary" disabled={action.busy || view.offline} onClick={() => void action.run(view.logout)}>Sign out of LedgerLeaf</button>
      </div></section><section className="panel"><div className="panel-heading"><div><h2>Privacy and appearance</h2><p>Preferences for this browser and workspace.</p></div><span className="tile-icon green"><ShieldCheck size={22} /></span></div>
        <div className="section-body stack"><label className="inline-label"><input type="checkbox" checked={dark} onChange={(event) => setDark(event.target.checked)} /> Dark appearance</label>
          <label className="inline-label"><input type="checkbox" checked={view.org.offline_allowed} disabled={!can(view.org.role, 'manage') || view.offline || action.busy}
            onChange={(event) => { const offlineAllowed = event.target.checked; if (offlineAllowed || window.confirm('Disable browser drafts for this workspace? Saved browser drafts will be removed after clients refresh.')) void action.run(async () => {
              await view.request('/settings', 'PATCH', { offlineAllowed }); await view.refreshMe(); return 'Offline workspace policy updated.';
            }); }} /> Allow private drafts in this workspace</label>
          <p className="muted">Private drafts are saved in browser storage under your account and workspace. Signing out clears your private drafts on this device.</p>
          <button className="btn danger" disabled={action.busy || !view.drafts.length} onClick={() => { if (window.confirm('Delete all private drafts in this workspace from this browser?')) void action.run(async () => {
            await clearScope(view.scope); await view.refresh(); return 'Private drafts cleared on this device.';
          }); }}>Clear this workspace’s private drafts</button>
        </div></section></div>
  </>;
}

type Audit = { id: string; action: string; resource?: string; created_at: string };
export function Administration({ view }: { view: View }) {
  const [audit, setAudit] = useState<Audit[]>([]), [error, setError] = useState('');
  const allowed = can(view.org.role, 'audit') && !view.offline;
  useEffect(() => {
    if (!allowed) return;
    let active = true;
    void view.request<Audit[]>('/audit').then((items) => { if (active) setAudit(items); }).catch((error) => { if (active) setError(errorText(error)); });
    return () => { active = false; };
  }, [allowed, view.request]);
  return <><PageHeading title="Audit activity" action={allowed && view.billing?.subscription.effective === 'premium' &&
    <button className="btn secondary" onClick={() => void view.request('/audit/export').then((data) => download('ledgerleaf-audit.json', data))
      .catch((error) => setError(errorText(error)))}>Export audit events</button>}>Review recent account and import changes in this workspace.</PageHeading>
    {error && <Notice message={error} />}<section className="panel"><div className="panel-heading"><div><h2>Workspace audit log</h2><p>Up to 100 recent events</p></div><ShieldCheck size={22} /></div>
      {allowed && audit.length ? <div className="table-wrap"><table><thead><tr><th>Action</th><th>Date</th><th>Resource</th></tr></thead><tbody>
        {audit.map((entry) => <tr key={entry.id}><td><strong>{entry.action.replaceAll('.', ' ').replaceAll('_', ' ')}</strong></td><td>{day(entry.created_at)}</td><td className="mono">{entry.resource ?? '—'}</td></tr>)}</tbody></table></div>
        : <Empty icon={<ShieldCheck size={25} />} title={allowed ? 'No events yet' : 'Audit log unavailable'} action={!allowed && <Link to="/app" className="btn secondary">Return to overview</Link>} />}
    </section></>;
}
