// BRIEF 21 — TRANSACTION_RISK multi-chain location and blob chain screening.
// Offline only: every RPC body here is a SYNTHETIC, labelled body built from the
// repo's real ethereum fixtures with a relabelled hash, plus synthetic wallet and
// SDN bodies. No live call is made; the transport is a stub.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-multichain-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, parseChainBlob, PROBE_CHAINS, familyFromTag, classifySdnAddress } from "../src/handlers/transactionRisk";
import { answerDiagnostics } from "../src/core/answerClass";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";

const ethTx = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const ethRc = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
// SYNTHETIC hash: the fixture bodies relabelled so the locate path can be exercised
// on any chain. Nothing here is a claim about a real transaction on those chains.
const HASH = "0x" + "3c".repeat(32);
const TX = { ...ethTx, hash: HASH };
const RC = { ...ethRc, transactionHash: HASH };
const sdnRaw = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
const TO = "0x198b7b6b6e4f89d0e2a622a378c2d5325e7b6013";
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });
const chainOf = (url: string) => Object.keys(CHAIN_RPCS).find((c) => CHAIN_RPCS[c].includes(url)) ?? null;

type Call = { url: string; method: string };
type Plan = { holds: string[]; errorOn?: string[]; quietWallet?: boolean; sdn?: string };
function stub(plan: Plan): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(plan.sdn ?? sdnWithout, { status: 200 });
    // The Bitcoin leg: both Esplora mirrors answer 404 for an EVM hash, which is a definite absence, so a test that
    // is about the EVM scan is not silently turned into an incomplete scan by the non-EVM coverage.
    if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    calls.push({ url: u, method });
    const chain = chainOf(u) ?? "";
    if (plan.errorOn?.includes(chain)) throw new Error("synthetic probe outage");
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(plan.holds.includes(chain) ? TX : null));
    if (method === "eth_getTransactionReceipt") return new Response(rpcBody(plan.holds.includes(chain) ? RC : null));
    if (method === "eth_getTransactionCount") return new Response(rpcBody(plan.quietWallet ? "0x0" : "0x5"));
    if (method === "eth_getBalance") return new Response(rpcBody(plan.quietWallet ? "0x0" : "0xde0b6b3a7640000"));
    return new Response(rpcBody(null));
  });
  return calls;
}

const PAY = "Score the chargeback risk of a $42 electronics purchase: first-time customer, card not present.";
const erc20 = "0xa9059cbb" + "0".repeat(24) + "6d31d4dc9586d7fbb4a7eecf9d2f62c21b2b48aa" + "0".repeat(58) + "989680";
const blob = (chain: string, data: string | null = erc20) => JSON.stringify({
  vendor: "DataForge API", purpose: PAY,
  evidence: JSON.stringify({ chain, to: TO, data }),
});

