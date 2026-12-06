// WALLET_BALANCE_CHECK_GENERAL on Solana. Upstream bodies in tests/fixtures/solana-balance are REAL responses, one request
// per source per case, captured 2026-11-29 with 3 s between requests:
//   native: getBalance of 5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9 on both sources (same value).
//   info-usdc: getAccountInfo jsonParsed of that owner's derived USDC associated token account on both sources (same amount).
//   info-missing: getAccountInfo of a derived USDC account for a freshly generated owner key; both return value null.
//   token-balance-403: the real publicnode reply to getTokenAccountBalance ("Indexed requests require a personal token").
//   token-balance-usdc/usdt: real getTokenAccountBalance replies on api.mainnet.solana.com, kept as proof that the derived USDC and USDT accounts exist.
// The transport is a stub (no live call in tests). SYNTHETIC, and labelled as such below: a changed amount to force a
// mismatch (the real body with one field edited), a bare HTTP 429, a 500, and a response naming a different mint.
import { it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
const scratch = mkdtempSync("/tmp/solana-balance-");
process.env.SQLITE_PATH = scratch + "/r.sqlite";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleBalance } from "../src/handlers/walletBalance";
import { balanceAddressClass } from "../src/core/refusalClass";
import {
  associatedTokenAddress, base58Decode, base58Encode, isOnEd25519Curve, parseSolanaAddress, resetSolanaPacingForTests,
  SOLANA_SOURCES, SOLANA_TOKENS, SOLANA_MAX_PACE_WAIT_MS, readSolanaBalance,
} from "../src/handlers/solanaRpc";

const OWNER = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const ATA_USDC = "FzbcyEZ9m8xjtergWgWDq7mfPoHEbboBF791B6cTpzbq";
const ATA_USDT = "CyBjGpte4Npi5zNkdtWumPxVW4kpMR8BuFSbA587xZES";
const OTHER = base58Encode(new Uint8Array(32).fill(9));
const [MAINNET, PUBLICNODE] = SOLANA_SOURCES;
type Fx = { status: number; body: string };
const fx = (n: string): Fx => JSON.parse(readFileSync(`tests/fixtures/solana-balance/${n}.json`, "utf8"));
const native = { m: fx("mainnet-solana-native"), p: fx("publicnode-native") };
const usdc = { m: fx("mainnet-solana-info-usdc"), p: fx("publicnode-info-usdc") };
const missing = { m: fx("mainnet-solana-info-missing"), p: fx("publicnode-info-missing") };

type Reply = Fx | "throw";
/** Serves one reply per request per source, in order; the last one repeats. Records every request. */
function transport(script: { m: Reply[]; p: Reply[] }) {
  const seen: { url: string; method: string; params: unknown[] }[] = [];
  const idx = { m: 0, p: 0 };
  const f = vi.fn(async (u: unknown, init?: RequestInit) => {
    const url = String(u);
    const side = url === MAINNET ? "m" : "p";
    const b = JSON.parse(String(init?.body));
    seen.push({ url, method: b.method, params: b.params });
    const list = script[side];
    const r = list[Math.min(idx[side]++, list.length - 1)];
    if (r === "throw") throw new Error("down");
    return new Response(r.body, { status: r.status });
  }) as unknown as typeof fetch;
  return { f, seen };
}
function clock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return { nowFn: () => t, sleepFn: async (ms: number) => { sleeps.push(ms); }, sleeps, advance: (ms: number) => { t += ms; } };
}
const edit = (r: Fx, from: string, to: string): Fx => { expect(r.body).toContain(from); return { status: r.status, body: r.body.replace(from, to) }; };
const NATIVE_VALUE = "66084530729", USDC_AMOUNT = "1972502781730";

