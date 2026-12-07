import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/token-supply-solana-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTokenSupply } from "../src/handlers/tokenSupply";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Real captures, 2026-12-07T04:23Z to 04:24Z, from https://api.mainnet-beta.solana.com with no key and no account:
// getTokenSupply and getAccountInfo(jsonParsed) for each of the three mints the judge sweep sends. The mint account
// bodies are stored beside this test so the cross-check is pinned by real data.
const MINTS = [
  { mint: "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6", amount: "6640168610139", decimals: 6, ui: 6640168.610139 },
  { mint: "CCz3SGVziFeLYk2xfEstkiqJfYkjaSWb2GCABYsVcjo2", amount: "66241407626", decimals: 6, ui: 66241.407626 },
  { mint: "GyWgeqpy5GueU2YbkE8xqUeVEokCMMCEeUrfbtMw6phr", amount: "374475890390000", decimals: 6, ui: 374475890.39 },
];
const SLOT = 478450292;
const accountBody = (mint: string) => readFileSync(join(__dirname, "fixtures/token-supply-solana", "account-" + mint + ".json"), "utf8");
const supplyBody = (amount: string, decimals: number) =>
  JSON.stringify({ jsonrpc: "2.0", result: { context: { apiVersion: "4.5.0-rc.1", slot: SLOT }, value: { amount, decimals, uiAmount: Number(amount) / 10 ** decimals, uiAmountString: String(Number(amount) / 10 ** decimals) } }, id: 1 });
const accountOverride = (supply: string, decimals: number) =>
  JSON.stringify({ jsonrpc: "2.0", result: { value: { data: { parsed: { info: { supply, decimals } } } } }, id: 1 });

function stubSolana(over: Record<string, () => string> = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
    const host = new URL(String(url)).hostname;
    if (host !== "api.mainnet-beta.solana.com") throw new Error("unexpected host " + host);
    const request = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const mint = String(request.params[0]);
    calls.push(request.method + ":" + mint);
    const found = MINTS.find((m) => m.mint === mint);
    if (!found) return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: "invalid mint" }, id: 1 }));
    const override = over[request.method + ":" + mint];
    if (override) return new Response(override());
    return new Response(request.method === "getTokenSupply" ? supplyBody(found.amount, found.decimals) : accountBody(mint));
  });
  return calls;
}

it.each(MINTS)("the Solana mint $mint measures its own total supply, in whole tokens, with the slot named", async (m) => {
  const calls = stubSolana();
  const out: any = await handleTokenSupply({ token: `${m.mint} solana` });
  expect(out.reason_code).toBeUndefined();
  expect(out.chain).toBe("solana");
  expect(out.decimals).toBe(m.decimals);
  expect(out.supply_base_units).toBe(m.amount);
  expect(out.total_supply).toBe(m.ui);
  expect(out.verdict).toBe("verified");
  expect(String(out.answer)).toContain(`Solana mint ${m.mint} total supply: ${m.ui}`);
  expect(String(out.answer)).toContain(`slot ${SLOT}`);
  expect(String(out.answer)).toContain("cross-checked against the mint account's own supply field");
  expect(String(out.answer)).toContain("one public RPC");
  expect(String(out.total_supply_scope)).toContain("not circulating supply");
  expect(calls).toContain("getTokenSupply:" + m.mint);
  expect(calls).toContain("getAccountInfo:" + m.mint);
  // The vote slot says what happened: one source answered, and the cross-check is named there rather than implied.
  expect((out.receipt as any).quorum_votes).toBe("1/1 source answered; mint account cross-check agreed");
  expect(String(out.source)).toContain("one source, not a multi-source quorum");
  // The evidence is read back from the store, not from a mocked call argument.
  const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
  expect(stored.found).toBe(true);
  expect(sha256Hex(stored.evidence!)).toBe((out.receipt as any).raw_response_sha256);
  const evidence = JSON.parse(String(stored.evidence));
  expect(evidence.supply_cross_check).toBe("agreed");
  expect(evidence.source_count).toBe(1);
  expect(evidence.slot).toBe(SLOT);
  expect(evidence.supply_base_units).toBe(m.amount);
  expect(evidence.decimals).toBe(m.decimals);
  expect(String(evidence.total_supply_scope)).toContain("Solana SPL mint total supply");
  expect(evidence.method).toContain("getTokenSupply");
});

