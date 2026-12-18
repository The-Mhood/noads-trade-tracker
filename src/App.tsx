import { useCallback, useEffect, useState } from 'react';
import './styles.css';

type Signal = {
  id: string;
  fingerprint: string;
  source: string;
  receivedAt: string;
  instruction: {
    direction: 'buy' | 'sell';
    orderType?: 'market' | 'limit' | 'stop';
    symbol: string;
    entry?: number;
    stopLoss: number;
    takeProfit?: number;
  } | null;
  status: 'received' | 'rejected';
  rejectReason: string | null;
};
type Summary = {
  totals: { signals: number; auditEvents: number };
  signalsByStatus: Record<string, number>;
  auditEventsByType: Record<string, number>;
  latestSignalAt: string | null;
  execution: 'disabled';
};
type AuditEvent = {
  id: string;
  signalId: string | null;
  occurredAt: string;
  type: string;
  httpStatus: number;
  reason: string | null;
};
type Page = 'overview' | 'accounts' | 'api' | 'signals' | 'audit';

const navigation: { id: Page; icon: string; label: string; number: string }[] = [
  { id: 'overview', icon: '▦', label: 'Overview', number: '01' },
  { id: 'accounts', icon: '◎', label: 'MT5 accounts', number: '02' },
  { id: 'api', icon: '⇄', label: 'API connection', number: '03' },
  { id: 'signals', icon: '⌁', label: 'Signal feed', number: '04' },
  { id: 'audit', icon: '≡', label: 'Audit trail', number: '05' },
];