let warn: ReturnType<typeof vi.spyOn>;
const labels = () => warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes("solana_balance_outcome")).map((l: string) => JSON.parse(l));
beforeEach(() => { resetSolanaPacingForTests(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

const run = (q: Record<string, string>, t: ReturnType<typeof transport>, c = clock()) => handleBalance(q, { fetchImpl: t.f, sleepFn: c.sleepFn, nowFn: c.nowFn });
const fails = async (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e: any) => e);

it("derivation: base58, curve test and both associated token accounts match the real on-chain accounts", () => {
  const owner = parseSolanaAddress(OWNER)!;
  expect(base58Encode(base58Decode(OWNER)!)).toBe(OWNER);
  expect(isOnEd25519Curve(owner)).toBe(true);
  expect(associatedTokenAddress(owner, base58Decode(SOLANA_TOKENS.USDC!.mint)!)).toBe(ATA_USDC);
  expect(associatedTokenAddress(owner, base58Decode(SOLANA_TOKENS.USDT!.mint)!)).toBe(ATA_USDT);
  expect(isOnEd25519Curve(base58Decode(ATA_USDC)!)).toBe(false);
  // The real replies prove both accounts exist and carry 6-decimal amounts.
  expect(JSON.parse(fx("mainnet-solana-token-balance-usdc").body).result.value.decimals).toBe(6);
  expect(JSON.parse(fx("mainnet-solana-token-balance-usdt").body).result.value.decimals).toBe(6);
  expect(JSON.parse(usdc.m.body).result.value.data.parsed.info.mint).toBe(SOLANA_TOKENS.USDC!.mint);
});

it("native SOL: both sources agree, 2 requests, same envelope and a receipt", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const out = await run({ address: OWNER, chain: "Solana" }, t);
  expect(out).toMatchObject({ verdict: "verified", chain: "solana", address: OWNER, token_symbol: "SOL", balance: 66.08453, balance_base_units: NATIVE_VALUE, funded: true, funding_status: "funded", confidence: 1 });
  expect((out.receipt as any).quorum_votes).toBe("2/2 sources agreed");
  expect(t.seen).toHaveLength(2);
  expect(t.seen.map((s) => s.method)).toEqual(["getBalance", "getBalance"]);
  expect(t.seen[0].params).toEqual([OWNER, { commitment: "finalized" }]);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "native", agree: true, repoll: false, cache_hit: false }]);
});

it("USDC: reads the derived associated token account on both sources, never getTokenAccountsByOwner", async () => {
  const t = transport({ m: [usdc.m], p: [usdc.p] });
  const out = await run({ address: OWNER, chain: "sol", token: "usdc" }, t);
  expect(out).toMatchObject({ token_symbol: "USDC", token_mint: SOLANA_TOKENS.USDC!.mint, balance: 1972502.78173, balance_base_units: USDC_AMOUNT });
  expect(t.seen).toHaveLength(2);
  for (const s of t.seen) {
    expect(s.method).toBe("getAccountInfo");
    expect(s.params).toEqual([ATA_USDC, { commitment: "finalized", encoding: "jsonParsed" }]);
  }
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "spl", agree: true, repoll: false, cache_hit: false }]);
});

it("USDT resolves to its own derived account and mint", async () => {
  const t = transport({ m: [usdc.m], p: [usdc.p] });
  // The real USDC replies name the USDC mint and account, so a USDT request must reject them (mint check), not serve them.
  const out = await run({ address: OWNER, chain: "solana", token: "USDT" }, t);
  expect(out).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", measured: false, balance: null });
  expect((t.seen[0].params as unknown[])[0]).toBe(ATA_USDT);
  expect(t.seen).toHaveLength(2);
});

it("mismatch, then equal after one re-poll of both after 800 ms: serves (4 requests)", async () => {
  const t = transport({ m: [native.m, native.m], p: [edit(native.p, NATIVE_VALUE, "66084530730") /* SYNTHETIC: real body, one digit changed */, native.p] });
  const c = clock();
  const out = await run({ address: OWNER, chain: "solana" }, t, c);
  expect(out).toMatchObject({ balance_base_units: NATIVE_VALUE, verdict: "verified" });
  expect(t.seen).toHaveLength(4);
  expect(c.sleeps).toContain(800);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "native", agree: true, repoll: true, cache_hit: false }]);
});

