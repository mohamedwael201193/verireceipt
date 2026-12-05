// Replay a saved paid research run without a wallet, a signature or a payment.
//
//   npx tsx desk/scripts/replay-paid-response.ts <run-directory> [--online] [--write-report] [--payer 0x...]
//
// A run directory is what `npm run research -- buy` leaves behind:
// plan.json, plan.sha256, attempt.json, paid-response.json and, on a completed
// run, report.json and appendix.md.
//
// Default (offline): reads only the files in the directory. No network, no key,
// no payment. It re-derives the plan hash, checks that the payment terms in the
// saved receipt header agree with the frozen policy, checks that the saved authorization
// nonce binds this plan's hash and that the signed message carries this receipt's amount,
// checks that the paid request equals the frozen request, and checks that the saved answer is internally
// consistent and that its cost matches the receipt. It cannot prove the answer is
// true or that the stored upstream bytes are unaltered, because both live outside
// this folder.
//
// --online: additionally repeats the read-only verification the buy command ran:
// the node signal, the miner's stored evidence bytes and their SHA-256, the
// independent SEC recount, the delivery record and the epoch. GET requests only.
// No wallet, no signature, no payment, and nothing is written unless
// --write-report is also passed.
//
// --write-report: writes report.json and appendix.md into the run directory from
// a --online replay, marked as a post-payment replay. It refuses to overwrite an
// existing report.json, so an original run record is never replaced.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyReceiptLevelChecks, evaluateResearch, makeResearchPlan, planHash, receiptFreshAgainstPlan, researchMarkdown, RESEARCH_INTENT, type ResearchPlan } from "../src/research.js";
import type { FieldStatus } from "../../src/core/shapedFields.js";
import { checkDelivery, checkEpochConsistency, verifyPurchase } from "../src/verify.js";

type Check = { name: string; ok: boolean; detail: string };

const args = process.argv.slice(2);
const dir = args.find(a => !a.startsWith("--"));
const online = args.includes("--online");
const writeReport = args.includes("--write-report");
const payerFlag = args.includes("--payer") ? args[args.indexOf("--payer") + 1] : null;

if (!dir || args.includes("--help")) {
  console.error("Usage: npx tsx desk/scripts/replay-paid-response.ts <run-directory> [--online] [--write-report] [--payer 0x...]");
  process.exit(2);
}
if (writeReport && !online) {
  console.error("--write-report needs --online: an offline replay cannot produce a verification report.");
  process.exit(2);
}

const root = resolve(dir);
const read = (name: string) => readFileSync(join(root, name), "utf8");
const has = (name: string) => existsSync(join(root, name));

const checks: Check[] = [];
const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

function fail(reason: string): never {
  print(reason);
  process.exit(1);
}

function print(reason: string) {
  for (const c of checks) console.log(`${c.ok ? "PASS" : "HOLD"} · ${c.name}: ${c.detail}`);
  console.log("");
  console.log(reason);
}

// --- files ------------------------------------------------------------------
for (const name of ["plan.json", "plan.sha256", "paid-response.json"]) {
  if (!has(name)) fail(`HOLD · missing ${name} in ${root}. Nothing to replay.`);
}

const plan = JSON.parse(read("plan.json")) as ResearchPlan;
const hash = read("plan.sha256").trim();
const paidRaw = JSON.parse(read("paid-response.json")) as {
  status: number;
  receipt_header: string | null;
  body: string;
  authorization?: Record<string, unknown>;
  signed_message?: string;
};

// --- 1. the frozen policy ----------------------------------------------------
let planCanonical = false;
let planDetail = "";
try {
  const canonical = makeResearchPlan(plan, new Date(plan.created_at));
  planCanonical = JSON.stringify(canonical) === JSON.stringify(plan);
  planDetail = planCanonical ? "plan fields are canonical" : "plan has changed or noncanonical fields";
} catch (e) {
  planDetail = `plan is not constructible: ${(e as Error).message}`;
}
add("plan is canonical", planCanonical, planDetail);
add("plan hash matches plan.sha256", planHash(plan) === hash, `recomputed ${planHash(plan)}`);

