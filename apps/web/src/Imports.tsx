import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowDownUp, Check, ChevronLeft, Cloud, Download, FileSpreadsheet, FileUp, LockKeyhole, Trash2, Upload } from 'lucide-react';
import { approvedLines, categories, flagLines, formatMoney, maxFileBytes, optionsSchema, parseMoney, reconcile, type Line, type Mapping, type Statement } from '../../../packages/core/src/ledger';
import { can } from '../../../packages/core/src/plans';
import { day, Empty, errorText, Notice, PageHeading, StateTag, type View } from './App';
import { browserParse, deleteDraft, download, draftList, importHistory, putDraft, readReceipt, type Draft, type Job } from './data';

const files = ['PDF', 'CSV', 'OFX', 'QFX'];
const mappedFields = [
  ['date', 'Date'], ['description', 'Description'], ['amount', 'Signed amount'], ['debit', 'Debit'], ['credit', 'Credit'],
  ['account', 'Account'], ['currency', 'Currency'], ['id', 'External ID'],
] as const;
const activeJobs = ['CREATED', 'VALIDATING', 'EXTRACTING', 'NORMALIZING', 'IMPORTING'];
const moneyNumber = (amount: number, currency: string) => formatMoney(amount, currency).replace(/[^0-9.-]/g, '');
const pageSize = 40;
const matches = (line: Line, search: string) =>
  [line.description, line.category, line.sourceAccount].some((value) => value.toLowerCase().includes(search));

function ColumnMapping({ headers, mapping, update }: { headers: string[]; mapping: Partial<Mapping>; update: (mapping: Partial<Mapping>) => void }) {
  return <fieldset className="mapping"><legend>Map CSV columns</legend><div className="form-grid three">
    {mappedFields.map(([key, title]) => <label key={key}>{title}<select aria-label={title + ' column'} value={mapping[key] ?? ''} onChange={(event) => update({ ...mapping, [key]: event.target.value })}>
      <option value="">Choose column</option>{headers.map((header) => <option key={header}>{header}</option>)}</select></label>)}
  </div></fieldset>;
}

