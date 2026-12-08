// Four keyless live buttons, directly under the hero.
//
// Each button asks the live miner one fixed question and prints three
// things it did not get from a cache: the answer, the miner's receipt id,
// and how long this browser waited for it. A failed call says it failed and
// why - it never keeps spinning, and it never prints a sentence that reads
// like an answer it did not receive.
//
// The params are the site's own verified presets (data.ts PRESETS), so these
// four calls are the same ones the probe and the IDE make. Each of them was
// watched answering on the deployed build before this component shipped.
import { useState } from "react";
import { getFilings, getTvl, getTx, getValidator } from "../../lib/api";
import { PRESETS } from "./data";

const READ_TIMEOUT_MS = 20_000;

type State =
  | { kind: "idle" }
  | { kind: "reading" }
  | { kind: "done"; answer: string; receipt: string; ms: number }
  | { kind: "failed"; message: string; ms: number };

interface Button {
  id: string;
  label: string;
  detail: string;
  run: (signal: AbortSignal) => Promise<{ answer: string; receipt: string }>;
}

const BUTTONS: Button[] = [
  {
    id: "tx",
    label: "Is this transaction confirmed?",
    detail: `${PRESETS.tx.tx_hash.slice(0, 10)}… on ${PRESETS.tx.chain}`,
    run: async (signal) => {
      const d = await getTx({ tx_hash: PRESETS.tx.tx_hash, chain: PRESETS.tx.chain }, signal);
      const block = d.block_number === null ? "no block" : `block ${d.block_number}`;
      return {
        answer: `${d.status} · ${block}`,
        receipt: d.receipt.receipt_id,
      };
    },
  },
  {
    id: "sec",
    label: "How many SEC filings does AAPL have?",
    detail: `${PRESETS.sec.entity} · ${PRESETS.sec.period}`,
    run: async (signal) => {
      const d = await getFilings({ entity: PRESETS.sec.entity, period: PRESETS.sec.period }, signal);
      return {
        answer: `${d.entity}: ${d.filing_count} filings`,
        receipt: d.receipt.receipt_id,
      };
    },
  },
  {
    id: "tvl",
    label: "What is aave-v3's TVL?",
    detail: PRESETS.tvl.protocol,
    run: async (signal) => {
      const d = await getTvl({ protocol: PRESETS.tvl.protocol }, signal);
      const bn = d.tvl_usd / 1e9;
      return {
        answer: `${d.protocol_or_chain}: $${bn.toFixed(2)}B`,
        receipt: d.receipt.receipt_id,
      };
    },
  },
  {
    id: "validator",
    label: "What is validator 1's effective balance?",
    detail: `index ${PRESETS.validator.validator_index}`,
    run: async (signal) => {
      const d = await getValidator({ validator_index: PRESETS.validator.validator_index }, signal);
      const gwei = Number(d.effective_balance);
      const eth = Number.isFinite(gwei) ? `${(gwei / 1e9).toFixed(2)} ETH` : "unstated";
      return {
        answer: `${d.status} · ${eth} effective`,
        receipt: d.receipt.receipt_id,
      };
    },
  },
];

function message(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

export function LiveButtons() {
  const [state, setState] = useState<Record<string, State>>({});

  async function fire(b: Button) {
    const started = performance.now();
    setState((s) => ({ ...s, [b.id]: { kind: "reading" } }));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), READ_TIMEOUT_MS);
    try {
      const out = await b.run(ctl.signal);
      const ms = Math.round(performance.now() - started);
      setState((s) => ({ ...s, [b.id]: { kind: "done", answer: out.answer, receipt: out.receipt, ms } }));
    } catch (err) {
      const ms = Math.round(performance.now() - started);
      const aborted = ctl.signal.aborted;
      const text = aborted ? `no answer within ${READ_TIMEOUT_MS / 1000} s` : message(err);
      setState((s) => ({ ...s, [b.id]: { kind: "failed", message: text, ms } }));
    } finally {
      clearTimeout(timer);
    }
  }

  return (
    <section
      id="live-buttons"
      className="live-buttons-wrap"
      aria-labelledby="live-buttons-title"
      style={{ padding: "52px 0 8px" }}
    >
      <div className="container">
        <div
          className="mono"
          style={{ fontSize: 11.5, color: "var(--muted)", letterSpacing: ".08em", marginBottom: 6 }}
        >
          // four questions, answered now
        </div>
        <h2 id="live-buttons-title" style={{ fontSize: 15, fontWeight: 500, margin: "0 0 14px", color: "var(--text)" }}>
          Press one. The answer, the receipt and the wait come from the live miner.
        </h2>
        <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" }}>
          {BUTTONS.map((b) => {
            const st = state[b.id] ?? { kind: "idle" as const };
            const busy = st.kind === "reading";
            return (
              <div
                key={b.id}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  padding: "12px 13px",
                  background: "var(--surface)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  minHeight: 148,
                }}
              >
                <button
                  type="button"
                  onClick={() => fire(b)}
                  disabled={busy}
                  className="btn-solid-accent"
                  style={{ fontSize: 13, padding: "9px 12px", textAlign: "left", opacity: busy ? 0.6 : 1 }}
                >
                  {busy ? "Reading…" : b.label}
                </button>
                <div className="mono" style={{ fontSize: 10.5, color: "var(--muted)", overflowWrap: "anywhere" }}>
                  {b.detail}
                </div>
                <div
                  role="status"
                  aria-live="polite"
                  className="mono"
                  style={{ fontSize: 11.5, lineHeight: 1.55, color: "var(--text)", overflowWrap: "anywhere" }}
                >
                  {st.kind === "idle" && (
                    <span style={{ color: "var(--muted)" }}>not asked yet</span>
                  )}
                  {st.kind === "reading" && <span style={{ color: "var(--muted)" }}>waiting on the miner…</span>}
                  {st.kind === "done" && (
                    <>
                      <div>{st.answer}</div>
                      <div style={{ color: "var(--muted)" }}>
                        {st.receipt} · read in {st.ms} ms
                      </div>
                    </>
                  )}
                  {st.kind === "failed" && (
                    <span style={{ color: "var(--bad)" }}>
                      failed after {st.ms} ms: {st.message}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="mono" style={{ fontSize: 11, color: "var(--muted)", marginTop: 10 }}>
          Read time is measured in your browser, round trip included. The receipt id is the miner&apos;s.
        </div>
      </div>
    </section>
  );
}
