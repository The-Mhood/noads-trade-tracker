import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import './styles.css';

type Signal = {
  id: string; fingerprint: string; source: string; receivedAt: string;
  instruction: { direction: 'buy' | 'sell'; orderType?: 'market' | 'limit' | 'stop'; symbol: string; entry?: number; stopLoss: number; takeProfit?: number } | null;
  status: 'received' | 'rejected'; rejectReason: string | null;
};
type Summary = {
  totals: { signals: number; auditEvents: number };
  signalsByStatus: Record<string, number>;
  auditEventsByType: Record<string, number>;
  latestSignalAt: string | null;
  execution: 'disabled';
};
type AuditEvent = { id: string; signalId: string | null; occurredAt: string; type: string; httpStatus: number; reason: string | null };
type ManagedAccount = {
  terminalId: string; label: string; accountKind: 'demo' | 'propfirm' | 'live';
  login: string; server: string; platform: 'mt5';
  status: 'awaiting_terminal' | 'disconnected' | 'awaiting_snapshot' | 'last_reported_online' | 'snapshot_unavailable';
  terminalConnected: boolean; tradingAllowed: boolean;
  lastSeenAt: string | null; lastSnapshotAt: string | null;
  snapshot: null | {
    account: { login: string; server: string; currency: string; balance: number; equity: number; margin: number };
    quote: { symbol: string; bid: number; ask: number };
    openOrders: number; openPositions: number; capturedAt: string;
  };
};
type EnrollmentForm = {
  terminalId: string; login: string; server: string; label: string;
  accountKind: 'demo';
};

const fmtTime = (value: string | null) => value ? new Date(value).toLocaleString() : '—';
const fmtCount = (value?: number) => (value ?? 0).toLocaleString();