export function Imports({ view }: { view: View }) {
  const navigate = useNavigate();
  const canPrivate = view.org.offline_allowed && can(view.org.role, 'write');
  const canShared = !view.offline && view.billing?.subscription.effective !== undefined && view.billing.subscription.effective !== 'free' && can(view.org.role, 'write');
  const [mode, setMode] = useState<'private' | 'shared'>(canPrivate ? 'private' : 'shared');
  const [file, setFile] = useState<File>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [headers, setHeaders] = useState<string[]>([]), [mapping, setMapping] = useState<Partial<Mapping>>({});
  const [dragging, setDragging] = useState(false);
  const [manualRows, setManualRows] = useState('');
  const history = [...view.drafts.map((draft) => ({ id: draft.statement.id, title: draft.statement.filename, mode: 'private', count: draft.statement.lines.length,
    at: draft.created, state: draft.state })), ...view.jobs.map((job) => ({ id: job.id, title: job.filename, mode: 'shared',
    count: job.count, at: job.created_at, state: job.state }))].sort((a, b) => b.at.localeCompare(a.at));
  const select = (chosen?: File) => { setFile(chosen); setError(''); setHeaders([]); setMapping({}); };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || busy || (mode === 'private' ? !canPrivate : !canShared)) return;
    if (!file.size || file.size > maxFileBytes) { setError('Choose a nonempty statement up to 12 MB.'); return; }
    const values = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true); setError('');
    try {
      const options = optionsSchema.parse({ ...values, mapping: headers.length ? mapping : undefined });
      if (mode === 'shared') {
        const query = new URLSearchParams({ filename: file.name, account: options.account, currency: options.currency, dateOrder: options.dateOrder,
          encoding: options.encoding, decimal: options.decimal });
        const result = await view.request<{ id: string }>('/imports?' + query.toString(), 'POST', file);
        navigate('/app/imports/shared/' + result.id);
      } else {
        const result = await browserParse(file, options);
        if (!result.statement) {
          if (result.headers?.length) setHeaders(result.headers);
          setError(result.error ?? 'The file could not be processed.'); return;
        }
        const statement = result.statement;
        statement.lines = flagLines(statement.lines, importHistory(await draftList(view.scope)));
        await putDraft({ key: view.scope + '/' + statement.id, scope: view.scope, created: statement.created, state: 'REVIEW_REQUIRED', statement });
        navigate('/app/imports/private/' + statement.id);
      }
      await view.refresh();
    } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }
  return <>
    <PageHeading title="Statement imports">Upload a new statement or pick up an existing review.</PageHeading>
    <div className="import-grid"><section className="panel">
      <div className="panel-heading"><div><h2>New statement</h2><p>Choose how you want to process your file.</p></div><span className="tile-icon green"><FileUp size={22} /></span></div>
      <form className="section-body stack" onSubmit={submit}>
        <fieldset className="mode-options"><legend className="sr-only">Processing mode</legend>
          <label className={mode === 'private' ? 'chosen' : ''}><input type="radio" name="mode" checked={mode === 'private'} disabled={!canPrivate || busy} onChange={() => { setMode('private'); setHeaders([]); }} />
            <LockKeyhole size={18} /><span><strong>Private on this device</strong><small>Browser storage and offline review</small></span></label>
          <label className={mode === 'shared' ? 'chosen' : ''}><input type="radio" name="mode" checked={mode === 'shared'} disabled={!canShared || busy} onChange={() => { setMode('shared'); setHeaders([]); }} />
            <Cloud size={19} /><span><strong>Shared workspace</strong><small>{canShared ? 'Upload for team review' : 'Available on Standard and Premium'}</small></span></label>
        </fieldset>
        {!canPrivate && !canShared && <Notice kind="info" message="Your role, workspace policy, or plan prevents statement creation here." />}
        <label className={'dropzone ' + (dragging ? 'dragging' : '')}
          onDragOver={(event) => { event.preventDefault(); if (!busy) setDragging(true); }} onDragLeave={() => setDragging(false)}
          onDrop={(event) => { event.preventDefault(); setDragging(false); if (!busy && (canPrivate || canShared)) select(event.dataTransfer.files[0]); }}>
          <span className="tile-icon green"><Upload size={24} /></span><strong>{file ? file.name : 'Choose or drop a statement'}</strong>
          <small>{file ? `${Math.ceil(file.size / 1024).toLocaleString()} KB · Choose again to replace` : 'PDF, CSV, OFX or QFX · Up to 12 MB'}</small>
          <input type="file" aria-label="Choose statement file" accept=".pdf,.csv,.ofx,.qfx" onChange={(event) => select(event.target.files?.[0])} disabled={busy || (!canPrivate && !canShared)} />
        </label>
        <div className="form-grid three"><label>Source account<input name="account" defaultValue="Checking" maxLength={240} required /></label>
          <label>Default currency<input name="currency" defaultValue="USD" minLength={3} maxLength={3} required /></label>
          <label>Numeric date order<select name="dateOrder"><option value="mdy">Month / day / year</option><option value="dmy">Day / month / year</option></select></label>
        </div>
        <details><summary>Import options</summary><div className="form-grid two"><label>Text encoding<select name="encoding">
          <option value="auto">Automatic</option><option value="utf-8">UTF-8</option><option value="windows-1252">Windows-1252</option>
          <option value="utf-16le">UTF-16 little endian</option><option value="utf-16be">UTF-16 big endian</option>
        </select></label><label>Decimal separator<select name="decimal"><option value="point">Point (12.50)</option><option value="comma">Comma (12,50)</option></select></label></div></details>
        <details><summary>Enter transactions as CSV</summary><div className="stack">
          <label>Statement rows<textarea rows={4} placeholder={'Date,Description,Amount\n2026-01-31,Example,-10.00'} value={manualRows}
            onChange={(event) => setManualRows(event.target.value)} /></label>
          <button type="button" className="btn secondary" disabled={!manualRows.trim() || busy || (!canPrivate && !canShared)} onClick={() => {
            select(new File([manualRows], 'manual-statement.csv', { type: 'text/csv' })); setManualRows('');
          }}>Use these rows</button></div></details>
        {headers.length > 0 && <ColumnMapping headers={headers} mapping={mapping} update={setMapping} />}
        {error && <Notice message={error} />}
        <div className="form-footer"><span className="muted"><LockKeyhole size={15} /> {mode === 'private' ? 'Processed on this device' : 'File is sent to this workspace’s server'}</span>
          <button className="btn primary" disabled={!file || busy || (mode === 'private' ? !canPrivate : !canShared)}><Upload size={17} /> {busy ? 'Processing…' : 'Process statement'}</button></div>
      </form>
    </section><aside className="side-panels"><section className="panel"><div className="panel-heading"><div><h2>Supported formats</h2><p>Import directly from your bank export.</p></div></div>
      <div className="section-body"><div className="format-list">{files.map((format) => <span key={format}>{format}</span>)}</div>
        <p className="muted">Use a text-based PDF for local extraction. If your CSV uses different headings, LedgerLeaf will ask you to map its columns.</p></div>
    </section><div className="privacy-card"><ShieldIcon /><div><strong>Review before you commit</strong><p>You can check source details, update categories, and exclude duplicate transactions before approval.</p></div></div></aside></div>
    <section className="panel history-panel"><div className="panel-heading"><div><h2>Import history</h2><p>Private drafts on this device and shared workspace imports</p></div></div>
      {history.length ? <div className="table-wrap"><table><thead><tr><th scope="col">Statement</th><th scope="col">Mode</th><th scope="col">Added</th><th scope="col">Transactions</th><th scope="col">Status</th></tr></thead>
        <tbody>{history.map((row) => <tr key={row.mode + row.id}><td><Link className="text-link" to={`/app/imports/${row.mode}/${row.id}`}>{row.title}</Link></td><td>{row.mode === 'private' ? 'Private' : 'Shared'}</td><td>{day(row.at)}</td><td>{row.count ?? '—'}</td><td><StateTag state={row.state} /></td></tr>)}</tbody></table></div>
        : <Empty title="Your import history is empty">Processed statements will appear here.</Empty>}</section>
  </>;
}
function ShieldIcon() { return <LockKeyhole size={22} />; }