const pageCopy: Record<Page, { title: string; description: string }> = {
  overview: {
    title: 'Overview',
    description: 'A live view of your signal intake and platform status.',
  },
  accounts: {
    title: 'MT5 accounts',
    description: 'Connect your broker accounts once and manage them from NoAds.',
  },
  api: {
    title: 'API connection',
    description: 'Configure the application API connection used by this local workspace.',
  },
  signals: {
    title: 'Signal feed',
    description: 'Inspect incoming TradingView alerts and the instructions received by NoAds.',
  },
  audit: {
    title: 'Audit trail',
    description: 'Review the recorded history of signal intake, rejection and duplicate events.',
  },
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
  const [connectionMessage, setConnectionMessage] = useState('Not connected. Configure the local API endpoint and access token below.');
  const [connectionState, setConnectionState] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'received' | 'rejected'>('all');
  const [activePage, setActivePage] = useState<Page>('overview');

  const refresh = useCallback(async (isConnectAttempt = false) => {
    setBusy(true);
    setError('');
    if (isConnectAttempt) {
      setConnectionState('connecting');
      setConnectionMessage('Connecting to the local API…');
    }
    const base = apiBase.trim().replace(/\/+$/, '');
    if (!base) {
      const message = 'Enter the API base URL.';
      setError(message);
      setConnectionState('error');
      setConnectionMessage(`Connection failed: ${message}`);
      setBusy(false);
      return;
    }
    if (!adminToken.trim()) {
      const message = 'Enter the API access token.';
      setError(message);
      setConnectionState('error');
      setConnectionMessage(`Connection failed: ${message}`);
      setBusy(false);
      return;
    }
    const headers = { Authorization: `Bearer ${adminToken.trim()}` };
    try {
      const [summaryResponse, signalsResponse, auditResponse] = await Promise.all([
        fetch(`${base}/v1/summary`, { headers, cache: 'no-store' }),
        fetch(`${base}/v1/signals?limit=50`, { headers, cache: 'no-store' }),
        fetch(`${base}/v1/audit?limit=50`, { headers, cache: 'no-store' }),
      ]);
      if ([summaryResponse, signalsResponse, auditResponse].some(response => response.status === 401)) {
        throw new Error('API authentication failed. Check the access token configured for your local API.');
      }
      if ([summaryResponse, signalsResponse, auditResponse].some(response => !response.ok)) {
        throw new Error('The API returned an error. Confirm the server is running and its routes are available.');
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
      setConnectionState('connected');
      setConnectionMessage(`Connected successfully. Loaded ${signalData.signals.length} signals and ${auditData.events.length} audit events.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not reach the API.';
      setError(message);
      setConnectionState('error');
      setConnectionMessage(`Connection failed: ${message}`);
    } finally {
      setBusy(false);
    }
  }, [apiBase, adminToken]);

  useEffect(() => {
    if (!adminToken.trim() || connectionState !== 'connected') return;
    const timer = window.setInterval(() => { void refresh(false); }, 15000);
    return () => window.clearInterval(timer);
  }, [adminToken, connectionState, refresh]);

  const filteredSignals = signals.filter(signal => filter === 'all' || signal.status === filter);
  const currentPage = pageCopy[activePage];
  const isApiConnected = connectionState === 'connected';

  return (
    <main className="shell">
      <aside className="rail" aria-label="Main navigation">
        <div className="brandMark" aria-label="NoAds">N<span>.</span></div>
        <nav className="railNav">
          {navigation.map(item => (
            <button
              key={item.id}
              type="button"
              className={`railIcon ${activePage === item.id ? 'active' : ''}`}
              title={item.label}
              aria-label={item.label}
              aria-current={activePage === item.id ? 'page' : undefined}
              onClick={() => setActivePage(item.id)}
            >
              {item.icon}
            </button>
          ))}
        </nav>
        <div className="railBottom">v0.2</div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="brandText">
            <span className="eyebrow">NOADS / SYSTEMS</span>
            <strong>TRADE TRACKER</strong>
          </div>
          <div className="topMeta">
            <span className={`statusDot ${connectionState}`} />
            {isApiConnected ? 'API CONNECTED' : connectionState === 'connecting' ? 'API CONNECTING' : 'API NOT CONNECTED'}
            <span className="separator">/</span>
            READ-ONLY MODE
          </div>
        </header>

        <section className="intro">
          <div>
            <p className="eyebrow">CONTROL ROOM / {navigation.find(item => item.id === activePage)?.number}</p>
            <h1>{currentPage.title}<span>.</span></h1>
            <p className="subtext">{currentPage.description}</p>
          </div>
          {activePage === 'accounts' ? (
            <button type="button" className="refreshButton" disabled title="The managed broker connection flow is the next implementation milestone">
              MT5 ENROLLMENT IN DEVELOPMENT
            </button>
          ) : activePage !== 'api' ? (
            <button type="button" className="refreshButton" onClick={() => void refresh(false)} disabled={busy || !isApiConnected}>
              <span className={busy ? 'spin' : ''}>↻</span> {busy ? 'SYNCING' : 'REFRESH'}
            </button>
          ) : null}
        </section>

        {activePage === 'overview' && (
          <>
            <section className="statsGrid">
              <article className="statCard">
                <div className="statLabel">INBOX SIGNALS <span>↗</span></div>
                <div className="statValue">{fmtCount(summary?.totals.signals)}<small>total</small></div>
                <div className="statFoot">Persisted signal records</div>
              </article>
              <article className="statCard">
                <div className="statLabel">RECEIVED <span className="accentGreen">●</span></div>
                <div className="statValue">{fmtCount(summary?.signalsByStatus.received)}<small>accepted</small></div>
                <div className="statFoot">Validated inbox payloads</div>
              </article>
              <article className="statCard">
                <div className="statLabel">REJECTED <span className="accentRed">●</span></div>
                <div className="statValue">{fmtCount(summary?.signalsByStatus.rejected)}<small>blocked</small></div>
                <div className="statFoot">Input validation outcomes</div>
              </article>
              <article className="statCard">
                <div className="statLabel">AUDIT EVENTS <span>≋</span></div>
                <div className="statValue">{fmtCount(summary?.totals.auditEvents)}<small>entries</small></div>
                <div className="statFoot">Recorded event history</div>
              </article>
            </section>

            <section className="overviewGrid">
              <article className="dataPanel overviewCard">
                <div className="panelHeading mainPanelHeading">
                  <div><span>APPLICATION CONNECTION</span><p>Local API access for this workspace</p></div>
                  <span className={`connectionBadge ${connectionState}`}>{connectionState.replaceAll('_', ' ').toUpperCase()}</span>
                </div>
                <div className="overviewCardBody">
                  <div className="overviewStatus">
                    <span className={`statusDot ${connectionState}`} />
                    <strong>{isApiConnected ? 'API is reachable' : 'API connection required'}</strong>
                  </div>
                  <p>{isApiConnected ? connectionMessage : 'Connect the local API to load signals and audit records.'}</p>
                  <button type="button" className="textAction" onClick={() => setActivePage('api')}>OPEN API CONNECTION <span>↗</span></button>
                </div>
              </article>
              <article className="dataPanel overviewCard">
                <div className="panelHeading mainPanelHeading">
                  <div><span>EXECUTION STATUS</span><p>Current capability boundary</p></div>
                  <span className="tinyTag">SAFE MODE</span>
                </div>
                <div className="overviewCardBody">
                  <div className="overviewStatus"><span className="statusDot idle" /><strong>Order execution disabled</strong></div>
                  <p>The current build receives and records TradingView signals. Broker connection, risk sizing and order placement are still under development.</p>
                  <button type="button" className="textAction" onClick={() => setActivePage('accounts')}>OPEN MT5 ACCOUNTS <span>↗</span></button>
                </div>
              </article>
            </section>

            <section className="dataPanel overviewLatest">
              <div className="panelHeading mainPanelHeading">
                <div><span>LATEST SIGNAL</span><p>Most recent TradingView alert received by NoAds</p></div>
                <button type="button" className="textAction" onClick={() => setActivePage('signals')}>VIEW SIGNAL FEED <span>↗</span></button>
              </div>
              {signals[0] ? (
                <div className="latestSignalRow">
                  <div><strong>{signals[0].instruction?.symbol ?? 'INVALID SIGNAL'}</strong><small>{signals[0].instruction?.direction?.toUpperCase() ?? '—'} · {(signals[0].instruction?.orderType ?? 'market').toUpperCase()}</small></div>
                  <span className={`state ${signals[0].status === 'received' ? 'received' : 'rejected'}`}>{signals[0].status.toUpperCase()}</span>
                  <time>{fmtTime(signals[0].receivedAt)}</time>
                </div>
              ) : <div className="emptyState">{isApiConnected ? 'No signals have been received yet.' : 'Connect the API to load the latest signal.'}</div>}
            </section>
          </>
        )}

        {activePage === 'accounts' && (
          <section className="accountsPage">
            <section className="dataPanel accountsConnectPanel">
              <div className="panelHeading mainPanelHeading">
                <div><span>BROKER CONNECTIONS</span><p>Add and manage the MT5 accounts NoAds will operate for you.</p></div>
                <span className="tinyTag">SETUP NOT AVAILABLE YET</span>
              </div>
              <div className="accountConnectBody">
                <div className="connectArtwork" aria-hidden="true">◎</div>
                <div className="accountConnectCopy">
                  <h2>Your broker accounts, managed in one place.</h2>
                  <p>Connect an MT5 trading account once. NoAds will handle the terminal environment, runtime credentials, monitoring and recovery behind the scenes. You will use this page to manage account access and review each connection's health.</p>
                  <button type="button" className="connectButton" disabled aria-disabled="true" aria-label="Broker account enrollment is not available yet">BROKER ENROLLMENT <span>NOT AVAILABLE YET</span></button>
                </div>
              </div>
              <div className="accountNote">Account enrollment is intentionally unavailable until customer sign-in, tenant isolation and encrypted broker-credential storage are implemented. Do not enter broker credentials in this build.</div>
            </section>

            <section className="accountsStatusStrip" aria-label="MT5 account connection summary">
              <div><small>CONNECTED</small><strong>0</strong></div>
              <div><small>REQUIRES ATTENTION</small><strong>0</strong></div>
              <div><small>EXECUTION</small><strong className="mutedValue">DISABLED</strong></div>
            </section>

            <section className="dataPanel accountListPanel">
              <div className="panelHeading mainPanelHeading">
                <div><span>YOUR MT5 ACCOUNTS</span><p>Each broker account and its runtime status will appear here.</p></div>
                <span className="tinyTag">NO ACCOUNTS YET</span>
              </div>
              <div className="accountsEmpty">
                <div className="accountsEmptyIcon">◎</div>
                <strong>No broker accounts have been added</strong>
                <p>After secure enrollment is released, this list will show each account's broker, masked login, account type, balance and equity snapshot, connection health, last update and any action required.</p>
              </div>
            </section>

            <section className="dataPanel accountLifecyclePanel">
              <div className="panelHeading mainPanelHeading">
                <div><span>CONNECTION LIFECYCLE</span><p>How NoAds will report an account's actual state.</p></div>
                <span className="tinyTag">STATUS DEFINITIONS</span>
              </div>
              <div className="lifecycleGrid">
                <div><span className="lifecycleMark pending">01</span><strong>Provisioning</strong><p>NoAds is preparing an isolated terminal runtime.</p></div>
                <div><span className="lifecycleMark pending">02</span><strong>Signing in</strong><p>The managed terminal is authenticating with the broker.</p></div>
                <div><span className="lifecycleMark pending">03</span><strong>Synchronizing</strong><p>Broker identity and the first account snapshot are being verified.</p></div>
                <div><span className="lifecycleMark online">04</span><strong>Online</strong><p>Broker identity is verified and the account snapshot is fresh.</p></div>
                <div><span className="lifecycleMark attention">!</span><strong>Attention required</strong><p>Credentials, broker access or runtime health need intervention.</p></div>
              </div>
              <div className="accountFoot">A successful form submission will never be treated as a connected account. Online status requires broker login confirmation, matching account identity and a fresh broker snapshot.</div>
            </section>
          </section>
        )}

        {activePage === 'api' && (
          <section className="apiPage">
            <section className="connectionPanel">
              <div className="panelHeading">
                <span>LOCAL APPLICATION API</span>
                <span className="tinyTag">DEVELOPER CONNECTION</span>
              </div>
              <div className="apiDescription">
                This connection links the dashboard to its application backend. It is separate from connecting an MT5 broker account, which belongs in the MT5 Accounts section.
              </div>
              <div className="connectionFields">
                <label>API BASE URL
                  <input value={apiBase} onChange={event => setApiBase(event.target.value)} placeholder="/api (Vite proxy to local API)" spellCheck={false} />
                </label>
                <label>API ACCESS TOKEN
                  <input type="password" value={adminToken} onChange={event => setAdminToken(event.target.value)} placeholder="Paste local API access token" autoComplete="off" />
                </label>
                <button type="button" className={`connectButton ${connectionState}`} onClick={() => { void refresh(true); }} disabled={busy} aria-live="polite" aria-busy={connectionState === 'connecting'}>
                  <span className={connectionState === 'connecting' ? 'spin connectGlyph' : 'connectGlyph'}>↻</span>
                  {connectionState === 'connecting' ? 'CONNECTING…' : connectionState === 'connected' ? 'CONNECTED ✓' : 'CONNECT API →'}
                </button>
              </div>
              <div className="connectionFoot" aria-live="polite">
                <span>{connectionMessage}</span>
                <span>Access token stays in memory only. · Last sync: {fmtTime(lastUpdated)}</span>
              </div>
              {error && <div className="errorBanner apiError"><span>!</span> {error}</div>}
            </section>

            <section className="dataPanel apiStatusPanel">
              <div className="panelHeading mainPanelHeading"><div><span>CONNECTION STATUS</span><p>Dashboard-to-backend communication</p></div><span className={`connectionBadge ${connectionState}`}>{connectionState.replaceAll('_', ' ').toUpperCase()}</span></div>
              <div className="apiStatusBody">
                <div><small>API ENDPOINT</small><strong>{apiBase || 'Not configured'}</strong></div>
                <div><small>LAST SUCCESSFUL SYNC</small><strong>{fmtTime(lastUpdated)}</strong></div>
                <div><small>DATA MODE</small><strong>READ-ONLY / EXECUTION DISABLED</strong></div>
              </div>
            </section>
          </section>
        )}

        {activePage === 'signals' && (
          <section className="dataPanel" id="signal-feed">
            <div className="panelHeading mainPanelHeading">
              <div><span>INBOUND SIGNAL FEED</span><p>Latest webhook payloads / maximum 50 records</p></div>
              <div className="filterGroup">
                {(['all', 'received', 'rejected'] as const).map(value => (
                  <button key={value} className={filter === value ? 'filter activeFilter' : 'filter'} onClick={() => setFilter(value)}>{value.toUpperCase()}</button>
                ))}
              </div>
            </div>
            <div className="tableWrap">
              <table>
                <thead><tr><th>TIME</th><th>SYMBOL / SIDE</th><th>ORDER TYPE</th><th>ENTRY</th><th>STOP LOSS</th><th>TAKE PROFIT</th><th>STATE</th></tr></thead>
                <tbody>
                  {filteredSignals.map(signal => (
                    <tr key={signal.id}>
                      <td className="timeCell">{fmtTime(signal.receivedAt)}</td>
                      <td><strong>{signal.instruction?.symbol ?? '—'}</strong><span className={signal.instruction?.direction === 'buy' ? 'side buy' : 'side sell'}>{signal.instruction?.direction?.toUpperCase() ?? 'INVALID'}</span></td>
                      <td><span className="orderType">{(signal.instruction?.orderType ?? 'market').toUpperCase()}</span></td>
                      <td>{signal.instruction?.entry ?? '—'}</td>
                      <td>{signal.instruction?.stopLoss ?? '—'}</td>
                      <td>{signal.instruction?.takeProfit ?? '—'}</td>
                      <td><span className={signal.status === 'received' ? 'state received' : 'state rejected'}>{signal.status.toUpperCase()}</span>{signal.rejectReason && <small className="reason">{signal.rejectReason}</small>}</td>
                    </tr>
                  ))}
                  {!filteredSignals.length && <tr><td colSpan={7} className="emptyState">{isApiConnected ? 'No signals match this filter.' : 'Connect the local API to load signal records.'}</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="panelFoot">EXECUTION IS DISABLED <span>·</span> DISPLAYING READ-ONLY INBOX RECORDS</div>
          </section>
        )}

        {activePage === 'audit' && (
          <section className="dataPanel auditPanel">
            <div className="panelHeading mainPanelHeading">
              <div><span>AUDIT TRAIL</span><p>Recent signal intake, rejection and replay events</p></div>
              <span className="tinyTag">LATEST 50</span>
            </div>
            <div className="auditList">
              {events.map(event => (
                <div className="auditRow" key={event.id}>
                  <div className="auditGlyph">{event.type === 'signal_received' ? '＋' : event.type === 'signal_rejected' ? '×' : '↺'}</div>
                  <div className="auditCopy"><strong>{event.type.replaceAll('_', ' ').toUpperCase()}</strong><small>{event.reason ?? `Signal ${event.signalId ?? '—'} · HTTP ${event.httpStatus}`}</small></div>
                  <time>{fmtTime(event.occurredAt)}</time>
                </div>
              ))}
              {!events.length && <div className="emptyState">{isApiConnected ? 'The audit trail is empty.' : 'Connect the local API to load audit events.'}</div>}
            </div>
          </section>
        )}

        <footer className="footer">
          <span>NOADS TRADE TRACKER / BUILD 0.2.0</span>
          <span>DESIGNED FOR OBSERVABILITY <b>◆</b></span>
        </footer>
      </section>
    </main>
  );
}