it("mismatch on both polls: answers a limitation with balance null, never one source's value", async () => {
  const t = transport({ m: [native.m], p: [edit(native.p, NATIVE_VALUE, "66084530730") /* SYNTHETIC */] });
  const out = await run({ address: OWNER, chain: "solana" }, t);
  expect(out).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", measured: false, balance: null });
  expect(out).not.toHaveProperty("status");
  expect(t.seen).toHaveLength(4);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "native", agree: false, repoll: true, cache_hit: false, failure_class: "mismatch" }]);
});

it("token account missing on BOTH sources is a real zero", async () => {
  const t = transport({ m: [missing.m], p: [missing.p] });
  const out = await run({ address: GYA, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ balance: 0, balance_base_units: "0", funded: false, funding_status: "zero_balance", token_symbol: "USDC" });
  expect(t.seen).toHaveLength(2);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "spl", agree: true, repoll: false, cache_hit: false }]);
});
const GYA = "GYAqJo1vsacgeENM9d2PoBf5GFT2k2QExJSoq6i5oLuq";

it("token account missing on ONE source: never zero; re-polls, then answers a limitation as no_account", async () => {
  const t = transport({ m: [missing.m], p: [usdc.p] });
  const out = await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", measured: false, balance: null });
  expect(out).not.toHaveProperty("status");
  expect(t.seen).toHaveLength(4);
  expect(labels()[0]).toMatchObject({ kind: "spl", agree: false, repoll: true, failure_class: "no_account" });
});

it("one source missing and the other failing is not a zero: answers a limitation, no re-poll", async () => {
  const t = transport({ m: [missing.m], p: [{ status: 500, body: "" } /* SYNTHETIC */] });
  const out = await run({ address: GYA, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", measured: false, balance: null });
  expect(out).not.toHaveProperty("status");
  expect(t.seen).toHaveLength(2);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "spl", agree: false, repoll: false, cache_hit: false, failure_class: "no_account" }]);
});

it("a 429 rests that source and serves the other at 1/1, disclosed and never verified", async () => {
  const t = transport({ m: [native.m], p: [{ status: 429, body: "" } /* SYNTHETIC: no real 429 was captured */] });
  const out = await run({ address: OWNER, chain: "solana" }, t);
  expect(out).toMatchObject({ verdict: "unverified", sources_agreed: 1, balance_base_units: NATIVE_VALUE, balance: 66.08453, confidence: 0.5 });
  expect(out).not.toHaveProperty("status");
  expect(String(out.answer)).toContain("Only one of the two Solana sources answered");
  expect(String(out.answer)).toContain("rate limited");
  expect(t.seen).toHaveLength(2);
  expect(labels()).toEqual([{ event: "solana_balance_outcome", kind: "native", agree: true, repoll: false, cache_hit: false, failure_class: "rate_limited" }]);
});

it("a throttled source is not called again inside its rest window, and rejoins after it", async () => {
  const c = clock();
  const t = transport({ m: [native.m, native.m], p: [{ status: 429, body: "" } /* SYNTHETIC */, native.p] });
  const first = await run({ address: OWNER, chain: "solana" }, t, c);
  expect(first).toMatchObject({ sources_agreed: 1, verdict: "unverified" });
  // A second, different owner immediately after: the resting source must not be called at all.
  await run({ address: OTHER, chain: "solana" }, t, c);
  expect(t.seen.filter((r) => r.url === PUBLICNODE)).toHaveLength(1);
  // Once the window passes it is called again and can corroborate.
  c.advance(31_000);
  const third = await run({ address: base58Encode(new Uint8Array(32).fill(7)), chain: "solana" }, t, c);
  expect(third).toMatchObject({ sources_agreed: 2, verdict: "verified" });
  expect(t.seen.filter((r) => r.url === PUBLICNODE)).toHaveLength(2);
});

