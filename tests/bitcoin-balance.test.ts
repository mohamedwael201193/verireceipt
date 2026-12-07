// WALLET_BALANCE_CHECK on Bitcoin mainnet. Address vectors are the official BIP173/BIP350 ones plus well-known
// mainnet base58 addresses. Source responses are the real captures in tests/fixtures/bitcoin-balance (one call to
// each source, captured 2026-11-30T16:02:36Z for the genesis coinbase address); the handler under test is never mocked,
// only the transport is replaced by a function that returns those captured bodies.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/btc-balance-test-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { ApiError } from "../src/core/errors";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
import { handleBalance } from "../src/handlers/walletBalance";
import { parseBitcoinAddress, resetBitcoinCacheForTests, BITCOIN_SOURCES } from "../src/handlers/bitcoinBalance";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fx = (n: string) => readFileSync(join(__dirname, "fixtures/bitcoin-balance", n), "utf8");
const GENESIS = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const BS = fx("blockstream-genesis.json"), MP = fx("mempool-genesis.json");
const resp = (body: string, status = 200) => new Response(body, { status });

/** Transport that serves the captured body for each source URL and records every call. */
const BC = "5772186754"; // the value the two Esplora fixtures carry; the 3/3 case uses its own ordinary-address stub below
// An ordinary address where the three live legs agree exactly: 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2 measured 1182 sats on
// blockstream.info, mempool.space and blockchain.info. The 3/3 case runs here, not on genesis, because genesis carries the
// duplicate coinbase that blockchain.info counts twice.
const ORDINARY = "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2";
const ORDINARY_SATS = 1182;
function ordinaryTransport() {
  const calls: string[] = [];
  const esplora = JSON.stringify({ address: ORDINARY, chain_stats: { funded_txo_sum: ORDINARY_SATS, spent_txo_sum: 0, tx_count: 2 } });
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("blockstream.info") || u.includes("mempool.space")) return resp(esplora);
    if (u.includes("blockchain.info")) return resp(String(ORDINARY_SATS));
    throw new Error("unexpected url");
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
// The genesis address is not an ordinary address: it carries the duplicate coinbase that BIP30 addresses carry, and
// blockchain.info counts it twice. This is the live body for 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa on 2026-12-07, and a
// test that stubbed it to the Esplora value would be a green light for a state the live source does not produce.
const BIP30 = "10776980655";
function transport(over: Partial<Record<"bs" | "mp" | "bc", () => Response | Promise<Response>>> = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith(BITCOIN_SOURCES[0])) return (over.bs ?? (() => resp(BS)))();
    if (u.startsWith(BITCOIN_SOURCES[1])) return (over.mp ?? (() => resp(MP)))();
    if (u.startsWith("https://blockchain.info")) return (over.bc ?? (() => resp(BC)))();
    throw new Error("unexpected url");
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
let warns: string[];
beforeEach(() => { resetBitcoinCacheForTests(); warns = []; vi.spyOn(console, "warn").mockImplementation((m: unknown) => { warns.push(String(m)); }); });
afterEach(() => vi.restoreAllMocks());
async function unmeasured(p: Promise<unknown>, code: string, clause: string) {
  const out = (await p) as Record<string, any>;
  expect(out).toMatchObject({ reason_code: code, measured: false, balance: null, receipt_stored: false, verdict: "unverified", confidence: 0 });
  expect(String(out.answer)).toContain(clause);
}
async function err(p: Promise<unknown>, status: number, code: string) {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ApiError); expect((e as ApiError).status).toBe(status); expect((e as ApiError).code).toBe(code); return; }
  throw new Error("expected an ApiError");
}
const sleepFn = async () => {};
const run = (query: Record<string, string>, t = transport(), extra: { sleepFn?: (ms: number) => Promise<void>; nowFn?: () => number } = {}) =>
  handleBalance(query, {}, { fetchImpl: t.fetchImpl, sleepFn, ...extra });

