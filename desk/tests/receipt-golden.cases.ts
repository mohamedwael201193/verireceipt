// Case table and stub network for the receipt-level golden fixture.
//
// Both the capture script (capture-receipt-golden.ts) and the regression test
// (receipt-golden.test.ts) run this file. The fixture in fixtures/receipt-level-golden.json
// was captured by running the capture script against commit 7bea618, before the receipt-level
// checks were extracted into src/research.ts, so it records the buy path's own verdicts.
// Anyone can check out that commit, copy these two files in and regenerate it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeResearchPlan, planHash, RESEARCH_INTENT } from "../src/research";
import { runResearch } from "../src/researchAgent";
import { signalHashOf } from "../src/verify";

const payer = "0xf76e6b0920e9332ff4410f6dd53f01722abc71a3";
const here = fileURLToPath(new URL(".", import.meta.url));
const challenge = readFileSync(join(here, "fixtures", "challenge-774921.json"), "utf8");
const T0 = Date.parse("2026-11-21T20:00:00.000Z");

type Delivery = "pending" | "included" | "included-mismatch-epoch" | "included-bad-proof" | "included-wrong-window" | "error";

export interface GoldenCase {
  name: string;
  /** plan.created_at, in ms. Second-precision plans are what the buy path sees. */
  planMs: number;
  /** the clock at call time */
  nowMs: number;
  /** the receipt's own timestamp, in ms */
  receiptMs: number;
  delivery: Delivery;
}

export const GOLDEN_CASES: GoldenCase[] = [
  { name: "receipt at the plan's floor second", planMs: T0 + 1, nowMs: T0 + 2000, receiptMs: T0, delivery: "pending" },
  { name: "receipt at plan.created_at exactly", planMs: T0, nowMs: T0 + 2000, receiptMs: T0, delivery: "pending" },
  { name: "receipt at plan.created_at plus 999 ms", planMs: T0 + 1, nowMs: T0 + 2000, receiptMs: T0 + 999, delivery: "pending" },
  { name: "receipt at now plus 5000 ms", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 7000, delivery: "pending" },
  { name: "receipt at now plus 5001 ms", planMs: T0, nowMs: T0 + 1999, receiptMs: T0 + 7000, delivery: "pending" },
  { name: "receipt at now minus max_age exactly", planMs: T0, nowMs: T0 + 302000, receiptMs: T0 + 2000, delivery: "pending" },
  { name: "receipt one ms past now minus max_age", planMs: T0, nowMs: T0 + 302001, receiptMs: T0 + 2000, delivery: "pending" },
  { name: "receipt predates the plan", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 - 60000, delivery: "pending" },
  { name: "delivery pending", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "pending" },
  { name: "delivery included with matching epoch and proof shape", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "included" },
  { name: "delivery included with mismatched epoch", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "included-mismatch-epoch" },
  { name: "delivery included with bad proof shape", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "included-bad-proof" },
  { name: "epoch window excludes the receipt time", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "included-wrong-window" },
  { name: "delivery lookup error", planMs: T0, nowMs: T0 + 2000, receiptMs: T0 + 1000, delivery: "error" },
];

const RECEIPT_HASH = "0x" + "ab".repeat(32);