it("the real publicnode 403 rests that source and serves the other at 1/1, never a zero", async () => {
  const t = transport({ m: [usdc.m], p: [fx("publicnode-token-balance-403")] });
  const out = await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ verdict: "unverified", sources_agreed: 1, balance_base_units: USDC_AMOUNT, token_symbol: "USDC" });
  expect(out).not.toHaveProperty("status");
  expect(t.seen).toHaveLength(2);
  expect(labels()[0]).toMatchObject({ failure_class: "rate_limited", agree: true, repoll: false });
});

it("a network failure of one source serves the other at 1/1 and logs it as other", async () => {
  const t = transport({ m: [native.m], p: ["throw"] });
  const out = await run({ address: OWNER, chain: "solana" }, t);
  expect(out).toMatchObject({ verdict: "unverified", sources_agreed: 1, balance_base_units: NATIVE_VALUE });
  expect(labels()[0]).toMatchObject({ failure_class: "other", agree: true });
  expect(t.seen).toHaveLength(2);
});

it("a reply that names a different mint is rejected (SYNTHETIC edit of the real USDC reply)", async () => {
  const wrong = edit(usdc.p, `"mint":"${SOLANA_TOKENS.USDC!.mint}"`, `"mint":"${SOLANA_TOKENS.USDT!.mint}"`);
  const t = transport({ m: [usdc.m], p: [wrong] });
  const out = await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ verdict: "unverified", sources_agreed: 1, token_symbol: "USDC" });
  expect(labels()[0]).toMatchObject({ failure_class: "other", agree: true });
});

it("unsupported tokens are answered, not refused, before any request", async () => {
  for (const token of ["BONK", "WIF", EVM, "usdc.e"]) {
    const t = transport({ m: [native.m], p: [native.p] });
    const out = await run({ address: OWNER, chain: "solana", token }, t);
    expect(out).toMatchObject({ reason_code: "UNSUPPORTED_TOKEN", balance: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false });
    expect(String(out.answer)).toContain(token);
    expect(t.seen).toHaveLength(0);
  }
  expect(labels()).toEqual([]);
});
const EVM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

it("bad addresses are answered, not refused, before any request", async () => {
  const bad = ["", " ", "0x" + "ab".repeat(20), "vitalik.eth", "1".repeat(31), "1".repeat(45), OWNER.slice(0, 31), OWNER + "1", "0OIl" + OWNER.slice(4), "2".repeat(32)];
  for (const address of bad) {
    const t = transport({ m: [native.m], p: [native.p] });
    const out = await run({ address, chain: "solana" }, t);
    expect(out.balance).toBeNull();
    expect(["INVALID_ADDRESS", "MISSING_PARAM"]).toContain(out.reason_code);
    expect(out.receipt_stored).toBe(false);
    expect(t.seen).toHaveLength(0);
  }
});

it("chain names: solana, sol, solana-mainnet in any case, and the ' on <chain>' suffix; a conflicting suffix is answered", async () => {
  const c = clock();
  for (const chain of ["solana", "SOL", "Solana-Mainnet", "SOLANA"]) {
    const t = transport({ m: [native.m], p: [native.p] });
    expect(await run({ address: OWNER, chain }, t, c)).toMatchObject({ chain: "solana" });
    c.advance(1000);
  }
  const t = transport({ m: [native.m], p: [native.p] });
  expect(await run({ address: `${OWNER} on Solana` }, t, c)).toMatchObject({ chain: "solana", address: OWNER });
  const out = await run({ address: `${OWNER} on Solana`, chain: "ethereum" }, transport({ m: [native.m], p: [native.p] }));
  expect(out).toMatchObject({ reason_code: "CHAIN_MISMATCH", balance: null, measured: false });
  expect(String(out.answer)).toContain("will not pick one of two named chains");
});

