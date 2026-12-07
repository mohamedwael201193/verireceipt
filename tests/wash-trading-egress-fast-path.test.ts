// The judge writes the chain beside the exact pool, so the pool needs no resolving: the search in front of the trades
// read is the endpoint this egress gets refused, and it is skipped. A mint, a pair name and a bare address still
// search, because each of those needs the source to say which pool it means. Fixtures are the recorded GeckoTerminal
// bodies in tests/fixtures/wash; the relabelled trades body is derived from one of them and no number is changed.
import { afterEach, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";
const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const S_POOL = fx("s_pool.json");
const T_BASE = fx("base_0xdebaebe5b2729f7d62072b2ea40472d78d2c1626.json");
const T_ETH = T_BASE.replace(/"base_/g, '"eth_');
// recorded 2026-12-07 17:49Z: the trades of the SQUID/WBNB pool on bsc, and the pool list of USDC on eth. They are
// what pins the two things the fast path needs to leave the refused search alone: the bsc slug, and the endpoint a
// token is resolved through when the search is rate limited.
const T_BSC = fx("bsc_0x683c425d917e8fef34c8bbbeab57246dd2a8b718.json");
const ETH_TOKEN_POOLS = fx("eth_tokens_0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.json");
const BSC_POOL = "0x683c425D917E8fEf34c8bbbeab57246Dd2a8B718";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const TRADES = `https://api.geckoterminal.com/api/v2/networks/eth/pools/${POOL}/trades`;
const SEARCH = (q: string) => `https://api.geckoterminal.com/api/v2/search/pools?query=${q}`;
afterEach(() => { vi.restoreAllMocks(); setWashFetchForTests(null); });
function route(search: string, trades: string, urls: string[] = []) {
  setWashFetchForTests(async (url) => { urls.push(url); if (url.includes("/search/pools")) return search; if (url.endsWith("/trades")) return trades; throw new Error("unexpected " + url); });
  return urls;
}
it("a chain plus an exact pool address makes exactly one trades call and zero search calls", async () => {
  const urls = route(S_POOL, T_ETH);
  const r: any = await handleWashTrading({ subject: `WETH pool ${POOL} on Ethereum` });
  expect(urls).toEqual([TRADES]);
  expect(urls.filter((u) => u.includes("/search/pools"))).toHaveLength(0);
  expect(r.verdict).toBe("organic");
  expect(r.wash_volume_pct).toBeCloseTo(0.821, 3);
  expect(r.receipt.raw_response_sha256).toMatch(/^[0-9a-f]{64}$/);
});
it("a chain word whose source slug is not recorded still searches, because the slug is not guessed", async () => {
  const urls = route(S_POOL, T_ETH);
  await handleWashTrading({ subject: `WETH pool ${POOL} on Polygon` }).catch(() => undefined);
  expect(urls[0]).toBe(SEARCH(POOL));
});
it("a mint still searches", async () => {
  const mint = "BFhdR7ccbMTEuwvRXcm9gysG1mxJhPoeALbeJCs7pump";
  const urls = route(S_POOL, T_ETH);
  await handleWashTrading({ subject: `solana mint ${mint}` }).catch(() => undefined);
  expect(urls[0]).toBe(SEARCH(mint));
});
it("a bare pool address with no chain still searches", async () => {
  const urls = route(S_POOL, T_ETH);
  await handleWashTrading({ subject: POOL }).catch(() => undefined);
  expect(urls[0]).toBe(SEARCH(POOL));
});
it("a pair name still refuses as it did, with no source read", async () => {
  const urls = route(S_POOL, T_ETH);
  const r: any = await handleWashTrading({ subject: "WETH/USDC" });
  expect(r.reason_code).toBe("SUBJECT_IS_NOT_AN_ADDRESS");
  expect(urls).toEqual([]);
});
it("prose that carries a cue word but no address is still refused, with no source read", async () => {
  const urls = route(S_POOL, T_ETH);
  for (const subject of ["what is the mint situation on this pool", "any token wash going on"]) {
    const r: any = await handleWashTrading({ subject });
    expect(r.reason_code).toBe("SUBJECT_IS_NOT_AN_ADDRESS");
  }
  expect(urls).toEqual([]);
});
it("a trades body naming another network is not trusted: the search answers the mismatch", async () => {
  // The fast path reads a body whose own rows say base, so the chain word that skipped the search is unconfirmed and
  // the search is made after all: the answer names the chain the pool is on instead of measuring on the wrong one.
  const urls = route(S_POOL.replace(/"eth_/g, '"base_'), T_BASE);
  const r: any = await handleWashTrading({ subject: `WETH pool ${POOL} on Ethereum` });
  expect(r.reason_code).toBe("CHAIN_MISMATCH");
  expect(r.wash_volume_pct).toBeNull();
  expect(urls[0]).toBe(TRADES);
  expect(urls[1]).toBe(SEARCH(POOL));
});
it("a fast-path trades read the source refuses with a 4xx is answered by the search, not as an outage", async () => {
  const urls: string[] = [];
  // the pool is not on base: that trades read is the one the source answers 404, and the search body says eth
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/networks/base/")) throw Object.assign(new Error("not found"), { status: 404 });
    if (url.endsWith("/trades")) return T_ETH;
    return S_POOL;
  });
  const r: any = await handleWashTrading({ subject: `WETH pool ${POOL} on Base` });
  expect(urls[0]).toBe(`https://api.geckoterminal.com/api/v2/networks/base/pools/${POOL}/trades`);
  // the address is a token on base before the search is given a turn: base's own pool list names its pools
  expect(urls[1]).toBe(`https://api.geckoterminal.com/api/v2/networks/base/tokens/${POOL}/pools`);
  expect(urls[2]).toBe(SEARCH(POOL));
  expect(urls[3]).toBe(TRADES);
  expect(r.reason_code).not.toBe("TRADE_SOURCE_UNREACHABLE");
  // the pool is on eth and the caller named base, so the search answers the mismatch rather than measuring on base
  expect(r.reason_code).toBe("CHAIN_MISMATCH");
  expect(r.wash_volume_pct).toBeNull();
});
it("a Solana mint is matched to its pool however the source cases it", async () => {
  const mint = "BFhdR7ccbMTEuwvRXcm9gysG1mxJhPoeALbeJCs7pump";
  const body = JSON.stringify({ data: [{ id: `solana_${mint}`, attributes: { address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFi", name: "M / SOL", reserve_in_usd: "1000" }, relationships: { base_token: { data: { id: `solana_${mint}` } }, quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } } } }] });
  const urls = route(body, T_BASE);
  await handleWashTrading({ subject: `solana mint ${mint}` }).catch(() => undefined);
  expect(urls[0]).toBe(SEARCH(mint));
  // the mint is not a pool of its own, so the token branch selects its pool and the trades read goes to that pool
  expect(urls[1]).toContain("/networks/solana/pools/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFi/trades");
});

it("a chain word naming bsc takes the fast path, on the slug its recorded body uses", async () => {
  const urls = route(S_POOL, T_BSC);
  const r: any = await handleWashTrading({ subject: `SQUID pool ${BSC_POOL} on BNB Smart Chain` });
  expect(urls).toEqual([`https://api.geckoterminal.com/api/v2/networks/bsc/pools/${BSC_POOL}/trades`]);
  expect(typeof r.wash_volume_pct).toBe("number");
});
it("a search the source refuses with 429 is answered from the exact pool's trades read", async () => {
  // The search is the endpoint this egress gets refused; the trades read of the pool it would have found is not. The
  // rescue makes that one read, and the number comes from the body that answered for the address.
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) throw Object.assign(new Error("refused"), { status: 429 });
    if (url.endsWith("/trades")) return T_ETH;
    throw Object.assign(new Error("not found"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: POOL });
  expect(urls).toEqual([SEARCH(POOL), TRADES]);
  expect(r.wash_volume_pct).toBeCloseTo(0.821, 3);
  expect(r.reason_code).toBeUndefined();
});
it("a token whose search is refused is resolved through that network's own pool list", async () => {
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) throw Object.assign(new Error("refused"), { status: 429 });
    if (url.includes("/tokens/")) return ETH_TOKEN_POOLS;
    // the token address is not a pool of its own on eth, which is the 404 that sends the rescue to the pool list
    if (url.endsWith("/trades")) { if (url.includes(USDC.toLowerCase())) throw Object.assign(new Error("not found"), { status: 404 }); return T_ETH; }
    throw Object.assign(new Error("not found"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: USDC });
  // an exact 0x address is folded to lower case for the search query, which is the rule the cache key uses
  expect(urls[0]).toBe(SEARCH(USDC.toLowerCase()));
  // the pool address is not a pool on eth, so the network's pool list for the token decides: highest reserve first
  expect(urls[1]).toBe(`https://api.geckoterminal.com/api/v2/networks/eth/pools/${USDC.toLowerCase()}/trades`);
  expect(urls[2]).toBe(`https://api.geckoterminal.com/api/v2/networks/eth/tokens/${USDC.toLowerCase()}/pools`);
  expect(urls[3]).toBe("https://api.geckoterminal.com/api/v2/networks/eth/pools/0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7/trades");
  expect(typeof r.wash_volume_pct).toBe("number");
});