// --- 2. the saved payment receipt -------------------------------------------
let receipt: Record<string, unknown> | null = null;
try {
  receipt = paidRaw.receipt_header ? JSON.parse(Buffer.from(paidRaw.receipt_header, "base64").toString("utf8")) as Record<string, unknown> : null;
} catch {
  receipt = null;
}
add("payment receipt header present and decodable", receipt !== null, receipt ? `epoch ${String(receipt.epoch_id)}` : "no x-payment-response header was saved");

const receiptAmount = receipt ? BigInt(String(receipt.amount_uusdc)) : 0n;
add("receipt is an escrow receipt on the Telegraph chain",
  receipt?.rail === "escrow" && receipt?.chain === "telegraph",
  receipt ? `rail=${String(receipt.rail)} chain=${String(receipt.chain)}` : "no receipt");
add("receipt intent is the frozen research intent", receipt?.intent === RESEARCH_INTENT, `receipt intent ${String(receipt?.intent)}`);
const auth = paidRaw.authorization ?? null;
const authValue = (() => {
  try { return auth && auth.value !== undefined && auth.value !== null ? BigInt(String(auth.value)) : null; } catch { return null; }
})();
add("receipt and signed authorization are within the frozen per-call ceiling",
  receipt !== null && receiptAmount <= BigInt(plan.maximum_call_uusdc) &&
  authValue !== null && authValue <= BigInt(plan.maximum_call_uusdc),
  `receipt ${String(receipt?.amount_uusdc)}, authorization ${auth ? String(auth.value) : "none"}, ceiling ${plan.maximum_call_uusdc} micro-USDC`);

add("receipt amount and payer match the signed authorization",
  auth !== null && receipt !== null &&
  String(auth.value) === String(receipt.amount_uusdc) &&
  String(auth.from).toLowerCase() === String(receipt.payer).toLowerCase(),
  auth && receipt ? `value=${String(auth.value)} from=${String(auth.from)}` : "no saved authorization");
if (payerFlag) {
  add("payer is the expected address", String(receipt?.payer ?? "").toLowerCase() === payerFlag.toLowerCase(), String(receipt?.payer));
}

// The saved authorization and signed message are bound to this frozen plan and this
// receipt. Without this, a valid-looking policy could sit beside someone else's payment.
const nonce = String(auth?.nonce ?? "");
const frozenHash = planHash(plan);
add("saved authorization nonce binds the frozen plan hash",
  nonce.startsWith(`vr-research-${frozenHash}-`) && nonce.length > `vr-research-${frozenHash}-`.length,
  nonce ? `nonce ${nonce.slice(0, 30)}… against plan ${frozenHash.slice(0, 12)}…` : "no saved nonce");

const signedMessage = typeof paidRaw.signed_message === "string" ? paidRaw.signed_message : "";
const signedField = (label: string) => new RegExp(`^${label}: (.+)$`, "m").exec(signedMessage)?.[1]?.trim() ?? null;
const signedAmount = signedField("Amount");
const signedNonce = signedField("Nonce");
const signedNetwork = signedField("Network");
add("signed message amount equals the receipt amount",
  signedAmount !== null && /^\d+ uUSDC$/.test(signedAmount) && signedAmount.split(" ")[0] === String(receipt?.amount_uusdc),
  signedAmount ? `signed ${signedAmount} against receipt ${String(receipt?.amount_uusdc)} micro-USDC` : "no Amount line in the saved signed message");
add("signed message nonce equals the saved authorization nonce",
  signedNonce !== null && signedNonce === nonce, signedNonce ? "Nonce line matches the saved authorization" : "no Nonce line in the saved signed message");
add("signed message network equals the frozen network",
  signedNetwork === plan.network, `signed ${String(signedNetwork)} against plan ${plan.network}`);

