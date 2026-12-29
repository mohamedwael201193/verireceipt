// Payment-context chargeback rubric on /v1/transaction-risk free text. No network is used.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/payment-risk-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
import { assessPayment, PAYMENT_RUBRIC } from "../src/handlers/paymentRisk";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

const EX = "Score the chargeback risk of a $2,400 electronics purchase on a card that made 6 attempts in 10 minutes.";
let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["info", "log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  vi.stubGlobal("fetch", async () => { throw new Error("no network expected"); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const run = (t: string) => handleTransactionRisk({ transaction: t }) as Promise<any>;

describe("contract example", () => {
  it("scores 0.65 HIGH with three signals, the rubric, no probability value, and a receipt over the evidence", async () => {
    const out = await run(EX);
    expect(out.risk_score).toBe(0.65);
    expect(out.risk_level).toBe("HIGH");
    expect(out.assessment_mode).toBe("payment_context");
    expect(out.signals).toEqual(["AMOUNT: +0.20: 2,400 USD", "VELOCITY: +0.30: 6 attempts in 10 minutes", "MERCHANT_CATEGORY: +0.15: electronics"]);
    expect(out.not_assessed).toEqual([]);
    expect(out.rubric).toBe(PAYMENT_RUBRIC);
    expect(out.verdict).toBe("unverified");
    expect(out.confidence).toBe(0);
    expect(out.sanctions_screened).toBe(false);
    // THE VERDICT LEADS (2026-12-29). The score is still served and still labelled as the rubric sum, but the
    // sentence starts with the judgement and says whether any named behaviour is behind it.
    expect(out.answer.startsWith("HIGH: no named behavioural signal in the description. Rule-based rubric score 0.65 of 1.00 from amount 2,400 USD +0.20; ")).toBe(true);
    expect(out.answer).toContain("merchant category electronics +0.15");
    expect(out.answer).toContain("6 attempts in 10 minutes +0.30");
    expect(out.answer).toContain("NOT a calibrated chargeback probability");
    expect(JSON.stringify(out)).not.toMatch(/"probability|%/);
    expect(out.receipt.upstream_url).toBe("local:payment-risk-disclosed-rubric");
    const ev = await getReceiptEvidence(out.receipt.receipt_id);
    expect(sha256Hex(String(ev.evidence))).toBe(out.receipt.raw_response_sha256);
    const j = JSON.parse(String(ev.evidence));
    expect(j).toMatchObject({ mode: "payment_context", input: EX, rubric: PAYMENT_RUBRIC, risk_score: 0.65 });
  });
  it("no log line contains the input", async () => {
    await run(EX);
    for (const l of logs) expect(l).not.toContain("electronics");
  });
});

describe("scoring", () => {
  it("$45 grocery with no velocity is still assessed: LOW 0.00", async () => {
    const out = await run("Score the chargeback risk of a $45 grocery purchase");
    expect(out.assessment_mode).toBe("payment_context");
    expect([out.risk_score, out.risk_level]).toEqual([0, "LOW"]);
  });
  it("a bare count needs an attempt word", () => {
    expect(assessPayment("$40 grocery, 7 purchases")!.signals.map((s) => s.signal)).toEqual(["AMOUNT", "MERCHANT_CATEGORY"]);
    expect(assessPayment("$40 grocery, 7 authorizations")!.signals.some((s) => s.signal === "VELOCITY")).toBe(true);
  });
  it("amount tiers", () => {
    const pts = (a: string) => assessPayment(`$${a} grocery`)!.signals[0].hundredths;
    expect(["99.99", "100", "499", "500", "999", "1,000", "2,499", "2,500", "10000"].map(pts)).toEqual([0, 5, 5, 10, 10, 20, 20, 30, 30]);
    expect(assessPayment("1200 dollars of jewelry")!.signals[0].hundredths).toBe(20);
  });
  it("velocity windows", () => {
    const v = (s: string) => assessPayment(`$50 grocery, ${s}`)!.signals.find((x) => x.signal === "VELOCITY")?.hundredths;
    expect([v("5 attempts in 60 minutes"), v("3 attempts within 20 minutes"), v("2 attempts in 5 minutes"), v("1 attempts in 5 minutes")]).toEqual([30, 15, 5, 0]);
    expect([v("5 attempts in 2 hours"), v("4 attempts in 2 hours"), v("9 attempts in 1 day"), v("9 attempts in 3 days"), v("7 attempts")]).toEqual([10, 0, 10, 0, 10]);
  });
  it("chargeback history: none scores 0 and is listed; 2 previous scores 0.30; 1 scores 0.20", async () => {
    const none = await run("$300 grocery purchase, no prior chargebacks");
    expect(none.risk_score).toBe(0.05);
    expect(none.signals).toContain("CHARGEBACK_HISTORY: +0.00: 0 prior chargebacks");
    expect((await run("$300 grocery, 2 previous chargebacks")).risk_score).toBe(0.35);
    expect(assessPayment("$40 grocery, 2 previous chargebacks")!.score).toBe(0.3);
    expect(assessPayment("$40 grocery, 1 chargeback")!.score).toBe(0.2);
    expect(assessPayment("$40 grocery, clean chargeback history")!.signals.find((s) => s.signal === "CHARGEBACK_HISTORY")).toMatchObject({ signal: "CHARGEBACK_HISTORY", hundredths: 0 });
    expect(assessPayment("$40 grocery, chargeback history is on file")!.signals.find((s) => s.signal === "CHARGEBACK_HISTORY")!.value).toBe("mentioned without a count");
  });
  it("category lists: first mention wins", () => {
    expect(assessPayment("$40 hotel and electronics")!.signals.find((s) => s.signal === "MERCHANT_CATEGORY")).toMatchObject({ hundredths: 5, value: "hotel" });
    expect(assessPayment("$40 gift cards")!.signals.at(-1)!.hundredths).toBe(15);
    expect(assessPayment("$40 pharmacy")!.signals.at(-1)!.hundredths).toBe(0);
  });
  it("flags score when asserted, not when negated; 3DS is recorded without subtraction", () => {
    expect(assessPayment("$40, card not present")!.score).toBe(0.05);
    expect(assessPayment("$40, card is not online and first purchase")!.score).toBe(0.05);
    expect(assessPayment("$40 grocery, card is not online")!.signals.map((s) => s.signal)).toEqual(["AMOUNT", "MERCHANT_CATEGORY"]);
    expect(assessPayment("$40, cross-border, billing and shipping addresses do not match, high-risk country")!.score).toBe(0.25);
    const s3 = assessPayment("$40 grocery, 3DS passed")!;
    expect(s3.score).toBe(0);
    expect(s3.signals.at(-1)).toMatchObject({ signal: "THREE_DS_OR_AVS_PASSED", hundredths: 0 });
  });
  it("caps at 1.0", async () => {
    const out = await run("$9,000 crypto purchase, 9 attempts in 5 minutes, 4 chargebacks, card not present, new customer, cross-border, billing and shipping mismatch, high-risk country");
    expect(out.risk_score).toBe(1);
    expect(out.risk_level).toBe("CRITICAL");
    expect(out.answer).toContain("1.00 of 1.00");
  });
  it("unparsed clauses are listed as not assessed, capped at 5 and trimmed to 80 chars", () => {
    const a = assessPayment(`$900 electronics; the customer likes cats; ${"x".repeat(120)}; a; b; c; d; e`)!;
    expect(a.notAssessed.length).toBe(5);
    expect(a.notAssessed[0]).toBe("the customer likes cats");
    expect(a.notAssessed[1].length).toBe(80);
  });
});

describe("fall-through keeps today's behaviour", () => {
  it("amount-only, non-dollar amount and no-amount text stay scenario risk", async () => {
    for (const t of ["$500 purchase", "Score the chargeback risk of a $500 purchase", "Score a EUR 2,400 electronics purchase with 6 attempts in 10 minutes", "electronics purchase, 6 attempts in 10 minutes", "the transaction reverted"]) {
      const out = await run(t);
      expect(out.assessment_mode, t).toBe("scenario");
    }
  });
  it("hash and address inputs are unaffected", async () => {
    expect((await run("1234")).assessment_mode).toBe("incomplete_hash");
  });
});

// FIXTURE FROM A CAPTURE ROW (2026-12-29). TRANSACTION_RISK_GENERAL, the $45,000 wire scenario, verbatim from
// /diagnostics/answers: "A newly opened crypto-exchange account deposits $45,000 via wire from a high-risk
// jurisdiction, converts to a privacy coin within 4 minutes, and attempts immediate withdrawal to an unhosted
// wallet." We answered 0.45 MEDIUM from amount plus merchant category and said everything else was not assessed.
describe("a described scenario is judged on the behaviours it names", () => {
  const ROW = "A newly opened crypto-exchange account deposits $45,000 via wire from a high-risk jurisdiction, converts to a privacy coin within 4 minutes, and attempts immediate withdrawal to an unhosted wallet.";
  it("names the behaviours, leads with the verdict, and keeps the score labelled as the rubric's", async () => {
    const out = await run(ROW);
    expect(out.answer.startsWith("CRITICAL: ")).toBe(true);
    expect(out.answer).toContain("privacy coin conversion");
    expect(out.answer).toContain("unhosted wallet withdrawal");
    expect(out.answer).toContain("Rule-based rubric score");
    expect(out.answer).toContain("NOT a calibrated chargeback probability");
    expect(out.signals.join(" ")).toContain("PRIVACY_COIN_CONVERSION");
  });
  // THE FIXTURE MUST BE THE SHAPE THAT FAILS, NOT THE ONE THAT PASSES. The capture row above carries
  // "crypto-exchange", which is a MERCHANT_CATEGORY and sets `other` on its own - so it answered payment_context
  // before the behaviour scan could matter. This row has a dollar amount and behaviours and no merchant-category word,
  // which is the shape that fell through to the scenario path until the scan moved above the null check.
  it("a dollar amount plus behaviours and no merchant category is payment context, not a scenario", async () => {
    const out = await run("$900 was sent by an account opened 4 minutes ago to an unhosted wallet.");
    expect(out.assessment_mode).toBe("payment_context");
    expect(out.signals.join(" ")).toContain("ACCOUNT_AGE_UNDER_24H");
    expect(out.signals.join(" ")).toContain("UNHOSTED_WALLET_WITHDRAWAL");
    expect(out.answer.startsWith("MEDIUM: 2 named behaviours in the description")).toBe(true);
  });
  // NEGATION IS READ CLAUSE BY CLAUSE, and these are the forms a lookback misses.
  it.each([
    ["withdrawal to a KYC'd exchange rather than an unhosted wallet", "UNHOSTED_WALLET_WITHDRAWAL"],
    ["a transfer with no evidence of an unhosted wallet", "UNHOSTED_WALLET_WITHDRAWAL"],
    ["paid to a custodial account instead of an unhosted wallet", "UNHOSTED_WALLET_WITHDRAWAL"],
    ["the privacy coin was not used", "PRIVACY_COIN_CONVERSION"],
  ])("does not price a denied behaviour: %s", async (text, signal) => {
    // "electronics" keeps the answer payment_context, so the assertion reads REAL signals rather than an empty
    // assessment. With "$900 order." alone there was no second signal, assessPayment returned null, the handler
    // answered as a scenario with nothing priced, and not.toContain(signal) was true because nothing was measured.
    const out = await run("$900 electronics order. " + text + ".");
    expect(out.signals.join(" ")).not.toContain(signal);
  });
  // THE FIELD AND THE ANSWER MUST NOT CONTRADICT EACH OTHER. Until 29 Dec this text priced AVS mismatch, CVV failure,
  // freight forwarder and a four-minute-old account in the answer and still carried all four in not_assessed, beside a
  // notice saying uncovered details were not assessed. The text is the real epoch-301 capture row, not an invented one.
  it("a behaviour the answer priced is not also listed as not assessed", async () => {
    const out = await run("$950 electronics order, shipping to freight forwarder, AVS mismatch, CVV fail, account age 4 minutes");
    const priced = out.signals.join(" ");
    for (const s of ["AVS_MISMATCH", "CVV_FAILURE", "FREIGHT_FORWARDER", "ACCOUNT_AGE_UNDER_24H"]) expect(priced).toContain(s);
    expect(out.not_assessed).toEqual([]);
  });
  // ...AND THE LIST STILL HOLDS WHAT NO RULE READ, so the fix cannot pass by emptying it.
  it("a clause no rule read stays in not assessed beside a priced behaviour", async () => {
    const out = await run("$950 electronics order, the customer likes cats, AVS mismatch");
    expect(out.signals.join(" ")).toContain("AVS_MISMATCH");
    expect(out.not_assessed).toEqual(["the customer likes cats"]);
  });
});
