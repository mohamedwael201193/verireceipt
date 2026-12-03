// TRANSACTION_RISK_GENERAL answer_class (logging only). Inputs 1 and 2 are the two graded inputs seen in receipts.
// Hash path uses the repo's real RPC fixtures (tests/fixtures/crypto-transfer) and the repo's synthetic-labelled
// SDN excerpt (tests/fixtures/transaction-risk/sdn-excerpt.csv); the transport is a stub, not a live call.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-risk-class-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
import { answerDiagnostics, sanitizeAnswerClass } from "../src/core/answerClass";
import { buildServer } from "../src/server";

const INTENT = "TRANSACTION_RISK_GENERAL";
const txResult = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const receiptResult = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
const TX_HASH = String(txResult.hash).toLowerCase();
const sdnWith = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnWith.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });
// Brief 21: the bare hash is probed once per chain; this stub answers on ethereum only.
const ETH_HOSTS = ["eth-mainnet.public.blastapi.io", "eth.drpc.org", "rpc.mevblocker.io"];
const stubNet = (sdn = sdnWithout) => vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
  if (String(url).includes("ofac.treas.gov")) return new Response(sdn, { status: 200 });
  if (!ETH_HOSTS.some((h) => String(url).includes(h))) return new Response(rpcBody(null), { status: 200 });
  const method = JSON.parse(String(init?.body ?? "{}")).method;
  return new Response(rpcBody(method === "eth_getTransactionReceipt" ? receiptResult : txResult), { status: 200 });
});

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["info", "log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  vi.stubGlobal("fetch", async () => { throw new Error("no network expected"); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const cls = async (t: string) => answerDiagnostics(INTENT, await handleTransactionRisk({ transaction: t })).answerClass;
const NONE = { has_hex_address: false, has_chain_word: false, has_negation: false };

describe("graded inputs", () => {
  it('"400 USDC payment": scenario, LOW, no signal, stable symbol, action pay', async () => {
    expect(await cls("400 USDC payment")).toEqual({ mode: "scenario", risk_level_out: "LOW", signal_count: "0", desc_len_bucket: "<=16", has_amount_token: true, amount_unit_class: "stable_symbol", action_word_class: "pay", protocol_named: false, ...NONE });
  });
  it("the CRV stake sentence: scenario, LOW, no signal, other symbol, stake, protocol named", async () => {
    expect(await cls("User stakes 100 CRV tokens onto Convex Finance for cvxCRV boosting.")).toEqual({ mode: "scenario", risk_level_out: "LOW", signal_count: "0", desc_len_bucket: "41-100", has_amount_token: true, amount_unit_class: "other_symbol", action_word_class: "stake", protocol_named: true, ...NONE });
  });
});

describe("modes", () => {
  it("payment context (the contract example)", async () => {
    const c = await cls("Score the chargeback risk of a $2,400 electronics purchase on a card that made 6 attempts in 10 minutes.");
    expect(c).toMatchObject({ mode: "payment_context", risk_level_out: "HIGH", signal_count: "3+", desc_len_bucket: ">100", has_amount_token: true, amount_unit_class: "usd_sign", action_word_class: "pay", protocol_named: false, has_negation: false });
  });
  it("hash lookup logs only mode and risk fields, and no hash substring anywhere", async () => {
    stubNet();
    const out = await handleTransactionRisk({ transaction: TX_HASH });
    const c = answerDiagnostics(INTENT, out).answerClass!;
    expect(c).toEqual({ mode: "hash_lookup", risk_level_out: "LOW", signal_count: "0", found_chain: "ethereum", probe_errors_bucket: "0" });
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: `/v1/transaction-risk?transaction=${TX_HASH}` });
    await app.close();
    const all = logs.join("\n") + JSON.stringify(c);
    expect(all).not.toContain(TX_HASH);
    expect(all).not.toContain(TX_HASH.slice(2, 14));
    const line = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.event === "request_complete" && l.intent === INTENT);
    expect(res.statusCode).toBe(200);
    expect(line?.answer_class).toEqual({ mode: "hash_lookup", risk_level_out: "LOW", signal_count: "0", found_chain: "ethereum", probe_errors_bucket: "0" });
  });
  it("incomplete hash and address screening: null risk level, mode only", async () => {
    expect(await cls("0x1234abcd")).toEqual({ mode: "incomplete_hash", risk_level_out: null, signal_count: "0" });
    stubNet();
    expect(await cls("0x" + "ab".repeat(20))).toEqual({ mode: "address_screening", risk_level_out: null, signal_count: "0" });
  });
});

describe("flags and privacy", () => {
  it("an address, 123456 and a protocol word never appear in any log line or class value", async () => {
    const addr = "0x" + "ab12cd34ef".repeat(4);
    const text = `Do not approve 123456 USDT to ${addr} on Arbitrum for Aave, swap later`;
    const out = await handleTransactionRisk({ transaction: text });
    const c = answerDiagnostics(INTENT, out).answerClass!;
    expect(c).toMatchObject({ mode: "scenario", has_hex_address: true, has_chain_word: true, has_negation: true, protocol_named: true, amount_unit_class: "stable_symbol", action_word_class: "approve" });
    const app = buildServer();
    await app.inject({ method: "GET", url: `/v1/transaction-risk?transaction=${encodeURIComponent(text)}` });
    await app.close();
    const all = logs.join("\n") + JSON.stringify(c);
    for (const secret of [addr, addr.slice(2, 14), "123456", "Aave", "aave", "Arbitrum", "USDT"]) {
      expect(all).not.toContain(secret);
    }
    const line = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.event === "request_complete" && l.intent === INTENT);
    expect(line?.answer_class).toMatchObject({ has_hex_address: true, desc_len_bucket: ">100" });
  });
  it("only closed values pass the sanitizer: anything else is dropped", () => {
    const safe = sanitizeAnswerClass(INTENT, { mode: "scenario", risk_level_out: "BOGUS", signal_count: "7", desc_len_bucket: "123456", has_amount_token: "yes", amount_unit_class: "0x" + "a".repeat(40), action_word_class: "stake the CRV", protocol_named: 1, has_hex_address: true, has_chain_word: false, has_negation: true, free_text: "secret" });
    expect(safe).toEqual({ mode: "scenario", has_hex_address: true, has_chain_word: false, has_negation: true });
    expect(sanitizeAnswerClass(INTENT, { mode: "hash 0xabc" })).toBeUndefined();
  });
  it("action and amount classes", async () => {
    expect(await cls("swap 5 ETH for DAI")).toMatchObject({ action_word_class: "swap", amount_unit_class: "native_symbol", has_amount_token: true });
    expect(await cls("bridge 10 dollars to base")).toMatchObject({ action_word_class: "bridge", amount_unit_class: "usd_word", has_chain_word: true });
    expect(await cls("something odd happened")).toMatchObject({ action_word_class: "none", amount_unit_class: "none", has_amount_token: false });
    expect(await cls("harvest rewards, 3 widgets")).toMatchObject({ action_word_class: "other", has_amount_token: false });
  });
});

describe("responses are unchanged", () => {
  it("the class is process-local metadata: not in the response body", async () => {
    const out = await handleTransactionRisk({ transaction: "400 USDC payment" });
    expect(JSON.stringify(out)).not.toMatch(/answer_class|desc_len_bucket|risk_level_out|amount_unit_class/);
  });
});