const receiptMs = receipt ? Number(receipt.timestamp) * 1000 : NaN;
const planMs = Date.parse(plan.created_at);
add("receipt was issued after the plan and inside its freshness bound",
  receipt !== null && receiptFreshAgainstPlan(plan, receiptMs, planMs, planMs),
  Number.isFinite(receiptMs) ? `${new Date(receiptMs).toISOString()} vs plan ${plan.created_at} (bound ${plan.max_age_seconds}s)` : "no receipt timestamp");

// --- 3. the paid request -----------------------------------------------------
let body: Record<string, unknown> = {};
try {
  body = JSON.parse(paidRaw.body) as Record<string, unknown>;
} catch {
  body = {};
}
add("paid response body is JSON", Object.keys(body).length > 0, paidRaw.status === 200 ? "HTTP 200 body parsed" : `HTTP ${paidRaw.status}`);
add("paid request intent equals the frozen intent", body.intent === RESEARCH_INTENT, `body intent ${String(body.intent)}`);
add("paid request parameters equal the frozen policy",
  JSON.stringify(body.input) === JSON.stringify(plan.params),
  `body input ${JSON.stringify(body.input)}`);

// --- 4. the saved answer, on its own terms ----------------------------------
const result = (body.result ?? {}) as { filing_count?: unknown; filings?: unknown; urls?: unknown };
const filings = Array.isArray(result.filings) ? (result.filings as string[]) : [];
const urls = Array.isArray(result.urls) ? (result.urls as string[]) : [];
const count = typeof result.filing_count === "number" ? result.filing_count : NaN;

const datesOk = filings.every(f => {
  const m = /^Form (\S+) filed (\d{4})-(\d{2})-(\d{2})$/.exec(String(f));
  return m !== null && m[1] === plan.form && Number(m[2]) === plan.year && !Number.isNaN(Date.parse(`${m[2]}-${m[3]}-${m[4]}T00:00:00Z`));
});
add("answer shape is consistent",
  Number.isInteger(count) && count === filings.length && count === urls.length,
  `filing_count=${String(result.filing_count)} filings=${filings.length} urls=${urls.length}`);
add("every saved filing matches the frozen form and calendar year", datesOk, `${filings.length} rows checked against ${plan.form} ${plan.year}`);
add("reported cost equals the receipt amount",
  typeof body.cost_usd === "number" && Math.round(body.cost_usd * 1_000_000) === Number(receiptAmount),
  `cost_usd=${String(body.cost_usd)} receipt=${String(receipt?.amount_uusdc)} micro-USDC`);

const savedCount = Number.isInteger(count) ? count : null;
const offlineVerdict = savedCount === null ? "HOLD" : savedCount >= plan.minimum_count ? "SUPPORTED" : "NOT_SUPPORTED";
add("frozen criterion applied to the saved answer", savedCount !== null,
  savedCount === null ? "no integer count in the saved answer" : `${savedCount} vs criterion ${plan.minimum_count} → ${offlineVerdict} (from the saved answer only, not independently recounted)`);

const offlineFailed = checks.filter(c => !c.ok);
if (!online) {
  print([
    `Offline replay: ${checks.length - offlineFailed.length}/${checks.length} checks passed. Criterion applied to the saved answer: ${offlineVerdict} (information only when a check failed).`,
    "",
    "What this proves: the saved policy is intact, the saved receipt agrees with that policy, the paid request is the frozen request, and the saved answer is internally consistent and priced as receipted.",
    "What it does not prove: that the answer is true, that the stored upstream bytes are unaltered, or that the payment settled. Those live outside this folder. Run again with --online for the read-only verification against the node, the miner's stored evidence and the SEC.",
    offlineFailed.length ? `HOLD: ${offlineFailed.length} check(s) failed, listed above.` : "REPLAY OK (offline).",
  ].join("\n"));
  process.exit(offlineFailed.length ? 1 : 0);
}

// --- 5. online, read-only: the same chain the buy command ran ---------------
const f = ((input: RequestInfo | URL, init?: RequestInit) =>
  fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(45000) })) as typeof fetch;

