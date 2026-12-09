// /run — the visitor-facing purchase page.
//
// One input a visitor chooses (a DNS name and one declared record type), one
// real purchase on Ethereum Sepolia through Telegraph's escrow rail, paid from
// the project's demo wallet, and the receipt with the miner's stored evidence
// returned below. Nothing here is simulated: if the escrow call fails, the page
// prints what came back and says the purchase failed. The caps shown are the
// caps the server enforces.
import { useEffect, useState } from 'react';
import './run.css';

const API = '/api/v1/demo/dns';

interface Status {
  enabled?: boolean;
  network?: string;
  intent?: string;
  price_uusdc?: string;
  daily_cap_uusdc?: string;
  per_visitor_daily?: number;
  record_types?: string[];
  payer?: string;
  remaining_uusdc?: string;
  message?: string;
}

interface Evidence {
  receipt_id: string;
  raw_response_sha256: string;
  raw_bytes: number | null;
  upstream_url: string | null;
  audit_url: string;
  raw_url: string;
}

interface Purchase {
  status: string;
  code?: string;
  message?: string;
  reason?: string | null;
  request_id?: string;
  input?: { name: string; record_type: string };
  price_uusdc?: string;
  network?: string;
  ok?: boolean;
  charge?: { status: string; amount_uusdc: string | null; maximum_uusdc: string };
  receipt?: Record<string, unknown> | null;
  answer?: Record<string, unknown> | null;
  evidence?: Evidence | null;
  checks?: { name: string; ok: boolean; detail: string }[];
  verified?: boolean;
  reused?: boolean;
  bought_at?: string;
  spent_this_request?: boolean;
  note?: string;
  record_note?: string;
  reuse_check_failed?: boolean;
}

const usdc = (uusdc: string | undefined): string =>
  uusdc === undefined ? '—' : `${(Number(uusdc) / 1e6).toFixed(2)} test USDC`;

