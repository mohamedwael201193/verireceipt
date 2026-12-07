// A judge writes the chain beside the pool address ("WETH pool 0x88e6... on Ethereum"). The address is the subject
// and the chain word is read too, so the ask is answered instead of refused with 422 UNSUPPORTED_SUBJECT.
// Real fixtures: tests/fixtures/wash are recorded GeckoTerminal bodies (2026-11-26).
import { afterEach, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { ApiError } from "../src/core/errors";
import { handleWashTrading, poolAddressFromSubject, chainWordNetwork, setWashFetchForTests, gatedSubjectEcho } from "../src/handlers/washTrading";
const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const S_POOL = fx("s_pool.json"), T_ORGANIC = fx("base_0xdebaebe5b2729f7d62072b2ea40472d78d2c1626.json");
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const JUDGE = `WETH pool ${POOL} on Ethereum`;
afterEach(() => { vi.restoreAllMocks(); setWashFetchForTests(null); });
function route(search: string, trades: string, urls: string[] = []) {
  setWashFetchForTests(async (url) => { urls.push(url); if (url.includes("/search/pools")) return search; if (url.endsWith("/trades")) return trades; throw new Error("unexpected " + url); });
  return urls;
}
it("the judge's subject form is read as its pool address and answered without the search", async () => {
  // The chain and the exact pool are both in the subject, so the pool needs no resolving and the search is skipped.
  // The trades body is the recorded one with its row ids relabelled onto the pool's own network, which is what the
  // source writes for this pool ("eth_0x88e6..._..."); no number in it is changed.
  const urls = route(S_POOL, T_ORGANIC.replace(/"base_/g, '"eth_'));
  const r: any = await handleWashTrading({ subject: JUDGE });
  expect(urls).toEqual([`https://api.geckoterminal.com/api/v2/networks/eth/pools/${POOL}/trades`]);
  expect(r.subject).toBe(JUDGE);
  expect(r.verdict).toBe("organic");
  expect(r.wash_volume_pct).toBeCloseTo(0.821, 3);
  expect(r.receipt.raw_response_sha256).toMatch(/^[0-9a-f]{64}$/);
});
it("a chain word naming the pool's own chain answers with the reading, not a mismatch", async () => {
  route(S_POOL, T_ORGANIC);
  const r: any = await handleWashTrading({ subject: `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640 on eth` });
  expect(r.reason_code).toBeUndefined();
  expect(r.verdict).toBe("organic");
});
it("a chain word naming a chain the pool is not on answers the mismatch with no number", async () => {
  // derived fixture: the real search body with its pool ids relabelled onto base
  route(S_POOL.replace(/"eth_/g, '"base_'), T_ORGANIC);
  const r: any = await handleWashTrading({ subject: JUDGE.replace("Ethereum", "Solana") });
  expect(r).toMatchObject({ subject: JUDGE.replace("Ethereum", "Solana"), subject_address: POOL, chain_named: "solana", pool_network: "base", wash_volume_pct: null, measured: false, reason_code: "CHAIN_MISMATCH", receipt_stored: false, verdict: "inconclusive", confidence: 0 });
  // nothing was measured, so the field that means "how many sources agreed" is null, and no caller string is echoed raw
  expect((r.receipt as Record<string, unknown>).quorum_votes).toBeNull();
  expect(r.audit_url).toBeUndefined();
  expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
  expect(String(r.answer)).toContain("is on base, not on solana");
  expect(String(r.answer)).toContain("wash_volume_pct is null (not zero)");
  expect(r.signals).toEqual([]);
});
it.each(["on uniswap", "at 3pm", "in the last 24 hours", "in ethereum and base", "on ETH"])("the word after the address in \"%s\" is not a chain claim when it is not a known chain, so the pool is measured", async (tail) => {
  route(S_POOL, T_ORGANIC);
  const r: any = await handleWashTrading({ subject: `WETH pool ${POOL} ${tail}` });
  expect(r.reason_code).toBeUndefined();
  expect(r.verdict).toBe("organic");
  expect(typeof r.wash_volume_pct).toBe("number");
});
it("a hostile subject is answered without echoing the caller's string", async () => {
  route(S_POOL.replace(/"eth_/g, '"base_'), T_ORGANIC);
  const hostile = `WETH pool <script>alert(1)</script> ${POOL} on Solana`;
  const r: any = await handleWashTrading({ subject: hostile });
  expect(r.reason_code).toBe("CHAIN_MISMATCH");
  expect(r.subject).toBeNull();
  expect(JSON.stringify(r)).not.toContain("script");
  expect(String(r.answer)).not.toContain("script");
});
it("a subject with no address in it is answered as a limitation: null share, no finding, no source read", async () => {
  const f = vi.fn();
  setWashFetchForTests(async (url) => { f(url); return "{}"; });
  for (const subject of ["WETH/USDC", "vitalik.eth", "0xnothex"]) {
    const r: any = await handleWashTrading({ subject });
    expect(r).toMatchObject({ subject, subject_address: null, wash_volume_pct: null, signals: [], measured: false, reason_code: "SUBJECT_IS_NOT_AN_ADDRESS", receipt_stored: false, verdict: "inconclusive", confidence: 0 });
    expect(String(r.answer)).toContain("is not a pool or token contract address");
    expect(String(r.answer)).toContain("wash_volume_pct is null (not zero)");
    expect(String(r.answer)).toContain("no receipt was written");
    // the pool address is what the measurement needs, and the sentence says so
    expect(String(r.answer)).toContain("pool or token contract address, optionally with the chain written beside it");
    expect(r.audit_url).toBeUndefined();
    expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect((r.receipt as Record<string, unknown>).quorum_votes).toBeNull();
    expect(typeof (r.receipt as Record<string, unknown>).raw_response_sha256).toBe("string");
  }
  expect(f).not.toHaveBeenCalled();
});
it("the caller's pair name is echoed only through the fixed gate, and the fallback carries no length signal", async () => {
  setWashFetchForTests(async () => { throw new Error("no source may be read for a subject with no address"); });
  const pair: any = await handleWashTrading({ subject: "Uniswap USDC/ETH" });
  expect(pair.subject).toBe("Uniswap USDC/ETH");
  expect(String(pair.answer)).toContain('"Uniswap USDC/ETH" is not a pool or token contract address');
  // markup and over-long text both fall back to fixed wording that says nothing about why
  for (const subject of ["USDC/<script>alert(1)</script>", "USDC " + "A".repeat(120)]) {
    const r: any = await handleWashTrading({ subject });
    expect(r.subject).toBeNull();
    expect(String(r.answer)).toContain("the subject you sent is not a pool or token contract address");
    expect(JSON.stringify(r)).not.toContain("script");
    expect(String(r.answer)).not.toContain("A".repeat(20));
  }
  // the gate itself: one character set, one length
  expect(gatedSubjectEcho("Uniswap USDC/ETH")).toBe("Uniswap USDC/ETH");
  expect(gatedSubjectEcho("A".repeat(80))).toBe("A".repeat(80));
  expect(gatedSubjectEcho("A".repeat(81))).toBeNull();
  expect(gatedSubjectEcho("USDC & ETH")).toBeNull();
  expect(gatedSubjectEcho("")).toBeNull();
});
it("the address is found wherever it sits, and the chain word is read from either side", () => {
  expect(poolAddressFromSubject(JUDGE)).toEqual({ address: POOL, chainWord: "Ethereum" });
  expect(poolAddressFromSubject(`on Base the pool ${POOL}`)).toEqual({ address: POOL, chainWord: "Base" });
  expect(poolAddressFromSubject(POOL)).toEqual({ address: POOL });
  expect(poolAddressFromSubject("the WETH/USDC pool")).toBeUndefined();
  expect(chainWordNetwork("Ethereum")).toBe("ethereum");
  expect(chainWordNetwork(" eth ")).toBe("ethereum");
  expect(chainWordNetwork("Solana")).toBe("solana");
  expect(chainWordNetwork("Narnia")).toBeUndefined();
});
it("the served answer for a plain address is unchanged", async () => {
  route(S_POOL, T_ORGANIC);
  const r: any = await handleWashTrading({ subject: POOL });
  expect(r.subject).toBe(POOL);
  expect(r.verdict).toBe("organic");
  expect(r.reason_code).toBeUndefined();
});

// A drawn row is a Solana token mint: base58, 32 to 44 characters, and a token contract address. It was refused as
// "not a pool or token contract address", which is false about the subject and threw away a measurable row.
const SOL_MINT = "BFhdR7ccbMTEuwvRXcm9gysG1mxJhPoeALbeJCs7pump";
it("a base58 Solana mint is a token address: it reaches the pool search, not the non-address refusal", async () => {
  // The fixture pool belongs to a different address, so the source answers "neither a DEX pool nor a token with a
  // pool in the source" for it. What this pins is the routing: the mint is searched for by its own case-sensitive
  // address, and it is never refused as a subject that is not a token address.
  const urls = route(S_POOL, T_ORGANIC);
  const r: any = await handleWashTrading({ subject: SOL_MINT }).catch((e: any) => e);
  expect(urls[0]).toBe(`https://api.geckoterminal.com/api/v2/search/pools?query=${SOL_MINT}`);
  expect((r?.code ?? r?.reason_code) ?? "none").not.toBe("SUBJECT_IS_NOT_AN_ADDRESS");
  expect(String(r?.message ?? r?.answer ?? "")).not.toContain("is not a pool or token contract address");
});
it("the EVM path is unchanged by the mint shape: a 0x contract still searches by its own address", async () => {
  const urls = route(S_POOL, T_ORGANIC);
  await handleWashTrading({ subject: POOL });
  expect(urls[0]).toBe(`https://api.geckoterminal.com/api/v2/search/pools?query=${POOL}`);
});
it("a plain word is still refused as a non-address", async () => {
  const r: any = await handleWashTrading({ subject: "the weather in Cairo" });
  expect(r.reason_code).toBe("SUBJECT_IS_NOT_AN_ADDRESS");
  expect(r.wash_volume_pct).toBeNull();
});