it("a source whose decimals contradict each other is refused, never served with the disputed decimals applied", async () => {
  const m = MINTS[0];
  stubSolana({ ["getAccountInfo:" + m.mint]: () => accountOverride(m.amount, 9) });
  const app = buildServer();
  try {
    const res = await app.inject({ url: `/v1/token-supply?token=${m.mint}%20solana` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.measured).toBe(false);
    expect(body.reason_code).toBe("QUORUM_DISAGREEMENT");
    expect(body.total_supply).toBeNull();
    expect(body.supply_base_units).toBeNull();
    expect(body.receipt_stored).toBe(false);
    expect(String(body.answer)).toContain("contradicted itself");
    expect(String(body.answer)).toContain("9 decimals where getTokenSupply reports 6");
  } finally { await app.close(); }
});

it("a source whose base units contradict each other is refused the same way", async () => {
  const m = MINTS[1];
  stubSolana({ ["getAccountInfo:" + m.mint]: () => accountOverride("1", 6) });
  const app = buildServer();
  try {
    const res = await app.inject({ url: `/v1/token-supply?token=${m.mint}%20solana` });
    expect(res.statusCode).toBe(200);
    expect(res.json().reason_code).toBe("QUORUM_DISAGREEMENT");
    expect(res.json().total_supply).toBeNull();
  } finally { await app.close(); }
});

it("an unreachable source is a structured refusal at 200, never a 5xx", async () => {
  vi.stubGlobal("fetch", async () => { throw new Error("connect refused"); });
  const app = buildServer();
  try {
    const res = await app.inject({ url: `/v1/token-supply?token=${MINTS[1].mint}%20solana` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.measured).toBe(false);
    expect(body.reason_code).toBe("QUORUM_UNREACHABLE");
    expect(body.total_supply).toBeNull();
    expect(body.receipt_stored).toBe(false);
  } finally { await app.close(); }
});

it("an unparseable body is the same structured refusal at 200, with no number invented", async () => {
  stubSolana({ ["getTokenSupply:" + MINTS[2].mint]: () => "not json" });
  const app = buildServer();
  try {
    const res = await app.inject({ url: `/v1/token-supply?token=${MINTS[2].mint}%20solana` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.measured).toBe(false);
    expect(body.reason_code).toBe("QUORUM_UNREACHABLE");
    expect(body.total_supply).toBeNull();
  } finally { await app.close(); }
});

it("REGRESSION: the ethereum USDC payload still returns the same 3/3 quorum answer it returned before this change", async () => {
  const capture = JSON.parse(readFileSync(join(__dirname, "fixtures/token-chain-supply/usdc-finalized.json"), "utf8"));
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
    const request = JSON.parse(String(init?.body)) as { params: { data: string }[] };
    const leg = capture.legs.find((l: any) => l.url === String(url)) ?? capture.legs[0];
    const response = leg.responses.find((r: any) => r.request.params[0].data === request.params[0].data);
    return new Response(response.raw);
  });
  const out: any = await handleTokenSupply({ token: "USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 on Ethereum" });
  expect(out.reason_code).toBeUndefined();
  expect(out.chain).toBe("ethereum");
  // Base units, not a float: doubling the EVM total in the handler must fail this test.
  expect(out.supply_base_units).toBe("44349556035217356");
  expect(out.total_supply).toBeCloseTo(44349556035.217354, 3);
  expect(out.decimals).toBe(6);
  expect(String(out.answer)).toContain("3/3 sources agreed");
  expect(String(out.source)).toContain("EVM RPC quorum");
});