export function Review({ view }: { view: View }) {
  const { mode, id } = useParams();
  const navigate = useNavigate();
  const localMode = mode === 'private';
  const [draft, setDraft] = useState<Draft>(), [job, setJob] = useState<Job>(), [statement, setStatement] = useState<Statement>();
  const [error, setError] = useState(''), [success, setSuccess] = useState(''), [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(new Set<string>()), [page, setPage] = useState(0);
  const [search, setSearch] = useState(''), [attentionOnly, setAttentionOnly] = useState(false);
  const [invalidAmounts, setInvalidAmounts] = useState<Record<string, string>>({});
  const [opening, setOpening] = useState(''), [closing, setClosing] = useState('');
  const [connection, setConnection] = useState(''), [mapping, setMapping] = useState<Record<string, string>>({});
  const [columns, setColumns] = useState<Partial<Mapping>>({});
  const current = localMode ? draft : job;
  const state = current?.state;
  const currency = statement?.balanceCurrency ?? statement?.lines[0]?.currency ?? 'USD';
  const balance = useMemo(() => statement && reconcile(statement), [statement]);
  const canEdit = state === 'REVIEW_REQUIRED' && can(view.org.role, 'write');
  const mayApprove = localMode ? can(view.org.role, 'write') : can(view.org.role, 'approve');
  const selectedConnection = view.connections.find((item) => item.id === connection);
  const sourceAccounts = useMemo(() => [...new Set(statement?.lines.filter((line) => !line.excluded).map((line) => line.sourceAccount))], [statement]);
  const included = useMemo(() => statement?.lines.filter((line) => !line.excluded).length ?? 0, [statement]);
  const filtered = useMemo(() => statement?.lines.filter((line) => matches(line, search.trim().toLowerCase()) &&
    (!attentionOnly || line.duplicate || line.transfer || Object.hasOwn(invalidAmounts, line.id))) ?? [], [statement, search, attentionOnly, invalidAmounts]);
  const invalidCount = Object.keys(invalidAmounts).length;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const request = view.request;

  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const updateStatement = (next: Statement | null) => {
          if (!next) return;
          const unit = next.balanceCurrency ?? next.lines[0].currency;
          setStatement(next);
          setOpening(next.opening === undefined ? '' : moneyNumber(next.opening, unit));
          setClosing(next.closing === undefined ? '' : moneyNumber(next.closing, unit));
        };
        if (localMode) {
          const item = view.org.offline_allowed ? (await draftList(view.scope)).find((entry) => entry.statement.id === id) : undefined;
          if (!active) return;
          if (!item) { setError('This draft could not be found in the current workspace.'); return; }
          setDraft(item); updateStatement(item.statement);
        } else {
          const item = await request<Job>('/imports/' + id);
          if (!active) return;
          setJob(item); updateStatement(item.statement);
          if (activeJobs.includes(item.state)) timer = setTimeout(() => void update(), 900);
        }
      } catch (error) { if (active) setError(errorText(error)); }
    };
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [id, localMode, view.scope, view.org.offline_allowed, request]);

  function edit(line: Line, next: Partial<Line>) {
    setDirty((old) => new Set(old).add(line.id));
    setStatement((old) => old ? { ...old, balanceConfirmed: false, lines: old.lines.map((item) => item.id === line.id ? { ...item, ...next } : item) } : old);
  }
  function confirmTransfer(line: Line, confirmed: boolean) {
    if (!line.transfer) return;
    const other = line.transfer.id;
    setDirty((old) => new Set(old).add(line.id).add(other));
    setStatement((old) => old ? { ...old, lines: old.lines.map((item) =>
      item.transfer && (item.id === line.id || item.id === other) ? { ...item, transfer: { ...item.transfer, confirmed } } : item) } : old);
  }
  const onAction = async (action: string) => {
    if (busy) return;
    if (invalidCount && (action === 'save' || action === 'approve')) return;
    setBusy(true); setError(''); setSuccess('');
    try {
      const editable = statement && canEdit ? { ...statement, opening: opening ? parseMoney(opening, currency) : undefined,
        closing: closing ? parseMoney(closing, currency) : undefined } : statement;
      if (localMode && draft && editable) {
        const records = importHistory(await draftList(view.scope));
        const next = { ...draft, statement: { ...editable, lines: flagLines(editable.lines, records) } };
        if (action === 'approve') { approvedLines(next.statement); next.state = 'APPROVED'; }
        else if (action === 'reopen') next.state = 'REVIEW_REQUIRED';
        else if (action === 'delete') { await deleteDraft(draft.key); await view.refresh(); navigate('/app/imports'); return; }
        await putDraft(next); setDraft(next); setStatement(next.statement); setDirty(new Set());
      } else if (job) {
        let version = job.version;
        if (editable && canEdit && (action === 'save' || action === 'approve')) {
          const updated = await request<Job>('/imports/' + id, 'PATCH', { version, opening: editable.opening ?? null, closing: editable.closing ?? null,
            balanceConfirmed: editable.balanceConfirmed, lines: editable.lines.filter((line) => dirty.has(line.id)).map((line) => ({ ...line, transferConfirmed: line.transfer?.confirmed })) });
          setJob(updated); setStatement(updated.statement ?? undefined); setDirty(new Set()); version = updated.version;
        }
        if (action !== 'save') {
          if (action === 'remap') await request('/imports/' + id + '/remap', 'POST', { mapping: columns, version });
          else await request('/imports/' + id + '/action', 'POST', { action, version, connection: connection || undefined, mapping });
          let updated = await request<Job>('/imports/' + id);
          setJob(updated); setStatement(updated.statement ?? undefined);
          for (let attempt = 0; activeJobs.includes(updated.state) && attempt < 35; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 800));
            updated = await request<Job>('/imports/' + id);
            setJob(updated); setStatement(updated.statement ?? undefined);
          }
        }
      }
      if (action === 'save') setSuccess('Review saved.');
      if (action === 'approve') setSuccess('Statement approved.');
      await view.refresh();
    } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  };
  async function receipt(file?: File) {
    if (!file || !draft) return;
    try {
      const result = await readReceipt(file);
      if (result.statementId !== draft.statement.id || result.mode !== 'commit' || result.verified < 1 || result.verified !== result.planned) {
        throw new Error('Use the verified commit receipt for this statement.');
      }
      const updated: Draft = { ...draft, state: 'IMPORTED', receipt: result };
      await putDraft(updated); setDraft(updated); await view.refresh();
    } catch (error) { setError(errorText(error)); }
  }
  return <><Link className="text-link back-link" to="/app/imports"><ChevronLeft size={17} /> Statement imports</Link>
    <PageHeading title={statement?.filename ?? job?.filename ?? 'Statement review'} action={state && <StateTag state={state} />}>
      {localMode ? 'Private review · stored in this browser' : 'Shared workspace review'}
    </PageHeading>
    {error && <Notice message={error} />}{success && <Notice kind="ok" message={success} />}{job?.error && <Notice message={job.error} />}
    {state === 'REJECTED' && job?.options?.mappingHeaders && can(view.org.role, 'write') && <section className="panel section-body stack">
      <ColumnMapping headers={job.options.mappingHeaders} mapping={columns} update={setColumns} />
      <button className="btn primary" disabled={busy || !columns.date || !columns.description || !(columns.amount || columns.debit || columns.credit)}
        onClick={() => void onAction('remap')}>Process with this mapping</button>
    </section>}
    {job && ['FAILED', 'PARTIALLY_IMPORTED', 'NEEDS_RECONCILIATION'].includes(job.state) && mayApprove && <div className="action-row"><button className="btn secondary" onClick={() => void onAction('retry')} disabled={busy}>Retry import</button></div>}
    {!statement && !error && !job?.error && <section className="panel"><Empty icon={<FileUp size={26} />} title="Preparing statement">This page updates as the worker validates and extracts the file.</Empty></section>}
    {statement && <>
      {statement.issues.length > 0 && <section className="panel source-errors"><h2>Source rows need attention</h2><p>Correct the source and upload a new statement before approving.</p><ul>{statement.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul></section>}
      <div className="review-layout">
        <section className="panel source-panel"><div className="panel-heading"><div><h2>Source statement</h2><p>Original text preview</p></div><FileSpreadsheet size={19} /></div>
          <pre tabIndex={0}>{statement.source}</pre></section>
        <section className="panel transaction-panel"><div className="panel-heading"><div><h2>Extracted transactions</h2><p>{included} of {statement.lines.length} included</p></div></div>
          <div className="section-body form-grid">
            <label>Search extracted transactions<input value={search} maxLength={120} onChange={(event) => { setSearch(event.target.value); setPage(0); }} /></label>
            <label className="inline-label"><input type="checkbox" checked={attentionOnly} onChange={(event) => { setAttentionOnly(event.target.checked); setPage(0); }} /> Show duplicates, transfers, and invalid amounts</label>
          </div>
          {invalidCount > 0 && <Notice message="Correct the invalid amounts before saving or approving this review." />}
          {!filtered.length && <p className="section-body" role="status">No transactions match these filters.</p>}
          <div className="table-wrap"><table className="review-table"><thead><tr><th>Include</th><th>Date</th><th>Description</th><th>Category</th><th>Amount</th></tr></thead><tbody>
            {filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((line) => <tr key={line.id} className={line.excluded ? 'excluded' : ''}>
              <td><input type="checkbox" aria-label={`Include row ${line.sourceRow}`} checked={!line.excluded} disabled={!canEdit || line.duplicate === 'exact'} onChange={(event) => edit(line, { excluded: !event.target.checked })} /></td>
              <td>{canEdit ? <input type="date" aria-label={`Date row ${line.sourceRow}`} value={line.date} onChange={(event) => { if (event.target.value) edit(line, { date: event.target.value }); }} /> : line.date}</td>
              <td>{canEdit ? <input aria-label={`Description row ${line.sourceRow}`} value={line.description} maxLength={1000} onChange={(event) => edit(line, { description: event.target.value })} /> : <strong>{line.description}</strong>}
                <small>{line.sourceAccount} · Row {line.sourceRow}</small>
                {line.duplicate && <span className="tag warning">{line.duplicate === 'exact' ? 'Already imported' : 'Possible duplicate'}</span>}
                {line.duplicate === 'possible' && line.priorMatches && <small>{line.priorMatches} matching {line.priorMatches === 1 ? 'entry' : 'entries'} in import history</small>}
                {line.duplicate === 'possible' && <label className="inline-label"><input type="checkbox" checked={line.duplicateConfirmed === true} disabled={!canEdit || line.excluded}
                  onChange={(event) => edit(line, { duplicateConfirmed: event.target.checked })} /> Confirm as new</label>}
                {line.transfer && <label className="inline-label"><input type="checkbox" checked={line.transfer.confirmed} disabled={!canEdit || line.excluded} onChange={(event) => confirmTransfer(line, event.target.checked)} /> Transfer with {line.transfer.account}</label>}</td>
              <td>{canEdit ? <select aria-label={`Category row ${line.sourceRow}`} value={line.category} onChange={(event) => edit(line, { category: event.target.value })}><option value="">Uncategorized</option>
                {[...new Set([...categories, ...(selectedConnection?.categories.map((category) => category.name) ?? []), ...(line.category ? [line.category] : [])])].map((category) => <option key={category}>{category}</option>)}</select> : line.category || 'Uncategorized'}</td>
              <td className={line.amount > 0 ? 'amount-positive' : ''}>{canEdit ? <input aria-label={`Amount row ${line.sourceRow}`} key={line.id + ':' + line.amount}
                aria-invalid={Object.hasOwn(invalidAmounts, line.id)} defaultValue={invalidAmounts[line.id] ?? moneyNumber(line.amount, line.currency)} inputMode="decimal"
                onBlur={(event) => {
                  const raw = event.target.value;
                  try {
                    const amount = parseMoney(raw, line.currency);
                    if (amount !== line.amount) edit(line, { amount });
                    setInvalidAmounts((previous) => {
                      if (!Object.hasOwn(previous, line.id)) return previous;
                      const next = { ...previous }; delete next[line.id]; return next;
                    });
                  } catch { setInvalidAmounts((previous) => ({ ...previous, [line.id]: raw })); }
                }} /> : formatMoney(line.amount, line.currency)}</td>
            </tr>)}</tbody></table></div>
          {filtered.length > 0 && <div className="pagination"><button className="btn secondary compact" onClick={() => setPage(currentPage - 1)} disabled={!currentPage}>Previous</button>
            <span>Page {currentPage + 1} of {Math.ceil(filtered.length / pageSize)}</span><button className="btn secondary compact" onClick={() => setPage(currentPage + 1)} disabled={(currentPage + 1) * pageSize >= filtered.length}>Next</button></div>}
        </section>
      </div>
      <section className="panel history-panel"><div className="panel-heading"><div><h2>Balance and approval</h2><p>Confirm the totals before sending this statement to Actual Budget.</p></div></div>
        <div className="section-body stack">
          <div className="form-grid three"><label>Opening balance ({currency})<input value={opening} disabled={!canEdit} placeholder="Optional" inputMode="decimal" onChange={(event) => {
            setOpening(event.target.value); setStatement({ ...statement, balanceConfirmed: false });
          }} /></label>
            <label>Closing balance ({currency})<input value={closing} disabled={!canEdit} placeholder="Optional" inputMode="decimal" onChange={(event) => {
              setClosing(event.target.value); setStatement({ ...statement, balanceConfirmed: false });
            }} /></label>
            <div className="balance-status"><strong>Reconciliation</strong><span>{!balance ? 'Add both balances and save to calculate' : balance.status === 'mixed' ? 'Multiple accounts or currencies'
              : balance.status === 'matched' ? 'Balances match' : `Difference of ${formatMoney(balance.difference, balance.currency)}`}</span></div></div>
          {balance && balance.status !== 'matched' && <label className="inline-label"><input type="checkbox" checked={statement.balanceConfirmed} disabled={!canEdit} onChange={(event) => setStatement({ ...statement, balanceConfirmed: event.target.checked })} /> I’ve reviewed this balance discrepancy</label>}
          {state === 'REVIEW_REQUIRED' && <div className="action-row">
            {localMode && canEdit && <button className="btn danger" onClick={() => { if (window.confirm('Delete this private draft from this browser?')) void onAction('delete'); }} disabled={busy}><Trash2 size={16} /> Delete draft</button>}
            {canEdit && <button className="btn secondary" onClick={() => void onAction('save')} disabled={busy || !!invalidCount}>Save review</button>}
            {mayApprove && <button className="btn primary" onClick={() => void onAction('approve')} disabled={busy || !!invalidCount || !included || !!statement.issues.length}><Check size={17} /> Approve statement</button>}
          </div>}
          {state === 'APPROVED' && mayApprove && (localMode ? <>
            <p className="muted">Download the approved package and run the local Actual connector. Add the commit receipt here to record the import.</p>
            <div className="action-row"><button className="btn secondary" onClick={() => void onAction('reopen')} disabled={busy}>Reopen review</button>
              <button className="btn primary" onClick={() => download('ledgerleaf-' + statement.id + '.json', { version: 1, statement })}><Download size={16} /> Download approved package</button>
              <label className="btn secondary file-button">Add commit receipt<input type="file" accept=".json" aria-label="Add commit receipt" onChange={(event) => void receipt(event.target.files?.[0])} /></label></div>
          </> : <>
            <label>Actual Budget connection<select value={connection} onChange={(event) => { setConnection(event.target.value); setMapping({}); }}><option value="">Choose a connection</option>{view.connections.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
            {selectedConnection && <div className="form-grid three">{sourceAccounts.map((source) => <label key={source}>{source} target account<select value={mapping[source] ?? selectedConnection.accounts.find((account) => account.name.toLowerCase() === source.toLowerCase())?.id ?? ''}
              onChange={(event) => setMapping({ ...mapping, [source]: event.target.value })}><option value="">Choose an account</option>
              {selectedConnection.accounts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>)}</div>}
            {!view.connections.length && <Link className="text-link" to="/app/connections">Set up an Actual connection</Link>}
            <div className="action-row"><button className="btn secondary" disabled={busy} onClick={() => void onAction('reopen')}>Reopen review</button>
              <button className="btn primary" disabled={busy || !connection || sourceAccounts.some((source) => !mapping[source] && !selectedConnection?.accounts.some((account) => account.name.toLowerCase() === source.toLowerCase()))}
                onClick={() => void onAction('commit')}>Dry run and import to Actual</button></div>
          </>)}
          {current?.receipt && <Notice kind="ok" message={`Actual verified ${current.receipt.verified} entries, including ${current.receipt.skipped} already present.`} />}
        </div></section>
    </>}</>;
}

export function Transactions({ view }: { view: View }) {
  const [search, setSearch] = useState(''), [page, setPage] = useState(0);
  const [source, setSource] = useState<'private' | 'shared'>('private');
  const [result, setResult] = useState<{ query: string; lines: Line[]; error?: string }>();
  const shared = source === 'shared' && !view.offline;
  const filter = search.trim().toLowerCase();
  const query = new URLSearchParams({ offset: String(page * 100), search: filter }).toString();
  useEffect(() => {
    if (!shared) return;
    let active = true;
    const timer = setTimeout(() => {
      void view.request<Array<{ line: Line }>>('/transactions?' + query)
        .then((items) => { if (active) setResult({ query, lines: items.map(({ line }) => line) }); })
        .catch((error) => { if (active) setResult({ query, lines: [], error: errorText(error) }); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [view.request, shared, query]);
  const remote = shared && result?.query === query ? result : undefined;
  const loading = shared && !remote;
  const local = useMemo(() => importHistory(view.drafts).filter((line) => !line.excluded && matches(line, filter))
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)), [view.drafts, filter]);
  const lines = source === 'private' ? local.slice(page * 100, (page + 1) * 100) : remote?.lines ?? [];
  return <><PageHeading title="Transactions">Browse transactions recorded in verified import receipts.</PageHeading>
    {remote?.error && <Notice message={remote.error} />}<section className="panel"><div className="panel-heading"><div><h2>Imported transactions</h2><p>Search by description, category, or account</p></div>
      <label className="search-label"><span className="sr-only">Filter transactions</span><input placeholder="Filter transactions…" value={search} maxLength={120} onChange={(event) => { setSearch(event.target.value); setPage(0); }} /></label></div>
      <div className="section-body"><label>Transaction source <select value={source} onChange={(event) => {
        setSource(event.target.value === 'shared' ? 'shared' : 'private'); setSearch(''); setPage(0); setResult(undefined);
      }}><option value="private">Private imports on this device</option><option value="shared">Shared workspace imports</option></select></label></div>
      {source === 'shared' && view.offline && <Notice kind="info" message="Reconnect to view shared transactions." />}
      {loading && <p className="section-body" role="status">Loading shared transactions…</p>}
      {lines.length ? <div className="table-wrap"><table><thead><tr><th>Date</th><th>Description</th><th>Account</th><th>Category</th><th>Amount</th></tr></thead>
        <tbody>{lines.map((line, index) => <tr key={line.id + index}><td>{line.date}</td><td><strong>{line.description}</strong></td><td>{line.sourceAccount}</td><td>{line.category || 'Uncategorized'}</td><td className={line.amount > 0 ? 'amount-positive' : ''}>{formatMoney(line.amount, line.currency)}</td></tr>)}</tbody></table></div>
        : !loading && !remote?.error && (source === 'private' || shared) && <Empty icon={<ArrowDownUp size={26} />} title={search ? 'No matching transactions' : 'No imported transactions here'} action={!search && !page && <Link to="/app/imports" className="btn secondary">View statement imports</Link>}>Verified imports will be listed here.</Empty>}
      <div className="pagination"><button className="btn secondary compact" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button><span>Page {page + 1}</span><button className="btn secondary compact" disabled={source === 'private' ? local.length <= (page + 1) * 100 : (remote?.lines.length ?? 0) < 100} onClick={() => setPage(page + 1)}>Next</button></div>
    </section></>;
}