const verified = await verifyPurchase({
  payer: String(receipt?.payer ?? ""),
  minerSlug: "verireceipt",
  signalHash: String(body.signal_hash ?? ""),
  valueField: "filing_count",
  engineResult: (body.result ?? {}) as Record<string, unknown>,
  intent: RESEARCH_INTENT,
  fieldStatus: body.field_status as Record<string, FieldStatus>,
}, f);
for (const c of verified.checks) add(c.name, c.ok, c.detail);

const research = await evaluateResearch(plan, verified, f, new Date(receiptMs));
// Freshness is this replay's own rule: anchored on the plan, never on the wall clock, so a
// folder replayed days later is judged by the plan's own window. The composition below is
// the buy command's, shared from src/research.ts, and its three checks are added once.
const delivery = await checkDelivery(Number(receipt?.epoch_id), String(receipt?.receipt_hash ?? ""), f);
const epoch = await checkEpochConsistency({ claimedEpoch: Number(receipt?.epoch_id), receiptTimeMs: receiptMs }, f);
const receiptOk = String(receipt?.intent) === RESEARCH_INTENT &&
  receiptFreshAgainstPlan(plan, receiptMs, planMs, planMs);
applyReceiptLevelChecks(research, {
  intent: String(receipt?.intent ?? ""),
  timestamp: Number(receipt?.timestamp),
  epoch_id: Number(receipt?.epoch_id),
  receipt_hash: String(receipt?.receipt_hash ?? ""),
  amount_uusdc: String(receipt?.amount_uusdc ?? ""),
  payer: String(receipt?.payer ?? ""),
}, receiptOk, delivery, epoch);
for (const c of research.checks) add(c.name, c.ok, (c as { detail?: string }).detail ?? "recounted from the stored SEC bytes");

const failed = checks.filter(c => !c.ok);
const verdict = failed.length ? "HOLD" : research.status;

print([
  `Read-only replay: ${checks.length - failed.length}/${checks.length} checks passed.`,
  `Independent result: ${research.status} — ${research.reason}`,
  `Delivery: ${delivery.status}. Settlement is not claimed: a pending delivery is not inclusion.`,
  failed.length ? `HOLD: ${failed.length} check(s) failed, listed above.` : `REPLAY OK (online, read-only).`,
].join("\n"));

if (writeReport) {
  if (has("report.json")) fail("HOLD · report.json already exists in this run directory; refusing to overwrite the original record.");
  const report = {
    version: "research-run-v1",
    replay: {
      kind: "post-payment-replay",
      recorded_at: new Date().toISOString(),
      note: "Assembled after the paid call from this run directory's saved paid response. No second payment, no signature and no wallet were used. The original run's own files are unchanged.",
    },
    plan,
    plan_hash: hash,
    completed_at: new Date().toISOString(),
    result: research,
    testnet_amount_uusdc: String(receipt?.amount_uusdc ?? ""),
    nonce: String(auth?.nonce ?? ""),
    receipt,
    signal_hash: body.signal_hash,
    verification_checks: verified.checks,
    delivery,
    epoch,
    accounting_limit: "Official pending is not inclusion or finalized settlement. Proof shape is checked, not a local Merkle walk.",
    source_limit: "Own team's direct purchase. No independent-use or ranked-routing claim.",
  };
  writeFileSync(join(root, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  const appendix = researchMarkdown(plan, hash, research) +
    `\n## Payment evidence\n\nSepolia test amount: ${String(receipt?.amount_uusdc)} micro-USDC.\n\nSignal: ${String(body.signal_hash)}\n\nReceipt: ${String(receipt?.receipt_hash)}; epoch ${String(receipt?.epoch_id)}; delivery ${delivery.status}.\n\nThis appendix and its report.json were assembled by replay-paid-response.ts from the run's saved paid response. No second payment was made.\n\n${report.accounting_limit}\n`;
  writeFileSync(join(root, "appendix.md"), appendix, { flag: "wx" });
  console.log(`\nWrote report.json and appendix.md in ${root} (post-payment replay, no second payment).`);
}

process.exit(failed.length ? 1 : 0);