it("an ' on <chain>' suffix that names the same chain as the chain parameter is read, never called a mismatch", async () => {
  // Both sides are normalised before they are compared: "sol", "Solana", "solana-mainnet" and "SOL" are one chain, so a
  // caller who writes the address suffix and the parameter differently gets a balance, not a CHAIN_MISMATCH.
  const c = clock();
  for (const [suffix, chain] of [["sol", "solana"], ["Solana", "SOL"], ["solana-mainnet", "Solana-Mainnet"], ["SOL", "sol"]] as const) {
    const t = transport({ m: [native.m], p: [native.p] });
    const out: any = await run({ address: `${OWNER} on ${suffix}`, chain }, t, c);
    expect(out.reason_code).toBeUndefined();
    expect(out).toMatchObject({ chain: "solana", address: OWNER, balance: 66.08453, verdict: "verified" });
    expect(String(out.answer)).toContain("holds 66.08453 SOL on solana (finalized, 2/2 sources agreed)");
    c.advance(1000);
  }
});

it("labels carry only closed vocabulary: no address, mint, URL, amount or slot", async () => {
  const t = transport({ m: [usdc.m], p: [usdc.p] });
  await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
  const t2 = transport({ m: [native.m], p: [edit(native.p, NATIVE_VALUE, "1") /* SYNTHETIC */] });
  await run({ address: OWNER, chain: "solana" }, t2);
  const raw = warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
  expect(raw).not.toMatch(new RegExp([OWNER, ATA_USDC, SOLANA_TOKENS.USDC!.mint, "https?:", "publicnode", USDC_AMOUNT, NATIVE_VALUE, "47525"].join("|")));
  for (const l of labels()) {
    expect(Object.keys(l).every((k) => ["event", "kind", "agree", "repoll", "cache_hit", "failure_class"].includes(k))).toBe(true);
    expect(["native", "spl"]).toContain(l.kind);
    if ("failure_class" in l) expect(["rate_limited", "http_error", "mismatch", "no_account", "other"]).toContain(l.failure_class);
  }
});

it("pacing: one request per source per second; a call that would wait longer than 3 s fails closed without requesting", async () => {
  const c = clock();
  const t = transport({ m: [native.m], p: [native.p] });
  await run({ address: OWNER, chain: "solana" }, t, c);
  expect(c.sleeps).toEqual([]);
  await run({ address: OTHER, chain: "solana" }, t, c); // another owner (the same owner is served from the 15 s cache), same instant: each source waits for its 1 s slot
  expect(c.sleeps).toEqual([1000, 1000]);

  resetSolanaPacingForTests();
  const t2 = transport({ m: [native.m], p: [native.p] });
  const c2 = clock();
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => run({ address: base58Encode(new Uint8Array(32).fill(i + 1)), chain: "solana" }, t2, c2).catch((e: any) => e)));
  const refused = results.filter((r: any) => r && r.reason_code === "SOLANA_QUORUM_UNAVAILABLE");
  expect(refused).toHaveLength(2);
  expect(refused.every((r: any) => r.balance === null && r.measured === false)).toBe(true);
  expect(t2.seen).toHaveLength(8); // 4 served calls x 2 sources; the refused calls made no request
  expect(Math.max(...c2.sleeps)).toBe(SOLANA_MAX_PACE_WAIT_MS);
});

it("EVM paths are unchanged: an EVM address on an EVM chain still goes to the EVM path and never to a Solana host", async () => {
  const f = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  const real = globalThis.fetch;
  globalThis.fetch = f;
  try {
    const out = await handleBalance({ address: "0x1234", chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "INVALID_ADDRESS", balance: null });
    const out2 = await handleBalance({ address: OWNER, chain: "ethereum" });
    expect(out2).toMatchObject({ reason_code: "INVALID_ADDRESS", balance: null });
    const out3 = await handleBalance({ address: EVM, chain: "dogecoin" });
    expect(out3).toMatchObject({ reason_code: "UNSUPPORTED_CHAIN", balance: null });
    expect(String(out3.answer)).toContain("dogecoin");
    expect(f).not.toHaveBeenCalled();
  } finally { globalThis.fetch = real; }
});