export default function App() {
  const [apiBase, setApiBase] = useState('/api');
  const [adminToken, setAdminToken] = useState('');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [signals, setSignals] = useState<Signal[]>([]);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [connectionMessage, setConnectionMessage] = useState('Not connected yet.');
  const [connectionState, setConnectionState] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'received' | 'rejected'>('all');
  const [activePage, setActivePage] = useState<'overview' | 'accounts'>('overview');
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsError, setAccountsError] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [rotatingTerminalId, setRotatingTerminalId] = useState('');
  const [enrollmentError, setEnrollmentError] = useState('');
  const [issuedTerminalToken, setIssuedTerminalToken] = useState('');
  const [issuedTokenTerminalId, setIssuedTokenTerminalId] = useState('');
  const [enrollmentForm, setEnrollmentForm] = useState<EnrollmentForm>({
    terminalId: 'MT5-DEMO-01', login: '', server: '', label: 'My MT5 demo', accountKind: 'demo',
  });

  const loadAccounts = useCallback(async () => {
    if (!adminToken.trim()) return;
    setAccountsLoading(true);
    setAccountsError('');
    try {
      const response = await fetch(`${apiBase.trim().replace(/\/$/, '')}/v1/accounts`, {
        headers: { Authorization: `Bearer ${adminToken.trim()}` }, cache: 'no-store',
      });
      const data = await response.json() as { accounts?: ManagedAccount[]; error?: string };
      if (!response.ok) {
        const messages: Record<string, string> = {
          bridge_not_configured: 'MT5 bridge credentials are missing. Run npm run setup:local, then restart both backend services.',
          bridge_unavailable: 'The MT5 bridge is not running. Start it with node bridge/server.mjs.',
          bridge_auth_failed: 'The main API and MT5 bridge enrollment secrets do not match. Run npm run setup:local, then restart both services.',
        };
        throw new Error(messages[data.error ?? ''] ?? `Could not load MT5 accounts (${response.status}).`);
      }
      setAccounts(data.accounts ?? []);
    } catch (cause) {
      setAccountsError(cause instanceof Error ? cause.message : 'Could not load MT5 accounts.');
    } finally {
      setAccountsLoading(false);
    }
  }, [apiBase, adminToken]);

  const enrollAccount = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setEnrollmentError('');
    setIssuedTerminalToken('');
    setIssuedTokenTerminalId('');
    setEnrolling(true);
    try {
      const response = await fetch(`${apiBase.trim().replace(/\/$/, '')}/v1/accounts/enroll`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken.trim()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...enrollmentForm, platform: 'mt5' }),
      });
      const data = await response.json() as { terminalToken?: string; terminalId?: string; error?: string };
      if (!response.ok) {
        const messages: Record<string, string> = {
          terminal_already_enrolled: 'This terminal ID is already enrolled. Use the existing account entry or rotate its terminal token.',
          bridge_unavailable: 'The MT5 bridge is not running. Start it with node bridge/server.mjs.',
          bridge_not_configured: 'The bridge enrollment secret is missing. Run npm run setup:local and restart the services.',
          bridge_auth_failed: 'The bridge rejected the main API credential. Re-run local setup and restart both services.',
        };
        throw new Error(messages[data.error ?? ''] ?? `Enrollment failed (${response.status}).`);
      }
      if (!data.terminalToken) throw new Error('The bridge did not return a terminal token.');
      setIssuedTerminalToken(data.terminalToken);
      setIssuedTokenTerminalId(data.terminalId ?? enrollmentForm.terminalId);
      await loadAccounts();
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : 'Could not enroll MT5 terminal.');
    } finally {
      setEnrolling(false);
    }
  }, [apiBase, adminToken, enrollmentForm, loadAccounts]);

  const rotateTerminalToken = useCallback(async (terminalId: string) => {
    setEnrollmentError('');
    setIssuedTerminalToken('');
    setIssuedTokenTerminalId('');
    setRotatingTerminalId(terminalId);
    try {
      const response = await fetch(`${apiBase.trim().replace(/\/$/, '')}/v1/accounts/${encodeURIComponent(terminalId)}/token/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken.trim()}` },
      });
      const data = await response.json() as { terminalToken?: string; terminalId?: string; error?: string };
      if (!response.ok || !data.terminalToken) {
        throw new Error(data.error === 'terminal_not_found'
          ? 'Terminal was not found in the bridge.'
          : `Token rotation failed (${response.status}).`);
      }
      setIssuedTerminalToken(data.terminalToken);
      setIssuedTokenTerminalId(data.terminalId ?? terminalId);
      await loadAccounts();
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : 'Could not rotate terminal token.');
    } finally {
      setRotatingTerminalId('');
    }
  }, [apiBase, adminToken, loadAccounts]);

  const refresh = useCallback(async (isConnectAttempt = false) => {
    setBusy(true);
    setError('');
    if (isConnectAttempt) {
      setConnectionState('connecting');
      setConnectionMessage('Connecting to API…');
    }
    const base = apiBase.trim().replace(/\/$/, '');
    if (!base) {
      const message = 'Enter the API base URL.';
      setError(message); setConnectionState('error'); setConnectionMessage(`Connection failed: ${message}`); setBusy(false); return;
    }
    if (!adminToken.trim()) {
      const message = 'Enter the admin bearer token. It is kept in memory only.';
      setError(message); setConnectionState('error'); setConnectionMessage(`Connection failed: ${message}`); setBusy(false); return;
    }
    const headers = { Authorization: `Bearer ${adminToken.trim()}` };
    try {
      const [summaryResponse, signalsResponse, auditResponse] = await Promise.all([
        fetch(`${base}/v1/summary`, { headers, cache: 'no-store' }),
        fetch(`${base}/v1/signals?limit=50`, { headers, cache: 'no-store' }),
        fetch(`${base}/v1/audit?limit=50`, { headers, cache: 'no-store' }),
      ]);
      if ([summaryResponse, signalsResponse, auditResponse].some(response => response.status === 401)) {
        throw new Error('Admin authentication failed. Check the token configured on your local API.');
      }
      if ([summaryResponse, signalsResponse, auditResponse].some(response => !response.ok)) {
        throw new Error('API returned an error. Confirm the server is running and routes are available.');
      }
      const [summaryData, signalData, auditData] = await Promise.all([
        summaryResponse.json() as Promise<Summary>,
        signalsResponse.json() as Promise<{ signals: Signal[] }>,
        auditResponse.json() as Promise<{ events: AuditEvent[] }>,
      ]);
      setSummary(summaryData);
      setSignals(signalData.signals);
      setEvents(auditData.events);
      setLastUpdated(new Date().toISOString());
      void loadAccounts();
      setConnectionState('connected');
      setConnectionMessage(`Connected successfully. Loaded ${signalData.signals.length} signals and ${auditData.events.length} audit events.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not reach API.';
      setError(message);
      setConnectionState('error');
      setConnectionMessage(`Connection failed: ${message}`);
    } finally {
      setBusy(false);
    }
  }, [apiBase, adminToken, loadAccounts]);

  useEffect(() => {
    if (!adminToken) return;
    const timer = window.setInterval(() => { void refresh(false); }, 15000);
    return () => window.clearInterval(timer);
  }, [adminToken, refresh]);

  const filteredSignals = signals.filter(signal => filter === 'all' || signal.status === filter);

  return (
    <main className="shell">
      <aside className="rail">
        <div className="brandMark">N<span>.</span></div>
        <button type="button" className={`railIcon ${activePage === 'overview' ? 'active' : ''}`} title="Overview" aria-label="Overview" onClick={() => setActivePage('overview')}>▦</button>
        <button type="button" className={`railIcon ${activePage === 'accounts' ? 'active' : ''}`} title="MT5 accounts" aria-label="MT5 accounts" onClick={() => { setActivePage('accounts'); void loadAccounts(); }}>◎</button>
        <a className="railIcon" title="Signal feed" aria-label="Signal feed" href={activePage === 'overview' ? '#signal-feed' : '#'} onClick={() => setActivePage('overview')}>⌁</a>
        <a className="railIcon" title="Audit trail" aria-label="Audit trail" href={activePage === 'overview' ? '#audit-trail' : '#'} onClick={() => setActivePage('overview')}>≡</a>
        <div className="railBottom">v0.1</div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="brandText"><span className="eyebrow">NOADS / SYSTEMS</span><strong>TRADE TRACKER</strong></div>
          <div className="topMeta"><span className="statusDot" /> LOCAL API <span className="separator">/</span> READ-ONLY MODE</div>
        </header>

        <section className="intro">
          <div>
            <p className="eyebrow">CONTROL ROOM / {activePage === 'accounts' ? '02' : '01'}</p>
            <h1>{activePage === 'accounts' ? 'MT5 accounts' : 'Signal overview'}<span>.</span></h1>
            <p className="subtext">{activePage === 'accounts' ? 'Enroll and monitor your self-hosted MetaTrader terminals.' : 'Monitor incoming TradingView alerts and their audit trail.'}</p>
          </div>
          <button type="button" className="refreshButton" onClick={() => activePage === 'accounts' ? void loadAccounts() : void refresh(false)} disabled={busy || accountsLoading}>
            <span className={busy || accountsLoading ? 'spin' : ''}>↻</span> {busy || accountsLoading ? 'SYNCING' : 'REFRESH'}
          </button>
        </section>

        <section className="connectionPanel">
          <div className="panelHeading"><span>API CONNECTION</span><span className="tinyTag">LOCAL / PRIVATE</span></div>
          <div className="connectionFields">
            <label>API BASE URL<input value={apiBase} onChange={event => setApiBase(event.target.value)} placeholder="/api (Vite proxy to local API)" spellCheck={false} /></label>
            <label>ADMIN BEARER TOKEN<input type="password" value={adminToken} onChange={event => setAdminToken(event.target.value)} placeholder="Paste local admin token" autoComplete="off" /></label>
            <button type="button" className={`connectButton ${connectionState}`} onClick={() => { void refresh(true); }} disabled={busy} aria-live="polite" aria-busy={connectionState === 'connecting'}>
              <span className={connectionState === 'connecting' ? 'spin connectGlyph' : 'connectGlyph'}>↻</span>{' '}
              {connectionState === 'connecting' ? 'CONNECTING…' : connectionState === 'connected' ? 'CONNECTED ✓' : 'CONNECT →'}
            </button>
          </div>
          <div className="connectionFoot" aria-live="polite"><span>{connectionMessage}</span><span>Token is not saved to browser storage. · Last sync: {fmtTime(lastUpdated)}</span></div>
        </section>

        {error && <div className="errorBanner"><span>!</span> {error}</div>}

        {activePage === 'overview' ? <>
        <section className="statsGrid">
          <article className="statCard"><div className="statLabel">INBOX SIGNALS <span>↗</span></div><div className="statValue">{fmtCount(summary?.totals.signals)}<small>total</small></div><div className="statFoot">Persisted signal records</div></article>
          <article className="statCard"><div className="statLabel">RECEIVED <span className="accentGreen">●</span></div><div className="statValue">{fmtCount(summary?.signalsByStatus.received)}<small>accepted</small></div><div className="statFoot">Validated inbox payloads</div></article>
          <article className="statCard"><div className="statLabel">REJECTED <span className="accentRed">●</span></div><div className="statValue">{fmtCount(summary?.signalsByStatus.rejected)}<small>blocked</small></div><div className="statFoot">Input validation outcomes</div></article>
          <article className="statCard"><div className="statLabel">AUDIT EVENTS <span>≋</span></div><div className="statValue">{fmtCount(summary?.totals.auditEvents)}<small>entries</small></div><div className="statFoot">Append-style event history</div></article>
        </section>

        <section className="dataPanel" id="signal-feed">
          <div className="panelHeading mainPanelHeading"><div><span>INBOUND SIGNAL FEED</span><p>Latest webhook payloads / maximum 50 records</p></div><div className="filterGroup">
            {(['all', 'received', 'rejected'] as const).map(value => <button key={value} className={filter === value ? 'filter activeFilter' : 'filter'} onClick={() => setFilter(value)}>{value.toUpperCase()}</button>)}
          </div></div>
          <div className="tableWrap"><table><thead><tr><th>TIME</th><th>SYMBOL / SIDE</th><th>ORDER TYPE</th><th>ENTRY</th><th>STOP LOSS</th><th>TAKE PROFIT</th><th>STATE</th></tr></thead>
            <tbody>{filteredSignals.map(signal => <tr key={signal.id}><td className="timeCell">{fmtTime(signal.receivedAt)}</td><td><strong>{signal.instruction?.symbol ?? '—'}</strong><span className={signal.instruction?.direction === 'buy' ? 'side buy' : 'side sell'}>{signal.instruction?.direction?.toUpperCase() ?? 'INVALID'}</span></td><td><span className="orderType">{(signal.instruction?.orderType ?? 'market').toUpperCase()}</span></td><td>{signal.instruction?.entry ?? '—'}</td><td>{signal.instruction?.stopLoss ?? '—'}</td><td>{signal.instruction?.takeProfit ?? '—'}</td><td><span className={signal.status === 'received' ? 'state received' : 'state rejected'}>{signal.status.toUpperCase()}</span>{signal.rejectReason && <small className="reason">{signal.rejectReason}</small>}</td></tr>)}
              {!filteredSignals.length && <tr><td colSpan={7} className="emptyState">{summary ? 'No signals match this filter.' : 'Connect to your local API to load signal records.'}</td></tr>}
            </tbody></table></div>
          <div className="panelFoot">EXECUTION IS DISABLED <span>·</span> DISPLAYING READ-ONLY INBOX RECORDS</div>
        </section>

        <section className="dataPanel auditPanel" id="audit-trail">
          <div className="panelHeading mainPanelHeading"><div><span>AUDIT TRAIL</span><p>Recent signal intake and replay events</p></div><span className="tinyTag">LATEST 50</span></div>
          <div className="auditList">{events.map(event => <div className="auditRow" key={event.id}><div className="auditGlyph">{event.type === 'signal_received' ? '＋' : event.type === 'signal_rejected' ? '×' : '↺'}</div><div className="auditCopy"><strong>{event.type.replaceAll('_', ' ').toUpperCase()}</strong><small>{event.reason ?? `Signal ${event.signalId ?? '—'} · HTTP ${event.httpStatus}`}</small></div><time>{fmtTime(event.occurredAt)}</time></div>)}{!events.length && <div className="emptyState">{summary ? 'Audit trail is empty.' : 'Connect to load audit events.'}</div>}</div>
        </section>
        </> : <section className="accountsPage">
          <section className="dataPanel enrollPanel">
            <div className="panelHeading mainPanelHeading">
              <div><span>ENROLL MT5 TERMINAL</span><p>Link an existing MetaTrader 5 terminal. Broker credentials stay inside MT5.</p></div>
              <span className="tinyTag">DEMO ONLY</span>
            </div>
            <form className="accountForm" onSubmit={enrollAccount}>
              <label>DISPLAY NAME<input required maxLength={60} value={enrollmentForm.label} onChange={event => setEnrollmentForm(current => ({ ...current, label: event.target.value }))} placeholder="My MT5 demo" /></label>
              <label>TERMINAL ID<input required minLength={3} maxLength={80} pattern="[A-Za-z0-9_-]+" value={enrollmentForm.terminalId} onChange={event => setEnrollmentForm(current => ({ ...current, terminalId: event.target.value }))} placeholder="MT5-DEMO-01" /></label>
              <label>MT5 LOGIN<input required inputMode="numeric" pattern="[0-9]{1,20}" maxLength={20} value={enrollmentForm.login} onChange={event => setEnrollmentForm(current => ({ ...current, login: event.target.value }))} placeholder="Demo account login" /></label>
              <label>BROKER SERVER<input required maxLength={120} value={enrollmentForm.server} onChange={event => setEnrollmentForm(current => ({ ...current, server: event.target.value }))} placeholder="Broker-Demo" /></label>
              <label>ACCOUNT TYPE<input value="DEMO" readOnly /></label>
              <button className="connectButton" type="submit" disabled={enrolling || !adminToken.trim()}>{enrolling ? 'ENROLLING…' : 'ENROLL MT5 ACCOUNT →'}</button>
            </form>
            <div className="accountNote">Enrollment creates a terminal identity. It does not connect the broker or enable trading. The account stays awaiting terminal until its authenticated EA reports a heartbeat and snapshot.</div>
            {enrollmentError && <div className="errorBanner"><span>!</span> {enrollmentError}</div>}
            {issuedTerminalToken && <div className="issuedToken">
              <strong>ONE-TIME TERMINAL TOKEN</strong>
              <p>Terminal ID: <strong>{issuedTokenTerminalId}</strong>. Copy this token into the protected EA input on that terminal. It is shown only now and is not stored by the dashboard or main API.</p>
              <textarea rows={3} readOnly value={issuedTerminalToken} onFocus={event => event.currentTarget.select()} />
              <button type="button" className="refreshButton" onClick={() => void navigator.clipboard.writeText(issuedTerminalToken)}>COPY TOKEN</button>
              <small>Keep this token private. A later rotation invalidates this token and requires updating the EA input before it can reconnect.</small>
            </div>}
          </section>

          <section className="dataPanel accountListPanel">
            <div className="panelHeading mainPanelHeading"><div><span>ENROLLED TERMINALS</span><p>Connection state comes from terminal heartbeat and account snapshots.</p></div><span className="tinyTag">{accounts.length} ENROLLED</span></div>
            {accountsError && <div className="accountError">{accountsError}</div>}
            {accountsLoading && <div className="emptyState">Loading terminal inventory…</div>}
            {!accountsLoading && !accounts.length && !accountsError && <div className="emptyState">No MT5 terminals enrolled yet. Enroll a demo account above to begin.</div>}
            <div className="accountCards">
              {accounts.map(account => <article className="accountCard" key={account.terminalId}>
                <div className="accountCardTop">
                  <div><strong>{account.label}</strong><small>{account.login} · {account.server}</small></div>
                  <span className={`accountStatus ${account.status}`}>{account.status.replaceAll('_',' ').toUpperCase()}</span>
                </div>
                <div className="accountMeta"><span>TERMINAL {account.terminalId}</span><span>{account.accountKind.toUpperCase()} · MT5</span></div>
                {account.snapshot ? <div className="accountMetrics">
                  <div><small>BALANCE</small><strong>{account.snapshot.account.currency} {account.snapshot.account.balance.toLocaleString()}</strong></div>
                  <div><small>EQUITY</small><strong>{account.snapshot.account.currency} {account.snapshot.account.equity.toLocaleString()}</strong></div>
                  <div><small>FREE MARGIN</small><strong>{account.snapshot.account.currency} {Math.max(0, account.snapshot.account.equity - account.snapshot.account.margin).toLocaleString()}</strong></div>
                  <div><small>OPEN ORDERS / POSITIONS</small><strong>{account.snapshot.openOrders} / {account.snapshot.openPositions}</strong></div>
                </div> : <div className="accountWaiting">No authenticated account snapshot received yet.</div>}
                <div className="accountFoot">LAST HEARTBEAT: {account.lastSeenAt ? fmtTime(account.lastSeenAt) : 'NEVER'} · LAST SNAPSHOT: {account.lastSnapshotAt ? fmtTime(account.lastSnapshotAt) : 'NEVER'}</div>
                <div className="accountActions"><button type="button" className="filter" disabled={rotatingTerminalId === account.terminalId} onClick={() => void rotateTerminalToken(account.terminalId)}>{rotatingTerminalId === account.terminalId ? 'ROTATING…' : 'ROTATE TERMINAL TOKEN'}</button></div>

                {account.status === 'last_reported_online' && <small className="accountCaution">Last reported online by the EA; freshness monitoring is not yet enabled. Trading remains disabled.</small>}
                {account.tradingAllowed && <small className="accountCaution">MT5 terminal reports Algo Trading enabled. This does not authorize execution by this application.</small>}
              </article>)}
            </div>
          </section>
        </section>}
        <footer className="footer"><span>NOADS TRADE TRACKER / BUILD 0.1.0</span><span>DESIGNED FOR OBSERVABILITY <b>◆</b></span></footer>
      </section>
    </main>
  );
}