export default function Run() {
  const [name, setName] = useState('');
  const [recordType, setRecordType] = useState('A');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [result, setResult] = useState<Purchase | null>(null);
  const [error, setError] = useState('');
  const [sentAt, setSentAt] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const r = await fetch(API, { signal: AbortSignal.timeout(20000) });
        const body = (await r.json()) as Status;
        if (!cancelled) setStatus(body);
      } catch {
        if (!cancelled) setError('The demo status could not be read from the server.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function buy() {
    setBusy(true);
    setError('');
    setResult(null);
    setSentAt(new Date().toISOString());
    try {
      const r = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), record_type: recordType }),
        signal: AbortSignal.timeout(90000),
      });
      const body = (await r.json()) as Purchase;
      setResult(body);
      const fresh = await fetch(API, { signal: AbortSignal.timeout(20000) }).then((x) => x.json() as Promise<Status>).catch(() => null);
      if (fresh) setStatus(fresh);
    } catch (e) {
      setError(
        `The request did not come back: ${(e as Error).message}. If the page lost the reply, the purchase may still have completed — check the receipt id in the request log below before buying again.`,
      );
    } finally {
      setBusy(false);
    }
  }

  const types = status?.record_types ?? ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SOA', 'CAA', 'SRV', 'PTR'];
  const receipt = result?.receipt ?? null;
  const evidence = result?.evidence ?? null;

  return (
    <main className="run-page">
      <header className="run-hero">
        <div className="run-kicker">APPS &amp; AGENTS · LIVE PURCHASE · ETHEREUM SEPOLIA</div>
        <h1>
          Type a domain.
          <br />
          <span>Buy a live answer.</span>
        </h1>
        <p>
          This page buys one DNS answer for the name you type from the VeriReceipt miner, through
          Telegraph&rsquo;s escrow rail on Ethereum Sepolia. The node&rsquo;s receipt, the miner&rsquo;s
          stored evidence and the SHA-256 of those exact bytes come back below. It is a real purchase
          paid from a demo wallet this project funds with test USDC: testnet only, no card, no mainnet,
          and not production traffic.
        </p>
        <div className="run-badge">
          {status?.price_uusdc ? usdc(status.price_uusdc) : '0.01 test USDC'} PER PURCHASE
          <span>
            {status?.per_visitor_daily ?? 3} purchases per visitor a day ·{' '}
            {status?.remaining_uusdc ? `${usdc(status.remaining_uusdc)} left in today's demo ceiling` : 'daily ceiling enforced by the server'}
          </span>
        </div>
      </header>

      <div className="run-columns">
        <section className="run-card" aria-label="Buy one answer">
          <h2>Buy one answer</h2>
          <p>
            The only inputs are the name and the record type. The miner, the network, the price and the
            payer are fixed on the server, so a purchase cannot be aimed anywhere else.
          </p>
          <label>
            DNS name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="example.org"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <label>
            Record type
            <select value={recordType} onChange={(e) => setRecordType(e.target.value)} disabled={busy}>
              {types.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <button onClick={() => void buy()} disabled={busy || name.trim().length < 3}>
            {busy ? 'Buying…' : `Buy one answer · ${status?.price_uusdc ? usdc(status.price_uusdc) : '0.01 test USDC'}`}
          </button>
          <small>
            The server takes a slot before it signs, refuses when this visitor or the whole demo has spent
            the day&rsquo;s ceiling, and never retries a paid call on its own. A failed call says so and
            shows what came back.
          </small>
        </section>

        <section className="run-card run-result" aria-live="polite">
          {error && <p className="run-alert">{error}</p>}
          {!result && !error && (
            <div className="run-empty">
              <p>No purchase yet. Type a name, choose a record type, and one answer will be bought.</p>
            </div>
          )}
          {result && result.status === 'bought' && (
            <>
              {result.record_note && <p className="run-alert">{result.record_note}</p>}
              {result.reused && (
                <p className="run-reused">
                  <strong>This answer was already bought.</strong>{' '}
                  {result.bought_at
                    ? `The purchase shown below happened at ${result.bought_at}`
                    : 'The purchase shown below happened earlier'}
                  , for this same name and record type. Nothing was signed or spent for this request: you are
                  looking at that earlier purchase, not a new one.
                </p>
              )}
              <h2>
                {result.reused ? 'Already bought' : 'Purchased'}{' '}
                <small>{String(result.answer?.has_record) === 'true' ? 'record exists' : 'no record of that type'}</small>
              </h2>
              <div className="run-grid">
                <div>
                  <span>Receipt</span>
                  <strong>{String(receipt?.receipt_hash ?? '—').slice(0, 18)}…</strong>
                </div>
                <div>
                  <span>Epoch</span>
                  <strong>{String(receipt?.epoch_id ?? '—')}</strong>
                </div>
                <div>
                  <span>{result.reused ? 'Charged at that purchase' : 'Charged'}</span>
                  <strong>{result.charge?.amount_uusdc ? usdc(result.charge.amount_uusdc) : '—'}</strong>
                </div>
                <div>
                  <span>Served by</span>
                  <strong>miner {String(receipt?.miner ?? '—')}</strong>
                </div>
                <div>
                  <span>Paid from</span>
                  <strong>{String(receipt?.payer ?? '—').slice(0, 12)}…</strong>
                </div>
                <div>
                  <span>Evidence verified</span>
                  <strong>{result.verified ? 'yes' : 'no'}</strong>
                </div>
              </div>
              {evidence && (
                <>
                  <h3>Evidence</h3>
                  <dl className="run-dl">
                    <div>
                      <dt>Miner receipt</dt>
                      <dd>{evidence.receipt_id}</dd>
                    </div>
                    <div>
                      <dt>SHA-256 of stored bytes</dt>
                      <dd className="run-mono">{evidence.raw_response_sha256}</dd>
                    </div>
                    <div>
                      <dt>Stored bytes</dt>
                      <dd>{evidence.raw_bytes ?? '—'}</dd>
                    </div>
                    <div>
                      <dt>Upstream</dt>
                      <dd className="run-mono">{evidence.upstream_url ?? '—'}</dd>
                    </div>
                  </dl>
                  <div className="run-actions">
                    <a href={evidence.audit_url} target="_blank" rel="noreferrer">
                      Open the receipt ↗
                    </a>
                    <a href={evidence.raw_url} target="_blank" rel="noreferrer">
                      Download the exact bytes ↗
                    </a>
                  </div>
                </>
              )}
              {result.checks && result.checks.length > 0 && (
                <details>
                  <summary>Every verification check ({result.checks.filter((c) => c.ok).length}/{result.checks.length} passed)</summary>
                  <ul>
                    {result.checks.map((c) => (
                      <li key={c.name} className={c.ok ? 'run-ok' : 'run-bad'}>
                        {c.ok ? '✓' : '✗'} {c.name} — <span className="run-mono">{c.detail}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <small>Request {result.request_id}. Receipt amount is a node-reported charge, not proof of final settlement.</small>
            </>
          )}
          {result && result.status === 'failed' && (
            <>
              <h2>The purchase failed</h2>
              {result.reason?.startsWith('The escrow call did not complete') && (
                <p className="run-node">
                  The protocol node at devnode.telegraphprotocol.com did not complete this purchase
                  {sentAt ? ` at ${sentAt.slice(11, 16)} UTC` : ''}. Nothing was signed and nothing was spent.
                </p>
              )}
              <p className="run-alert">{result.reason ?? result.message ?? 'The server returned no reason.'}</p>
              <dl className="run-dl">
                <div>
                  <dt>Charge</dt>
                  <dd>{result.charge?.status ?? 'unknown'}</dd>
                </div>
                {receipt && (
                  <div>
                    <dt>Node receipt</dt>
                    <dd className="run-mono">{String(receipt.receipt_hash)}</dd>
                  </div>
                )}
                <div>
                  <dt>Request</dt>
                  <dd>{result.request_id ?? '—'}</dd>
                </div>
              </dl>
              {result.checks && result.checks.length > 0 && (
                <details open>
                  <summary>What the checks said</summary>
                  <ul>
                    {result.checks.map((c) => (
                      <li key={c.name} className={c.ok ? 'run-ok' : 'run-bad'}>
                        {c.ok ? '✓' : '✗'} {c.name} — <span className="run-mono">{c.detail}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
          {result && result.status === 'refused' && (
            <>
              <h2>Nothing was bought</h2>
              <p className="run-alert">{result.message ?? 'The server refused this request.'}</p>
              <p className="run-mono">{result.code}</p>
            </>
          )}
        </section>
      </div>

      <details className="run-repro">
        <summary>Reproduce this without the page</summary>
        <pre>{`curl -s https://verireceipt.vercel.app/api/v1/demo/dns \\
  -H 'content-type: application/json' \\
  -d '{"name":"example.org","record_type":"A"}'`}</pre>
        <p>
          The same endpoint is on the backend at{' '}
          <span className="run-mono">https://verireceipt.onrender.com/v1/demo/dns</span>. Every response is
          HTTP 200 with a <span className="run-mono">status</span> field, so a refusal is a body, never a
          transport error.
        </p>
      </details>

      <footer className="run-foot">
        Caps enforced by the server: one flat call of 0.01 test USDC per request, {status?.per_visitor_daily ?? 3}{' '}
        purchases per visitor per UTC day, and a {usdc(status?.daily_cap_uusdc)} UTC-day ceiling across the
        whole demo, refused before anything is signed. The demo wallet holds only test USDC; it is not the
        miner&rsquo;s wallet and it cannot reach mainnet. Payer{' '}
        <span className="run-mono">{status?.payer ?? '—'}</span>.
      </footer>
    </main>
  );
}