function stub(c: GoldenCase) {
  const plan = makeResearchPlan({ cik: "320193", year: 2025, form: "10-Q", minimum_count: 1 }, new Date(c.planMs));
  const stamp = new Date(c.nowMs).toISOString();
  const raw = JSON.stringify({ cik: "0000320193", name: "Apple", filings: { files: [], recent: { form: ["10-Q"], accessionNumber: ["0000320193-25-000001"], filingDate: ["2025-02-01"], primaryDocument: ["a.htm"] } } });
  const receipt = { receipt_id: "rcpt_" + "A".repeat(26), raw_response_sha256: createHash("sha256").update(raw).digest("hex"),
    upstream_url: "https://data.sec.gov/submissions/CIK0000320193.json", fetched_at: stamp };
  const payload = { wallet_address: payer, miner_slug: "verireceipt", intent_id: RESEARCH_INTENT,
    request: `[intent] ${RESEARCH_INTENT} → ${JSON.stringify(plan.params)}`, timestamp: stamp,
    response: { filing_count: 1, form_type: "10-Q", receipt } };
  const signal = { payload, signal_hash: signalHashOf(payload) };
  const f = (async (url: string, init?: RequestInit) => {
    if (url.includes("/v1/ask/")) {
      if (!new Headers(init?.headers).has("X-PAYMENT")) return new Response(challenge, { status: 402 });
      const rr = { receipt_hash: RECEIPT_HASH, rail: "escrow", payer, miner: "6160", intent: RESEARCH_INTENT,
        amount_uusdc: "10000", epoch_id: 33, settlement: "epoch", chain: "telegraph", timestamp: c.receiptMs / 1000 };
      return new Response(JSON.stringify({ signal_hash: signal.signal_hash, result: { filing_count: 1 } }),
        { headers: { "x-payment-response": Buffer.from(JSON.stringify(rr)).toString("base64") } });
    }
    if (url.includes("/v1/ledger/account/")) return new Response(JSON.stringify({ available: "1000000" }));
    if (url.includes("/engine/v1/signal/")) return new Response(JSON.stringify(signal));
    if (url.endsWith("/raw")) return new Response(raw);
    if (url.includes("/receipts/")) return new Response(JSON.stringify(receipt));
    if (url.includes("/deliveries/")) {
      if (c.delivery === "error") return new Response("upstream unavailable", { status: 500 });
      if (c.delivery === "pending") return new Response(JSON.stringify({ error: "no block recorded for this epoch" }), { status: 404 });
      const epochId = c.delivery === "included-mismatch-epoch" ? 34 : 33;
      return new Response(JSON.stringify({
        epoch_id: epochId,
        deliveries_root: "0x" + "11".repeat(32),
        proof: c.delivery === "included-bad-proof" ? [] : ["0x" + "22".repeat(32)],
        delivery: { payer, receipt_hash: RECEIPT_HASH, usdc: 10000, miner_id: "6160", intent: RESEARCH_INTENT },
      }));
    }
    if (url.includes("/v1/blocks/")) {
      if (c.delivery === "pending") return new Response(JSON.stringify({ error: "no block recorded for this epoch" }), { status: 404 });
      if (c.delivery === "included-wrong-window") {
        // A recorded block whose window does not contain the receipt time: the epoch claim is
        // inconsistent even though the delivery row itself is well formed.
        return new Response(JSON.stringify({ epoch_id: 33, body: {
          window_from: new Date(c.receiptMs + 3600000).toISOString(), window_to: new Date(c.receiptMs + 7200000).toISOString() } }));
      }
      // A recorded block whose window contains the receipt time, so the included cases test the
      // delivery row and not the epoch lookup.
      return new Response(JSON.stringify({ epoch_id: 33, body: {
        window_from: new Date(c.receiptMs - 60000).toISOString(), window_to: new Date(c.receiptMs + 60000).toISOString() } }));
    }
    throw new Error(`unexpected test URL ${url}`);
  }) as unknown as typeof fetch;
  return { plan, f };
}

export interface GoldenRecord {
  name: string;
  status: string;
  reason: string;
  observed_count: number | null;
  rows: unknown[];
  checks: { name: string; ok: boolean }[];
}

/** Drive the buy path once per case against the stub network and record what it decided. */
export async function captureAll(): Promise<GoldenRecord[]> {
  const out: GoldenRecord[] = [];
  for (const c of GOLDEN_CASES) {
    const { plan, f } = stub(c);
    const r = await runResearch(plan, planHash(plan), { address: payer, signMessage: async () => "0x" + "11".repeat(65) },
      { spentTodayUusdc: 0n, f, now: () => new Date(c.nowMs), beforeSign: () => {}, onRawResponse: () => {} });
    out.push({ name: c.name, status: r.result.status, reason: r.result.reason,
      observed_count: r.result.observed_count, rows: r.result.rows, checks: r.result.checks });
  }
  return out;
}