// 2026-12-16: PROBE_CHAINS grew from five mainnet chains to seven, adding sepolia and base-sepolia at the END of the
// order so no mainnet ask pays a new leg. Every count and scope string below moved with it: '1 of 5' is now '1 of 7',
// the locator stage is '7-chain locator', and the full scope names the two testnets. The old promise - five chains and
// nothing else - is what these assertions used to hold.
describe("bare 64-hex hash: sequential single-probe locate", () => {
  it("locates the hash on base when ethereum has nothing, and grades on base's own quorum", async () => {
    const calls = stub({ holds: ["base"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.risk_level).toBe("LOW");
    expect(String(out.answer)).toContain("on base");
    expect(String(out.answer)).not.toContain("on ethereum");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.chain).toBe("base");
    expect(ev.narrowing).toContain("single-probe scan over 5 EVM chains");
    expect(ev.probe_errors).toBe(0);
    expect(ev.probe_bodies.ethereum).toContain('"result":null');
    // Every quorum receipt leg is a base RPC: the ethereum list is never used to grade.
    const receiptUrls = calls.filter((c) => c.method === "eth_getTransactionReceipt").map((c) => c.url);
    expect(new Set(receiptUrls)).toEqual(new Set(CHAIN_RPCS.base));
    expect(receiptUrls.some((u) => CHAIN_RPCS.ethereum.includes(u))).toBe(false);
    // Exactly one probe per chain, in the declared order, before any quorum call.
    const probes = calls.filter((c) => c.method === "eth_getTransactionByHash").map((c) => chainOf(c.url));
    expect(probes.slice(0, PROBE_CHAINS.length)).toEqual([...PROBE_CHAINS]);
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", out).answerClass).toMatchObject({ mode: "hash_lookup", found_chain: "base", probe_errors_bucket: "0" });
  });

  it("a clean all-null scan issues NO risk level or score: TX_NOT_FOUND, found false, every probed chain named", async () => {
    stub({ holds: [] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    // Rewritten 2026-12-07: this test used to pin risk_level LOW / risk_score 0.2 for a hash no chain returned, which
    // asserted a verdict on a transaction that was never located. A not-found hash is now unassessed, not low-risk.
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.measured).toBe(false);
    expect(out.found).toBe(false);
    expect(out.verdict).toBe("unverified");
    expect(out.subject).toBe(HASH);
    expect(out.subject_type).toBe("transaction");
    expect(Array.isArray(out.signals)).toBe(true);
    expect(out.signals.join(" ")).toContain("NOT_FOUND_ON_PROBED_CHAINS");
    expect(out.signals.join(" ")).toContain("ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia");
    expect(String(out.summary)).toContain("ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia");
    expect(String(out.summary)).toContain("not proof it does not exist on another chain");
    expect(String(out.summary)).toContain("no risk level and no risk score are issued");
    expect(out.confidence).toBe(0);
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.found).toBe(false);
    expect(ev.probe_errors).toBe(0);
    expect(ev.probe_bodies.ethereum).toContain('"result":null');
  });

  it("a hash that resolves on two chains is AMBIGUOUS_CHAIN, never a pick", async () => {
    stub({ holds: ["base", "arbitrum"] });
    await expect(handleTransactionRisk({ transaction: HASH })).rejects.toMatchObject({
      status: 422, code: "AMBIGUOUS_CHAIN", message: expect.stringContaining("base, arbitrum"),
    });
  });

  it("a probe that errors is unknown, never absence: the limitation answer, not a 422 and not the LOW floor", async () => {
    stub({ holds: [], errorOn: ["polygon"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    // The refusal became an answer, but the honesty it carried stays: this is not a negative and not a grade.
    expect(out.found).toBeNull();
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.probe_chains_failed).toEqual(["polygon"]);
    expect(String(out.answer)).toContain("did not return a readable answer on 1 of 7 chains (polygon)");
    expect(String(out.answer)).toContain("absence from the probed chains is not established");
    expect(String(out.answer)).not.toContain("every probe answered cleanly");
    expect(out.verdict).not.toBe("low_risk");
  });
});

describe("JSON blob: the blob's own chain key is screened", () => {
  it("parses chain and to from the nested evidence string, and refuses to invent a chain", () => {
    expect(parseChainBlob(blob("base"))).toMatchObject({ chain: "base", normalized: "base", to: TO });
    expect(parseChainBlob(blob("SOLANA"))).toMatchObject({ chain: "solana", normalized: null });
    expect(parseChainBlob(PAY)).toBeNull();
    expect(parseChainBlob(JSON.stringify({ evidence: "not json" }))).toBeNull();
  });

  it("a chain=base blob gets wallet, SDN and ERC-20 lines while the rubric framing stays", async () => {
    const calls = stub({ holds: [], quietWallet: true });
    const out = (await handleTransactionRisk({ transaction: blob("base") })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    const ans = String(out.answer);
    expect(ans.startsWith("Chargeback risk score")).toBe(true);
    expect(ans).toContain("NOT a calibrated chargeback probability");
    expect(ans).toContain("External evidence on base:");
    expect(ans).toContain("WALLET_QUIET");
    expect(ans).toContain("no behaviour of its own to assess");
    expect(ans).toContain("never a claim that it is safe");
    expect(ans).toContain("SANCTIONS_SCREEN");
    expect(ans).toContain("never a clearance");
    expect(ans).toContain("ERC20_TRANSFER");
    expect(ans).toContain("base units");
    expect(ans).toContain(TO);
    expect(out.sanctions_screened).toBe(true);
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.chain_screening.chain).toBe("base");
    expect(ev.chain_screening.address).toBe(TO);
    expect(ev.chain_screening.raw_bodies.nonce).toBeDefined();
    expect(ev.chain_screening.raw_bodies.balance).toBeDefined();
    expect(ev.chain_screening.raw_bodies.sdn).toBeDefined();
    // One configured RPC for the screen, sequential; no chain probe is involved.
    const reads = calls.filter((c) => c.method === "eth_getTransactionCount" || c.method === "eth_getBalance");
    expect(reads.map((c) => c.url)).toEqual([CHAIN_RPCS.base[0], CHAIN_RPCS.base[0]]);
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", out).answerClass).toMatchObject({ found_chain: "base", probe_errors_bucket: "0" });
  });

  it("a non-transfer selector is not disclosed as an ERC-20 transfer", async () => {
    stub({ holds: [] });
    const out = (await handleTransactionRisk({ transaction: blob("base", "0x095ea7b3" + "0".repeat(128)) })) as Record<string, any>;
    expect(String(out.answer)).toContain("External evidence on base:");
    expect(String(out.answer)).not.toContain("ERC20_TRANSFER");
  });

  it("an unsupported chain is disclosed as unscreened and the answer stays rubric-only", async () => {
    const calls = stub({ holds: [] });
    const out = (await handleTransactionRisk({ transaction: blob("solana") })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    expect(String(out.answer)).toContain('chain "solana" is not screened');
    expect(String(out.answer)).toContain("screened chains: ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia");
    expect(String(out.answer)).not.toContain("WALLET_");
    expect(out.sanctions_screened).toBe(false);
    expect(calls.filter((c) => c.method !== "eth_getTransactionByHash").length).toBe(0);
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", out).answerClass).toMatchObject({ found_chain: "none", probe_errors_bucket: "0" });
  });

  it("a screen read that errors is disclosed as unavailable, never as a zero", async () => {
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      if (method === "eth_getBalance") throw new Error("synthetic balance outage");
      return new Response(rpcBody("0x5"));
    });
    const out = (await handleTransactionRisk({ transaction: blob("base") })) as Record<string, any>;
    const ans = String(out.answer);
    expect(ans).toContain("SCREEN_UNAVAILABLE");
    expect(ans).toContain("no value is assumed");
    expect(ans).not.toContain("WALLET_QUIET");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.chain_screening.balance_wei).toBeNull();
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", out).answerClass).toMatchObject({ probe_errors_bucket: "1+" });
  });
});

describe("amendment: a JSON object with vendor + numeric amount is payment context", () => {
  it("classifies the graded blob shape as payment context with the amount from its field, no network", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out = (await handleTransactionRisk({ transaction: JSON.stringify({ vendor: "DataForge API", amount_usd: 42, purpose: "30-day API credits for an autonomous research agent" }) })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    expect(out.risk_score).toBe(0);
    expect(out.signals).toEqual(["AMOUNT: +0.00: 42 USD"]);
    expect(out.not_assessed).toEqual([]);
    expect(String(out.answer)).toContain("NOT a calibrated chargeback probability");
    expect(out.sanctions_screened).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("the graded blob with a chain=base evidence string screens on base", async () => {
    const calls = stub({ holds: [], quietWallet: true });
    const graded = JSON.stringify({ vendor: "DataForge API", amount_usd: 42, purpose: "30-day API credits for an autonomous research agent", evidence: JSON.stringify({ chain: "base", to: TO, data: erc20 }) });
    const out = (await handleTransactionRisk({ transaction: graded })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    expect(String(out.answer)).toContain("External evidence on base:");
    expect(calls.some((c) => c.method === "eth_getTransactionCount")).toBe(true);
  });

  // Recorded fixture: the TRANSACTION_RISK row at 2026-12-01T19:56:27Z in the public devnode feed.
  const RECORDED = "{\"vendor\":\"DataForge API\",\"amount_usd\":42,\"purpose\":\"30-day API credits for an autonomous research agent\",\"evidence\":\"{\\\"chain\\\":\\\"base\\\",\\\"to\\\":\\\"0x198B7B6b6E4f89d0e2A622A378C2D5325E7B6013\\\",\\\"data\\\":\\\"0xa9059cbb0000000000000000000000006d31d4dc9586d7fbb4a7eecf9d2f62c21b2b48aa0000000000000000000000000000000000000000000000000000000000989680\\\",\\\"requested_by\\\":\\\"procurement-agent\\\"}\"}";

  it("the recorded vendor+amount blob is payment context and screens its base evidence", async () => {
    const calls = stub({ holds: [], quietWallet: true });
    const out = (await handleTransactionRisk({ transaction: RECORDED })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    expect(out.risk_score).toBe(0);
    expect(String(out.answer)).toContain("External evidence on base:");
    expect(String(out.answer)).toContain("0x198b7b6b6e4f89d0e2a622a378c2d5325e7b6013");
    expect(calls.some((c) => c.method === "eth_getTransactionCount")).toBe(true);
  });

  it("prose with a dollar amount and no second signal group stays scenario", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out = (await handleTransactionRisk({ transaction: "Transfer $2,400 to the treasury wallet" })) as Record<string, any>;
    expect(out.assessment_mode).toBe("scenario");
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    JSON.stringify(["vendor", 42]),
    JSON.stringify({ amount_usd: 42 }),
    JSON.stringify({ vendor: "DataForge API", amount: "42" }),
    JSON.stringify({ vendor: "", amount_usd: 42 }),
    JSON.stringify({ vendor: "DataForge API", amount_usd: -42 }),
    JSON.stringify({ vendor: "DataForge API", amount_usd: null }),
    "true",
    "null",
  ])("a JSON value without vendor and a numeric amount stays scenario: %s", async (input) => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out = (await handleTransactionRisk({ transaction: input })) as Record<string, any>;
    expect(out.assessment_mode).toBe("scenario");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("pins: unknown probe bodies and unread wallet state are never turned into facts", () => {
  it("a probe that answers with a different hash counts as unknown, so the scan serves the limitation and never a hit", async () => {
    const calls: Call[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      const method = JSON.parse(String(init?.body ?? "{}")).method as string;
      calls.push({ url: u, method });
      // SYNTHETIC: one misbehaving RPC on base returns a well-formed body for another hash.
      if (method === "eth_getTransactionByHash") return new Response(rpcBody(chainOf(u) === "base" ? { ...TX, hash: "0x" + "5d".repeat(32) } : null));
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    // Unknown is not absence: no grade, no LOW floor, and the limitation is named once.
    expect(out.found).toBeNull();
    expect(out.risk_level).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.probe_chains_failed).toEqual(["base"]);
    expect(String(out.answer)).toContain("did not return a readable answer on 1 of 7 chains (base)");
    expect(String(out.answer)).toContain("absence from the probed chains is not established");
    expect(String(out.answer)).not.toContain("every probe answered cleanly");
    // the mismatched chain is unknown: never graded, never quorum-polled, no receipt read. Its legs are tried in
    // configured order before it is failed, so the locator makes one call per chain plus base's remaining legs, and
    // the last word on base is still "unknown", never a hit and never an absence.
    const locatorCalls = calls.filter((c) => c.method === "eth_getTransactionByHash");
    expect(locatorCalls).toHaveLength(PROBE_CHAINS.length - 1 + CHAIN_RPCS.base.length);
    expect(new Set(locatorCalls.filter((c) => CHAIN_RPCS.base.includes(c.url)).map((c) => c.url)).size).toBe(CHAIN_RPCS.base.length);
    expect(calls.some((c) => c.method === "eth_getTransactionReceipt")).toBe(false);
    expect(calls.filter((c) => chainOf(c.url) === "base" && c.method === "eth_getTransactionByHash")).toHaveLength(CHAIN_RPCS.base.length);
  });

  it("a nonce read that errors is never printed as WALLET_QUIET, even when the balance reads 0", async () => {
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      const method = JSON.parse(String(init?.body ?? "{}")).method as string;
      if (method === "eth_getTransactionCount") throw new Error("synthetic nonce outage");
      if (method === "eth_getBalance") return new Response(rpcBody("0x0"));
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: blob("base") })) as Record<string, any>;
    const ans = String(out.answer);
    expect(ans).toContain("SCREEN_UNAVAILABLE");
    expect(ans).toContain("no value is assumed");
    // one failed read suppresses the wallet-state line entirely
    expect(ans).not.toContain("WALLET_QUIET");
    expect(ans).not.toContain("WALLET_ACTIVITY");
    expect(ans).not.toContain("has sent no transactions");
    // the rest of the payment_context answer is unchanged
    expect(ans).toContain("Chargeback risk score");
    expect(ans).toContain("NOT a calibrated chargeback probability");
    expect(ans).toContain("SANCTIONS_SCREEN");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.chain_screening.nonce).toBeNull();
    expect(ev.chain_screening.balance_wei).toBe("0");
  });
});

describe("Change C: a bare base58 signature is unchanged", () => {
  it("still takes the local scenario path with no network call", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    // Rewritten 2026-12-07: this used a 44-character base58 string, which is an address shape and is now screened as
    // one (a family the corpus cannot hold is refused by name). Prose is what stays local, so prose is what this test
    // asserts.
    const out = (await handleTransactionRisk({ transaction: "the transfer of 2 ETH from a cold wallet to an exchange" })) as Record<string, any>;
    expect(out.assessment_mode).toBe("scenario");
    expect(out.risk_score).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });
});

// K1/K2/K3, round five of review, 2026-12-07. The rule the reviewer gave: a gate that only edits the sentence leaves
// the number and the evidence behind it saying the old thing, so each of these pins a field, not a phrase.
describe("round five: an exact list match moves the grade, not only the sentence", () => {
  const LISTED = "0xc917c3fa468f2c4b9c84c72caa46420eb9825249"; // an ETH row in the fixture SDN excerpt
  const blobTo = (to: string) => JSON.stringify({ vendor: "DataForge API", purpose: PAY, evidence: JSON.stringify({ chain: "base", to, data: erc20 }) });

  it("a payment-context blob whose evidence.to is a listed address is CRITICAL at score 1, and the rubric score is kept as its own field", async () => {
    // The full excerpt, not the stub's default corpus (which rewrites the ETH rows to an unlisted address).
    stub({ holds: [], quietWallet: true, sdn: sdnRaw });
    const out = (await handleTransactionRisk({ transaction: blobTo(LISTED) })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    // The grade is the ground truth, not the chargeback heuristic that used to serve MEDIUM 0.25 here.
    expect(out.risk_level).toBe("CRITICAL");
    expect(out.risk_score).toBe(1);
    expect(out.risk_basis).toBe("sdn_exact_match");
    expect(out.sanctions_screened).toBe(true);
    expect(out.sanctions_match).toBe(true);
    // The heuristic value is not lost, it just no longer decides the grade.
    expect(out.rubric_score).toBeLessThan(1);
    expect(out.rubric_risk_level).not.toBe("CRITICAL");
    const ans = String(out.answer);
    expect(ans.startsWith("Sanctions match, ground truth:")).toBe(true);
    expect(ans).toContain("supersedes the chargeback score");
    expect(ans).toContain("NOT a calibrated chargeback probability");
    expect(out.verdict).toBe("risk_flagged");
    // A reader of signals alone must not see heuristics under a score of 1: the ground-truth line leads them.
    expect(String(out.signals[0]).startsWith("SANCTIONS_MATCH:")).toBe(true);
    expect(String(out.signals[0])).toContain("ground truth");
    expect(String(out.signals[0])).toContain(LISTED);
    expect(out.signals.length).toBeGreaterThan(1); // the chargeback lines are still there, after it
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.risk_score).toBe(1);
    expect(ev.risk_basis).toBe("sdn_exact_match");
    expect(ev.sanctions_match).toBe(true);
    expect(String(out.receipt.upstream_url)).toBe("local:payment-risk-disclosed-rubric");
  });

  it("a corpus that cannot hold an EVM address says screened false in the field AND in the evidence object", async () => {
    // The same CSV rows, relabelled to the two families that are not EVM, so the corpus is well formed and simply
    // cannot hold this address. The gate must say so instead of reporting a clean negative.
    const sdnNoEvm = sdnRaw
      .replace(/Digital Currency Address - ETH 0xc917c3fa468f2c4b9c84c72caa46420eb9825249/g, "Digital Currency Address - XBT 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")
      .replace(/Digital Currency Address - ETH 0x8589427373D6D84E98730D7795D8f6f8731FDA16/g, "Digital Currency Address - SOL 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    stub({ holds: [], quietWallet: true, sdn: sdnNoEvm });
    const out = (await handleTransactionRisk({ transaction: blobTo(LISTED) })) as Record<string, any>;
    expect(out.sanctions_screened).toBe(false);
    expect(out.sanctions_match).toBeNull(); // not false: unscreened is not a clean negative
    expect(out.risk_basis).toBe("disclosed_rubric");
    expect(String(out.answer)).toContain("SANCTIONS_NOT_SCREENED");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    // The contradiction K2 named: screened:true beside sdn_screened:false.
    expect(ev.chain_screening.sdn_screened).toBe(false);
    expect(ev.chain_screening.screened).toBe(false);
    expect(ev.chain_screening.chain_probed).toBe(true);
  });

  it("the address path keeps its null grade and states risk_basis sdn_exact_match beside it", async () => {
    stub({ holds: [], quietWallet: true, sdn: sdnRaw });
    const out = (await handleTransactionRisk({ transaction: LISTED })) as Record<string, any>;
    expect(out.assessment_mode).toBe("address_screening");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.sanctions_match).toBe(true);
    expect(out.risk_basis).toBe("sdn_exact_match");
  });

  it("an incomplete hash carries no address, so risk_basis says nothing was screened rather than that a screening ran", async () => {
    // "0x1234" is the shape that fired the third arm before this test existed: matched is null, sdnFailure is false, and
    // address_screening_only told a consumer a screening ran when there was no address to screen.
    stub({ holds: [], quietWallet: true, sdn: sdnRaw });
    for (const input of ["0x1234", "0xnothex"]) {
      const out = (await handleTransactionRisk({ transaction: input })) as Record<string, any>;
      expect(out.assessment_mode).toBe("incomplete_hash");
      expect(out.sanctions_screened).toBe(false);
      expect(out.sanctions_match).toBeNull();
      expect(out.risk_basis).toBe("no_address_to_screen");
    }
  });

  it("the scenario path states sanctions_match as an explicit null, not an absent field", async () => {
    const out = (await handleTransactionRisk({ transaction: "0.5 ETH transfer with an unlimited token approval on a new contract" })) as Record<string, any>;
    expect(out.assessment_mode).toBe("scenario");
    expect(out.sanctions_screened).toBe(false);
    expect(out.sanctions_match).toBeNull();
    expect("sanctions_match" in out).toBe(true);
    // No grade is invented on the scenario path from a field that never screened anything.
    expect(out.risk_basis).toBeUndefined();
  });

  it("the graded EVM hash answer states both sanctions fields the other sites state", async () => {
    stub({ holds: ["ethereum"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.risk_level).toBe("LOW");
    expect(out.sanctions_screened).toBe(true);
    expect(out.sanctions_match).toBe(false);
  });
});

describe("round five: one chain, one name", () => {
  it("BSC and BNB are different chains and neither borrows the other's name", () => {
    expect(familyFromTag("BSC")).toBe("bsc");
    expect(familyFromTag("BNB")).toBe("bnb-beacon-chain");
    // A bech32 BNB Beacon Chain row is not an EVM address and must not be filed as one.
    expect(classifySdnAddress("bnb1grpf0955h0ykzq3ar5nmum7y6gdfl6lxfn46h2", "BNB")).toBe("bnb-beacon-chain");
  });

  it("an address in EVM format is in the evm family whatever tag it carries, so a BSC-tagged 0x row still gates evm", () => {
    expect(classifySdnAddress("0x198b7b6b6e4f89d0e2a622a378c2d5325e7b6013", "BSC")).toBe("evm");
    expect(classifySdnAddress("0x198b7b6b6e4f89d0e2a622a378c2d5325e7b6013", "ETH")).toBe("evm");
  });
});

// The worst answer this service could give is a clean negative against a corpus that was empty or partial, and it
// would be silent. These pin the guard at the source: a 200 whose body carries no address entry, or no entry of the
// family being screened, must serve an unscreened answer with a named reason, never "screened, no match".
describe("an empty or family-less corpus is never a clean negative", () => {
  it("a 200 with zero address entries serves an unscreened blob answer with a named reason", async () => {
    // Well formed CSV rows, none of them a Digital Currency Address entry: the export answered, with nothing in it.
    const empty = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "DOB 01 Jan 1970");
    stub({ holds: [], quietWallet: true, sdn: empty });
    const out = (await handleTransactionRisk({ transaction: JSON.stringify({ vendor: "DataForge API", purpose: PAY, evidence: JSON.stringify({ chain: "base", to: TO, data: erc20 }) }) })) as Record<string, any>;
    expect(out.sanctions_screened).toBe(false);
    expect(out.sanctions_match).toBeNull(); // not false: an empty corpus is a limitation, not a clearance
    expect(out.risk_basis).toBe("disclosed_rubric");
    const ans = String(out.answer);
    expect(ans).toContain("SCREEN_UNAVAILABLE");
    expect(ans).not.toContain("SANCTIONS_SCREEN:");
    expect(ans).not.toContain("no exact match");
  });

  it("a corpus with no entry of the screened family abstains by name instead of reporting no match", async () => {
    const sdnNoEvm = sdnRaw
      .replace(/Digital Currency Address - ETH 0xc917c3fa468f2c4b9c84c72caa46420eb9825249/g, "Digital Currency Address - XBT 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")
      .replace(/Digital Currency Address - ETH 0x8589427373D6D84E98730D7795D8f6f8731FDA16/g, "Digital Currency Address - SOL 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    stub({ holds: [], quietWallet: true, sdn: sdnNoEvm });
    const out = (await handleTransactionRisk({ transaction: JSON.stringify({ vendor: "DataForge API", purpose: PAY, evidence: JSON.stringify({ chain: "base", to: TO, data: erc20 }) }) })) as Record<string, any>;
    expect(out.sanctions_screened).toBe(false);
    expect(out.sanctions_match).toBeNull();
    expect(String(out.answer)).toContain("SANCTIONS_NOT_SCREENED");
    expect(String(out.answer)).toContain("cannot hold an EVM address");
  });
});