it("a missing token account on one source and an existing account holding 0 on the other is NOT agreement (SYNTHETIC: real reply with the amount set to 0)", async () => {
  const zero = edit(usdc.p, `"amount":"${USDC_AMOUNT}"`, '"amount":"0"');
  const t = transport({ m: [missing.m], p: [zero] });
  const out = await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
  expect(out).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", measured: false, balance: null });
  expect(labels()[0]).toMatchObject({ failure_class: "no_account", agree: false, repoll: true });
});

it("a reply for another owner or other decimals is rejected (SYNTHETIC edits of the real USDC reply)", async () => {
  for (const [from, to] of [[`"owner":"${OWNER}"`, `"owner":"${GYA}"`], ['"decimals":6', '"decimals":9']]) {
    warn.mockClear(); resetSolanaPacingForTests();
    const t = transport({ m: [usdc.m], p: [edit(usdc.p, from, to)] });
    const out = await run({ address: OWNER, chain: "solana", token: "USDC" }, t);
    expect(out).toMatchObject({ verdict: "unverified", sources_agreed: 1, balance_base_units: USDC_AMOUNT });
    expect(labels()[0]).toMatchObject({ failure_class: "other", agree: true });
  }
});

it("refusal address class: a base58 Solana address is solana_address, not other; chain solana is no longer refused as unsupported", async () => {
  expect(balanceAddressClass(OWNER)).toBe("solana_address");
  expect(balanceAddressClass(`${OWNER} on Solana`)).toBe("solana_address");
  expect(balanceAddressClass("hello world")).toBe("other");
  expect(balanceAddressClass(EVM)).toBe("evm_address");
  const out = await run({ address: "0xabc", chain: "solana" }, transport({ m: [native.m], p: [native.p] }));
  expect(out.reason_code).not.toBe("UNSUPPORTED_CHAIN");
});

// ---- 15 s success cache and single flight (real recorded bodies through the stub transport) ----
const NATIVE_Q = { address: OWNER, chain: "solana" };
it("cache: a repeat inside 15 s makes no upstream request, serves the same value and labels cache_hit true", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const c = clock();
  const first = await run(NATIVE_Q, t, c);
  c.advance(14_999);
  const second = await run(NATIVE_Q, t, c);
  expect(t.seen).toHaveLength(2);
  expect(second).toMatchObject({ verdict: "verified", balance_base_units: NATIVE_VALUE, funded: true });
  expect(second.balance).toBe(first.balance);
  expect((second.receipt as any).quorum_votes).toBe("2/2 sources agreed");
  expect(labels()).toEqual([
    { event: "solana_balance_outcome", kind: "native", agree: true, repoll: false, cache_hit: false },
    { event: "solana_balance_outcome", kind: "native", agree: true, repoll: false, cache_hit: true },
  ]);
});

it("cache: at 15 s the entry is stale and both sources are read again", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const c = clock();
  await run(NATIVE_Q, t, c);
  c.advance(15_000);
  await run(NATIVE_Q, t, c);
  expect(t.seen).toHaveLength(4);
  expect(labels().map((l: any) => l.cache_hit)).toEqual([false, false]);
});

it("cache: a failure is never cached, the next call reads again and can succeed", async () => {
  const bad = transport({ m: [native.m], p: [{ status: 500, body: "" } /* SYNTHETIC */] });
  const c = clock();
  expect(await run(NATIVE_Q, bad, c)).toMatchObject({ verdict: "unverified", sources_agreed: 1, balance_base_units: NATIVE_VALUE });
  const good = transport({ m: [native.m], p: [native.p] });
  const out = await run(NATIVE_Q, good, c);
  expect(out).toMatchObject({ verdict: "verified" });
  expect(good.seen).toHaveLength(2);
  const mismatch = transport({ m: [native.m], p: [edit(native.p, NATIVE_VALUE, "66084530730") /* SYNTHETIC */] });
  const other = clock();
  expect(await run({ address: OTHER, chain: "solana" }, mismatch, other)).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", balance: null });
  other.advance(5_000);
  const again = transport({ m: [native.m], p: [native.p] });
  await run({ address: OTHER, chain: "solana" }, again, other);
  expect(again.seen).toHaveLength(2);
});