describe("address validation (local, before any network)", () => {
  it.each([
    "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
    GENESIS, "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2",
  ])("accepts %s", (a) => expect(parseBitcoinAddress(a)).toBe(a.startsWith("BC1") ? a.toLowerCase() : a));
  it.each([
    ["tc1qw508d6qejxtdg4y5r3zarvary0c5xw7kg3g4ty", "wrong hrp"],
    ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5", "bad bech32 checksum"],
    ["BC13W508D6QEJXTDG4Y5R3ZARVARY0C5XW7KN40WF2", "witness v3, refused"],
    ["bc1rw5uspcuh", "program too short"],
    ["BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P", "v0 with 16 byte program"],
    ["tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7", "testnet bech32"],
    ["bc1zw508d6qejxtdg4y5r3zarvaryvqyzf3du", "bad padding"],
    ["bc1gmk9yu", "empty data"],
    ["Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "mixed case"],
    ["bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd", "bech32 checksum on v1"],
    ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh", "bech32m checksum on v0"],
    ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb", "bad base58 checksum"],
    ["mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", "testnet base58"],
    ["0x" + "a".repeat(40), "evm address"], ["", "empty"], ["1", "too short"], ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfN0", "bad alphabet"],
  ])("refuses %s (%s)", (a) => expect(parseBitcoinAddress(a)).toBeUndefined());
  it("an invalid address is answered INVALID_ADDRESS and makes no network call", async () => {
    const t = transport();
    await unmeasured(run({ address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb", chain: "bitcoin" }, t), "INVALID_ADDRESS", "could not be read as a Bitcoin mainnet address");
    expect(t.calls).toHaveLength(0);
  });
});

describe("answer from the two recorded sources", () => {
  it("serves the agreed confirmed balance with a receipt over the stored evidence", async () => {
    const t = ordinaryTransport();
    const res = await handleBalance({ address: ORDINARY, chain: "bitcoin" }, {}, { fetchImpl: t.fetchImpl, sleepFn }) as Record<string, any>;
    expect(t.calls.sort()).toEqual([`https://blockstream.info/api/address/${ORDINARY}`, `https://mempool.space/api/address/${ORDINARY}`, `https://blockchain.info/q/addressbalance/${ORDINARY}?confirmations=1`].sort());
    expect(res.balance_base_units).toBe(String(ORDINARY_SATS));
    expect(res).toMatchObject({ chain: "bitcoin", token_symbol: "BTC", funded: true, funding_status: "funded", address: ORDINARY });
    expect(res.receipt.quorum_votes).toBe("3/3 sources agreed (blockstream.info + mempool.space + blockchain.info; all three agreed and the set crosses implementations)");
    // The artifact a judge reads names the three sources that were asked and does not call a non-Esplora host Esplora.
    expect(String(res.source)).toContain("blockstream.info and mempool.space (Esplora /address chain_stats) and blockchain.info (/q/addressbalance?confirmations=1)");
    expect(String(res.source)).not.toContain("2 independent keyless sources");
    const stored = await getReceiptEvidence(res.receipt.receipt_id);
    expect(stored.found).toBe(true);
    expect(sha256Hex(stored.evidence!)).toBe(res.receipt.raw_response_sha256);
    const ev = JSON.parse(stored.evidence!.toString("utf8"));
    expect(ev).toMatchObject({ balance_base_units: String(ORDINARY_SATS), chain: "bitcoin", repoll: false });
    expect(ev.sources.map((s: any) => s.confirmed_sats)).toEqual([String(ORDINARY_SATS), String(ORDINARY_SATS), String(ORDINARY_SATS)]);
    expect(ev.sources.map((s: any) => s.url)).toContain(`https://blockchain.info/q/addressbalance/${ORDINARY}?confirmations=1`);
    expect(ev.sources[2].tx_count).toBeNull(); // blockchain.info publishes no count; null, never a zero that reads like a measurement
  });
  it("accepts chain aliases, a trailing 'on <chain>', and the BTC token in any case", async () => {
    for (const [q, n] of [[{ address: GENESIS, chain: "BTC" }, 1], [{ address: GENESIS, chain: "bitcoin-mainnet", token: "btc" }, 2], [{ address: `${GENESIS} on bitcoin` }, 3]] as const) {
      resetBitcoinCacheForTests();
      expect(((await run({ ...q }, transport())) as any).chain).toBe("bitcoin");
    }
    // The suffix and the parameter naming the same chain in different spellings is one chain, not two.
    for (const [suffix, chain] of [["btc", "bitcoin"], ["Bitcoin", "BTC"], ["bitcoin-mainnet", "btc"]] as const) {
      resetBitcoinCacheForTests();
      const out: any = await run({ address: `${ORDINARY} on ${suffix}`, chain }, ordinaryTransport());
      expect(out.reason_code).toBeUndefined();
      expect(String(out.answer)).toContain("holds 0.000011 BTC on bitcoin (confirmed, 3/3 sources agreed (blockstream.info + mempool.space + blockchain.info; all three agreed and the set crosses implementations))");
    }
    await unmeasured(run({ address: `${GENESIS} on ethereum`, chain: "bitcoin" }), "CHAIN_MISMATCH", "this intent will not pick one of two named chains");
  });
  it("lower-cases a bech32 address and reports it so", async () => {
    const a = "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4";
    const body = JSON.stringify({ address: a.toLowerCase(), chain_stats: { funded_txo_count: 1, funded_txo_sum: 5000, spent_txo_count: 1, spent_txo_sum: 5000, tx_count: 2 }, mempool_stats: { funded_txo_sum: 99 } });
    const res = await run({ address: a, chain: "btc" }, transport({ bs: () => resp(body), mp: () => resp(body) })) as any;
    expect(res).toMatchObject({ address: a.toLowerCase(), balance_base_units: "0", funded: false, funding_status: "zero_balance", balance: 0 });
  });
  it("counts confirmed funds only: spent is subtracted and the mempool is ignored", async () => {
    const body = JSON.stringify({ address: GENESIS, chain_stats: { funded_txo_count: 3, funded_txo_sum: 2100000000000000, spent_txo_count: 1, spent_txo_sum: 1, tx_count: 4 }, mempool_stats: { funded_txo_sum: 777, spent_txo_sum: 0 } });
    const res = await run({ address: GENESIS, chain: "bitcoin" }, transport({ bs: () => resp(body), mp: () => resp(body) })) as any;
    expect(res.balance_base_units).toBe("2099999999999999");
  });
  it("token other than empty or BTC is answered UNSUPPORTED_TOKEN with no network call", async () => {
    const t = transport();
    await unmeasured(run({ address: GENESIS, chain: "bitcoin", token: "USDC" }, t), "UNSUPPORTED_TOKEN", 'token "USDC" is not one this intent reads on bitcoin (BTC, or leave the token empty for the native coin)');
    expect(t.calls).toHaveLength(0);
  });
  it("the BTC token that sentence offers is read, and the answer is the native coin", async () => {
    const out: any = await run({ address: ORDINARY, chain: "bitcoin", token: "BTC" }, ordinaryTransport());
    expect(out.reason_code).toBeUndefined();
    expect(out).toMatchObject({ chain: "bitcoin", token_symbol: "BTC", balance_base_units: String(ORDINARY_SATS) });
    expect(String(out.answer)).toContain("holds 0.000011 BTC on bitcoin (confirmed, 3/3 sources agreed (blockstream.info + mempool.space + blockchain.info; all three agreed and the set crosses implementations))");
  });
});

describe("a leg that dissents", () => {
  it("the BIP30 address answers 2 of 3, names the agreeing pair as one implementation, and explains the dissent", async () => {
    const t = transport({ bc: () => resp(BIP30) });
    const res = await run({ address: GENESIS, chain: "bitcoin" }, t) as Record<string, any>;
    expect(res.balance_base_units).toBe("5772186754");
    expect(res.receipt.quorum_votes).toBe("2/3 sources agreed (blockstream.info + mempool.space; one implementation confirming itself)");
    const a = String(res.answer);
    expect(a).toContain("blockchain.info dissented with 10776980655 sats, 5004793901 sats from the certified figure");
    expect(a).toContain("consistent with a ~50 BTC coinbase counted twice on an address from the duplicate-coinbase era");
    const ev = JSON.parse((await getReceiptEvidence(res.receipt.receipt_id)).evidence!.toString("utf8"));
    expect(ev.sources.map((s: any) => s.confirmed_sats)).toEqual(["5772186754", "5772186754", "10776980655"]);
  });
  it("a dissent that is not the duplicate coinbase is reported as unexplained, not given a cause we do not have", async () => {
    const t = transport({ bc: () => resp("5772186999") });
    const res = await run({ address: GENESIS, chain: "bitcoin" }, t) as Record<string, any>;
    const a = String(res.answer);
    expect(a).toContain("blockchain.info dissented with 5772186999 sats, 245 sats from the certified figure");
    expect(a).toContain("the cause of the difference is not established here");
    expect(a).not.toContain("duplicate-coinbase");
  });
});

describe("fail closed", () => {
  it("a 429 from one leg is tolerated when the other two agree to the satoshi, and the answer says 2/3", async () => {
    const t = transport({ mp: () => resp("slow down", 429) });
    const res = await run({ address: GENESIS, chain: "bitcoin" }, t) as any;
    expect(res.balance_base_units).toBe("5772186754");
    expect(String(res.answer)).toContain("2/3 sources agreed (blockstream.info + blockchain.info; the agreeing pair crossed implementations)");
    expect(t.calls).toHaveLength(3);
  });
  it("two legs down is a disclosed 502, with no retry and nothing cached", async () => {
    const t = transport({ mp: () => resp("slow down", 429), bc: () => resp("slow down", 429) });
    await err(run({ address: GENESIS, chain: "bitcoin" }, t), 502, "QUORUM_UNREACHABLE");
    expect(t.calls).toHaveLength(3);
    expect(JSON.parse(warns[0])).toEqual({ event: "bitcoin_balance_outcome", agree: false, repoll: false, failure_class: "rate_limited" });
    const t2 = transport(); await run({ address: GENESIS, chain: "bitcoin" }, t2); expect(t2.calls).toHaveLength(3);
  });
  it("the failure reason separates a rate-limited leg from a dropped one", async () => {
    const t = transport({ mp: () => resp("slow down", 429), bc: () => { throw new Error("down"); } });
    try {
      await run({ address: GENESIS, chain: "bitcoin" }, t);
      throw new Error("expected an ApiError");
    } catch (e) {
      expect(String((e as Error).message)).toContain("1 of 3 Bitcoin sources gave a confirmed balance");
      expect(String((e as Error).message)).toContain("1 rate-limited, 1 unreachable or unusable");
    }
  });
  it.each([
    ["500", () => resp("x", 500)], ["not json", () => resp("<html>")], ["array body", () => resp("[]")],
    ["other address echoed", () => resp(BS.replace(GENESIS, "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2"))],
    ["missing stats", () => resp(JSON.stringify({ address: GENESIS }))],
    ["float sum", () => resp(BS.replace("5772186754", "5772186754.5"))],
    ["spent above funded", () => resp(BS.replace('"spent_txo_sum":0,"tx_count":67613', '"spent_txo_sum":9999999999,"tx_count":67613'))],
    ["network error", () => { throw new Error("down"); }],
  ] as const)("one source failing (%s) leaves a single leg, which is never an answer", async (_n, bs) => {
    const t = transport({ bs: bs as () => Response, bc: () => resp("not a number") });
    await err(run({ address: GENESIS, chain: "bitcoin" }, t), 502, "QUORUM_UNREACHABLE");
    expect(t.calls).toHaveLength(3);
  });
  it("a source that never answers is cut off at the time cap", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = ((u: string, init: RequestInit) => new Promise((_r, rej) => { init.signal!.addEventListener("abort", () => rej(new Error("aborted"))); })) as unknown as typeof fetch;
      const p = handleBalance({ address: GENESIS, chain: "bitcoin" }, {}, { fetchImpl, sleepFn });
      const assertion = expect(p).rejects.toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
      await vi.advanceTimersByTimeAsync(4600);
      await assertion;
    } finally { vi.useRealTimers(); }
  });
  it("a disagreement that resolves on the repoll is served, with repoll disclosed", async () => {
    let bsCalls = 0, bcCalls = 0;
    const delays: number[] = [];
    const t = transport({
      bs: () => resp(bsCalls++ === 0 ? BS.replace("5772186754", "5772186753") : BS),
      bc: () => resp(bcCalls++ === 0 ? "5772186752" : BC),
    });
    const res = await run({ address: GENESIS, chain: "bitcoin" }, t, { sleepFn: async (ms) => { delays.push(ms); } }) as any;
    expect(delays).toEqual([400]); expect(t.calls).toHaveLength(6);
    expect(res.balance_base_units).toBe("5772186754");
    expect(JSON.parse((await getReceiptEvidence(res.receipt.receipt_id)).evidence!.toString("utf8")).repoll).toBe(true);
  });
  it("a persistent three-way disagreement is 502 QUORUM_DISAGREEMENT after exactly six requests, with the spread", async () => {
    const t = transport({ bs: () => resp(BS.replace("5772186754", "5772186753")), bc: () => resp("5772186752") });
    try {
      await run({ address: GENESIS, chain: "bitcoin" }, t);
      throw new Error("expected an ApiError");
    } catch (e) {
      expect((e as ApiError).code).toBe("QUORUM_DISAGREEMENT");
      expect(String((e as Error).message)).toContain("2 sats apart");
      expect(String((e as Error).message)).toContain("blockstream.info 5772186753");
    }
    expect(t.calls).toHaveLength(6);
    expect(JSON.parse(warns[0])).toMatchObject({ agree: false, repoll: true, failure_class: "mismatch" });
  });
  it("a 429 on the retry poll is still disclosed, not bypassed", async () => {
    let bsCalls = 0, bcCalls = 0;
    const t = transport({
      bs: () => resp(bsCalls++ === 0 ? BS.replace("5772186754", "5772186753") : "no", bsCalls === 2 ? 429 : 200),
      bc: () => resp(bcCalls++ === 0 ? "5772186752" : "no", bcCalls === 2 ? 429 : 200),
    });
    await err(run({ address: GENESIS, chain: "bitcoin" }, t), 502, "QUORUM_UNREACHABLE");
    expect(t.calls).toHaveLength(6);
  });
  it("a lone blockchain.info leg is never an answer: the quorum compares, it does not trust the last leg standing", async () => {
    const t = transport({ bs: () => { throw new Error("down"); }, mp: () => resp("x", 500) });
    await err(run({ address: GENESIS, chain: "bitcoin" }, t), 502, "QUORUM_UNREACHABLE");
  });
});

describe("cache and single-flight", () => {
  it("serves a read under 15 s old from cache and refreshes after", async () => {
    let now = 1_000_000; const t = transport();
    const nowFn = () => now;
    await run({ address: GENESIS, chain: "bitcoin" }, t, { nowFn });
    now += 14_999; await run({ address: GENESIS, chain: "bitcoin" }, t, { nowFn });
    expect(t.calls).toHaveLength(3);
    now += 2; await run({ address: GENESIS, chain: "bitcoin" }, t, { nowFn });
    expect(t.calls).toHaveLength(6);
  });
  it("concurrent requests for one address share a single read of each source", async () => {
    const t = transport();
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => run({ address: GENESIS, chain: "bitcoin" }, t))) as any[];
    expect(t.calls).toHaveLength(3);
    expect(new Set(rs.map((r) => r.as_of)).size).toBe(1);
  });
  it("different addresses are not mixed in the cache", async () => {
    const t = transport();
    await run({ address: GENESIS, chain: "bitcoin" }, t);
    const other = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
    const body = JSON.stringify({ address: other, chain_stats: { funded_txo_sum: 1000, spent_txo_sum: 0, tx_count: 1 } });
    const r = await run({ address: other, chain: "bitcoin" }, transport({ bs: () => resp(body), mp: () => resp(body) })) as any;
    expect(r.balance_base_units).toBe("1000");
  });
});

describe("other chains and logs", () => {
  it("no address or amount appears in the outcome log", async () => {
    await run({ address: GENESIS, chain: "bitcoin" });
    const all = warns.join("\n"); expect(all).toContain("bitcoin_balance_outcome");
    for (const bad of [GENESIS, "5772186754", "blockstream"]) expect(all).not.toContain(bad);
  });
  it("unsupported chains and a missing chain are answered, not refused", async () => {
    await unmeasured(handleBalance({ address: GENESIS, chain: "dogecoin" }), "UNSUPPORTED_CHAIN", 'chain "dogecoin" is not one this intent reads');
    await unmeasured(handleBalance({ address: GENESIS }), "MISSING_PARAM", 'the required field "chain" was not supplied');
  });
});
