import { useCallback, useEffect, useState } from 'react';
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
  }, [apiBase, adminToken]);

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
        <div className="railIcon active" title="Overview">▦</div>
        <div className="railIcon" title="Signals">⌁</div>
        <div className="railIcon" title="Audit">≡</div>
        <div className="railBottom">v0.1</div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="brandText"><span className="eyebrow">NOADS / SYSTEMS</span><strong>TRADE TRACKER</strong></div>
          <div className="topMeta"><span className="statusDot" /> LOCAL API <span className="separator">/</span> READ-ONLY MODE</div>
        </header>

        <section className="intro">
          <div>
            <p className="eyebrow">CONTROL ROOM / 01</p>
            <h1>Signal overview<span>.</span></h1>
            <p className="subtext">Monitor incoming TradingView alerts and their audit trail.</p>
          </div>
          <button type="button" className="refreshButton" onClick={() => void refresh(false)} disabled={busy}>
            <span className={busy ? 'spin' : ''}>↻</span> {busy ? 'SYNCING' : 'REFRESH'}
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

        <section className="statsGrid">
          <article className="statCard"><div className="statLabel">INBOX SIGNALS <span>↗</span></div><div className="statValue">{fmtCount(summary?.totals.signals)}<small>total</small></div><div className="statFoot">Persisted signal records</div></article>
          <article className="statCard"><div className="statLabel">RECEIVED <span className="accentGreen">●</span></div><div className="statValue">{fmtCount(summary?.signalsByStatus.received)}<small>accepted</small></div><div className="statFoot">Validated inbox payloads</div></article>
          <article className="statCard"><div className="statLabel">REJECTED <span className="accentRed">●</span></div><div className="statValue">{fmtCount(summary?.signalsByStatus.rejected)}<small>blocked</small></div><div className="statFoot">Input validation outcomes</div></article>
          <article className="statCard"><div className="statLabel">AUDIT EVENTS <span>≋</span></div><div className="statValue">{fmtCount(summary?.totals.auditEvents)}<small>entries</small></div><div className="statFoot">Append-style event history</div></article>
        </section>

        <section className="dataPanel">
          <div className="panelHeading mainPanelHeading"><div><span>INBOUND SIGNAL FEED</span><p>Latest webhook payloads / maximum 50 records</p></div><div className="filterGroup">
            {(['all', 'received', 'rejected'] as const).map(value => <button key={value} className={filter === value ? 'filter activeFilter' : 'filter'} onClick={() => setFilter(value)}>{value.toUpperCase()}</button>)}
          </div></div>
          <div className="tableWrap"><table><thead><tr><th>TIME</th><th>SYMBOL / SIDE</th><th>ORDER TYPE</th><th>ENTRY</th><th>STOP LOSS</th><th>TAKE PROFIT</th><th>STATE</th></tr></thead>
            <tbody>{filteredSignals.map(signal => <tr key={signal.id}><td className="timeCell">{fmtTime(signal.receivedAt)}</td><td><strong>{signal.instruction?.symbol ?? '—'}</strong><span className={signal.instruction?.direction === 'buy' ? 'side buy' : 'side sell'}>{signal.instruction?.direction?.toUpperCase() ?? 'INVALID'}</span></td><td><span className="orderType">{(signal.instruction?.orderType ?? 'market').toUpperCase()}</span></td><td>{signal.instruction?.entry ?? '—'}</td><td>{signal.instruction?.stopLoss ?? '—'}</td><td>{signal.instruction?.takeProfit ?? '—'}</td><td><span className={signal.status === 'received' ? 'state received' : 'state rejected'}>{signal.status.toUpperCase()}</span>{signal.rejectReason && <small className="reason">{signal.rejectReason}</small>}</td></tr>)}
              {!filteredSignals.length && <tr><td colSpan={7} className="emptyState">{summary ? 'No signals match this filter.' : 'Connect to your local API to load signal records.'}</td></tr>}
            </tbody></table></div>
          <div className="panelFoot">EXECUTION IS DISABLED <span>·</span> DISPLAYING READ-ONLY INBOX RECORDS</div>
        </section>

        <section className="dataPanel auditPanel">
          <div className="panelHeading mainPanelHeading"><div><span>AUDIT TRAIL</span><p>Recent signal intake and replay events</p></div><span className="tinyTag">LATEST 50</span></div>
          <div className="auditList">{events.map(event => <div className="auditRow" key={event.id}><div className="auditGlyph">{event.type === 'signal_received' ? '＋' : event.type === 'signal_rejected' ? '×' : '↺'}</div><div className="auditCopy"><strong>{event.type.replaceAll('_', ' ').toUpperCase()}</strong><small>{event.reason ?? `Signal ${event.signalId ?? '—'} · HTTP ${event.httpStatus}`}</small></div><time>{fmtTime(event.occurredAt)}</time></div>)}{!events.length && <div className="emptyState">{summary ? 'Audit trail is empty.' : 'Connect to load audit events.'}</div>}</div>
        </section>
        <footer className="footer"><span>NOADS TRADE TRACKER / BUILD 0.1.0</span><span>DESIGNED FOR OBSERVABILITY <b>◆</b></span></footer>
      </section>
    </main>
  );
}