it("cache: keyed by owner and token kind, so SOL, USDC and another owner never share an entry", async () => {
  const c = clock();
  const tn = transport({ m: [native.m], p: [native.p] });
  await run(NATIVE_Q, tn, c);
  const tu = transport({ m: [usdc.m], p: [usdc.p] });
  const u = await run({ address: OWNER, chain: "solana", token: "USDC" }, tu, c);
  expect(tu.seen).toHaveLength(2);
  expect(u).toMatchObject({ token_symbol: "USDC", balance_base_units: USDC_AMOUNT });
  const to = transport({ m: [native.m], p: [native.p] });
  await run({ address: OTHER, chain: "solana" }, to, c);
  expect(to.seen).toHaveLength(2);
});

it("single flight: identical concurrent calls share one 2-source read, the followers are labelled cache_hit", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const c = clock();
  const results = await Promise.all([run(NATIVE_Q, t, c), run(NATIVE_Q, t, c), run(NATIVE_Q, t, c)]);
  expect(t.seen).toHaveLength(2);
  expect(results.every((r: any) => r.verdict === "verified" && r.balance_base_units === NATIVE_VALUE)).toBe(true);
  expect(labels().map((l: any) => l.cache_hit).sort()).toEqual([false, true, true]);
});

it("single flight: a failed shared read fails every waiter once, is not cached, and the next call reads again", async () => {
  const bad = transport({ m: [native.m], p: [{ status: 500, body: "" } /* SYNTHETIC */] });
  const c = clock();
  const outs = await Promise.all([1, 2, 3].map(() => run(NATIVE_Q, bad, c)));
  expect(outs.every((o: any) => o.verdict === "unverified" && o.sources_agreed === 1 && o.balance_base_units === NATIVE_VALUE)).toBe(true);
  expect(bad.seen).toHaveLength(2);
  const good = transport({ m: [native.m], p: [native.p] });
  await run(NATIVE_Q, good, c);
  expect(good.seen).toHaveLength(2);
});

it("cache: a value that needed a re-poll is served from cache with repoll true and the agreement is not weakened", async () => {
  const t = transport({ m: [native.m, native.m], p: [edit(native.p, NATIVE_VALUE, "66084530730") /* SYNTHETIC */, native.p] });
  const c = clock();
  await run(NATIVE_Q, t, c);
  await run(NATIVE_Q, t, c);
  expect(t.seen).toHaveLength(4);
  expect(labels().map((l: any) => [l.repoll, l.cache_hit])).toEqual([[true, false], [true, true]]);
  const split = transport({ m: [native.m], p: [edit(native.p, NATIVE_VALUE, "66084530730") /* SYNTHETIC */] });
  expect(await run({ address: OTHER, chain: "solana" }, split, clock())).toMatchObject({ reason_code: "SOLANA_QUORUM_UNAVAILABLE", balance: null });
});

it("cache: labels stay closed and the cached read keeps finalized commitment", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const c = clock();
  await run(NATIVE_Q, t, c);
  await run(NATIVE_Q, t, c);
  expect(t.seen.every((s) => (s.params[1] as any).commitment === "finalized")).toBe(true);
  expect(warn.mock.calls.map((x: unknown[]) => String(x[0])).join("\n")).not.toMatch(new RegExp([OWNER, "https?:", NATIVE_VALUE].join("|")));
});

it("cache: the read object says whether it came from the cache", async () => {
  const t = transport({ m: [native.m], p: [native.p] });
  const c = clock();
  const deps = { fetchImpl: t.f, sleepFn: c.sleepFn, nowFn: c.nowFn };
  const a = await readSolanaBalance(OWNER, "SOL", deps);
  const b = await readSolanaBalance(OWNER, "SOL", deps);
  expect([a.cacheHit, b.cacheHit]).toEqual([false, true]);
  expect(b.amount).toBe(a.amount);
});
