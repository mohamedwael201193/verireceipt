import{resetWalletBudgetForTests,resetWalletFailoverForTests}from'../src/handlers/walletPinnedRpc';
// Tests for src/handlers/walletBalance.ts (WALLET_BALANCE_CHECK_GENERAL).
//
// Stubbed tests drive global fetch (RPC + ENS resolvers); the LIVE tests
// at the bottom hit the real keyless RPCs and ENS APIs — no mocks in
// handler code. Hermetic DB via a unique scratch SQLITE_PATH per run.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "balance-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { ApiError } from "../src/core/errors";
import { sha256Hex } from "../src/core/receipt";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";
import { handleBalance, INTENT } from "../src/handlers/walletBalance";
import { TOKEN_CONTRACTS } from "../src/handlers/tokenContracts";

const SHA256_RE = /^[0-9a-f]{64}$/;
const VITALIK = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const USDC_ETH = TOKEN_CONTRACTS.ethereum.USDC;

async function expectApiError(p: Promise<unknown>, status: number, code: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.status).toBe(status);
    expect(e.code).toBe(code);
    return;
  }
  throw new Error(`expected ApiError ${status}/${code} but the call succeeded`);
}

/** ABI-encode a string return (offset, length, data). */
function abiString(s: string): string {
  const data = Buffer.from(s, "utf8").toString("hex");
  const padded = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
  return (
    "0x" +
    "20".padStart(64, "0") +
    s.length.toString(16).padStart(64, "0") +
    padded
  );
}

function uint256Hex(v: bigint): string {
  return "0x" + v.toString(16).padStart(64, "0");
}

/** JSON-RPC response text for an eth_call / eth_getBalance result. */
function rpcResult(result: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, result });
}

interface RpcBehavior {
  /** Per-method result values; "ERR" fails the call. */
  results: Record<string, string>;
}

/**
 * Stub fetch for the balance handler. rpcTable maps a CHAIN_RPCS url to
 * per-method results (method key is "eth_getBalance" or the eth_call
 * selector prefix). ensTable maps resolver url substrings to an address
 * or "ERR". Arrays give per-call sequences (re-poll rounds).
 */
function stubBalanceFetch(
  rpcTable: Record<string, RpcBehavior | RpcBehavior[]>,
  ensTable: Record<string, string | string[]> = {},
  opts: { heads?: "ERR" } = {},
): void {
  const rpcQueues = new Map<string, RpcBehavior[]>();
  for (const [url, entry] of Object.entries(rpcTable)) {
    rpcQueues.set(url, Array.isArray(entry) ? [...entry] : [entry]);
  }
  const ensQueues = new Map<string, string[]>();
  for (const [url, entry] of Object.entries(ensTable)) {
    ensQueues.set(url, Array.isArray(entry) ? [...entry] : [entry]);
  }
  const fetchStub = async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url);
    for (const [needle, queue] of ensQueues) {
      if (u.startsWith(needle)) {
        const outcome = queue.length > 1 ? queue.shift()! : queue[0];
        if (outcome === "ERR") throw new Error("resolver down");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ address: outcome }),
        } as Response;
      }
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
    // The pin stage asks every configured leg for a finalized head before any balance read. A leg
    // the test did not stub still has to answer that question, or the sample dies at the pin.
    if(body.method==='eth_getBlockByNumber'&&opts.heads==="ERR")throw new Error("head failure");
    if(body.method==='eth_getBlockByNumber')return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result:{number:body.params[0]==='finalized'?'0x100':body.params[0],hash:'0x'+'a'.repeat(64)}}));
    const queue = rpcQueues.get(u);
    if (!queue) throw new Error(`unexpected fetch to ${u}`);
    const behavior = queue.length > 1 ? queue.shift()! : queue[0];
    let key = body.method;
    if (body.method === "eth_call") {
      const data = (body.params[0] as { data: string }).data;
      key = data.slice(0, 10);
    }
    const result = behavior.results[key];
    if (result === undefined || result === "ERR") throw new Error("leg failure");
    return new Response(rpcResult(result));
  };
  vi.stubGlobal("fetch", fetchStub);
}

afterEach(() => {resetWalletBudgetForTests();resetWalletFailoverForTests();
  vi.unstubAllGlobals();
});

const ETH = CHAIN_RPCS.ethereum;
const ONE_ETH_WEI = 1000000000000000000n;

function nativeBehavior(wei: bigint): RpcBehavior {
  return { results: { eth_getBalance: "0x" + wei.toString(16) } };
}

function tokenBehavior(balance: bigint, decimals: number, symbol: string): RpcBehavior {
  return {
    results: {
      "0x70a08231": uint256Hex(balance),
      "0x313ce567": uint256Hex(BigInt(decimals)),
      "0x95d89b41": abiString(symbol),
    },
  };
}

async function expectUnmeasured(p: Promise<unknown>, code: string, clause: string): Promise<void> {
  const out = (await p) as Record<string, any>;
  expect(out.reason_code).toBe(code);
  expect(out.measured).toBe(false);
  expect(out.balance).toBeNull();
  expect(out.receipt_stored).toBe(false);
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  expect(String(out.answer)).toContain(clause);
}

describe("handleBalance validation (stubbed, no network use): unmeasured shapes are answered, never refused", () => {
  it("a missing param is answered MISSING_PARAM with nothing measured", async () => {
    await expectUnmeasured(handleBalance({}), "MISSING_PARAM", 'the required field "address" was not supplied');
  });

  it("an unsupported chain is answered UNSUPPORTED_CHAIN with the chain named", async () => {
    await expectUnmeasured(handleBalance({ address: VITALIK, chain: "dogecoin" }), "UNSUPPORTED_CHAIN", 'chain "dogecoin" is not one this intent reads');
  });

  it("a malformed address is answered INVALID_ADDRESS", async () => {
    await expectUnmeasured(handleBalance({ address: "0x1234", chain: "ethereum" }), "INVALID_ADDRESS", 'address "0x1234" could not be read');
  });

  it("an unknown token symbol is answered UNSUPPORTED_TOKEN", async () => {
    await expectUnmeasured(handleBalance({ address: VITALIK, chain: "ethereum", token: "NOPECOIN" }), "UNSUPPORTED_TOKEN", 'token "NOPECOIN" is not one this intent reads on ethereum');
  });
});

describe("handleBalance native coin (stubbed quorum)", () => {
  it("a bare 0x address with no chain reads ethereum, says so, and flags chain_defaulted", async () => {
    stubBalanceFetch({ [ETH[0]]: nativeBehavior(ONE_ETH_WEI), [ETH[1]]: nativeBehavior(ONE_ETH_WEI), [ETH[2]]: nativeBehavior(ONE_ETH_WEI) });
    const res = await handleBalance({ address: VITALIK });
    expect(res).toMatchObject({ chain: "ethereum", balance: 1, chain_defaulted: true });
    expect(String(res.answer)).toContain("No chain was named in the request, so ethereum was read as the default for a 0x address.");
  });
  it("an explicit chain is never marked defaulted", async () => {
    stubBalanceFetch({ [ETH[0]]: nativeBehavior(ONE_ETH_WEI), [ETH[1]]: nativeBehavior(ONE_ETH_WEI), [ETH[2]]: nativeBehavior(ONE_ETH_WEI) });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum" });
    expect(res.chain_defaulted).toBeUndefined();
    expect(String(res.answer)).not.toContain("No chain was named");
  });
  it("answers 1 ETH from an agreeing 2-of-3 with whole-unit conversion", async () => {
    stubBalanceFetch({
      [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
      [ETH[1]]: nativeBehavior(ONE_ETH_WEI),
      [ETH[2]]: nativeBehavior(2n * ONE_ETH_WEI),
    });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum" });
    expect(res.address).toBe(VITALIK);
    expect(res.chain).toBe("ethereum");
    expect(res.balance).toBe(1);
    expect(res.token_symbol).toBe("ETH");
    expect(res.verdict).toBe("verified");
    expect(res.confidence).toBe(0.9);
    const rc = res.receipt as { raw_response_sha256: string; quorum_votes: string; receipt_id: string };
    expect(rc.quorum_votes).toBe("2/3 sources agreed");
    const ev = await getReceiptEvidence(rc.receipt_id);
    expect(ev.found).toBe(true);
    expect(sha256Hex(ev.evidence!)).toBe(rc.raw_response_sha256);
  });

  it("treats token=ETH as the native coin", async () => {
    stubBalanceFetch({
      [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
      [ETH[1]]: nativeBehavior(ONE_ETH_WEI),
      [ETH[2]]: nativeBehavior(ONE_ETH_WEI),
    });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum", token: "ETH" });
    expect(res.balance).toBe(1);
    expect(res.confidence).toBe(1.0);
  });

  it("treats token=MATIC as native on polygon (symbol POL)", async () => {
    const POLYGON = CHAIN_RPCS.polygon;
    stubBalanceFetch({
      [POLYGON[0]]: nativeBehavior(ONE_ETH_WEI),
      [POLYGON[1]]: nativeBehavior(ONE_ETH_WEI),
    });
    const res = await handleBalance({ address: VITALIK, chain: "polygon", token: "MATIC" });
    expect(res.token_symbol).toBe("POL");
  });

  it("every leg failing answers a stored limitation, not a 502", async () => {
    stubBalanceFetch({
      [ETH[0]]: { results: {} },
      [ETH[1]]: { results: {} },
      [ETH[2]]: { results: {} },
    });
    const out: any = await handleBalance({ address: VITALIK, chain: "ethereum" });
    expect(out).toMatchObject({ measured: false, reason_code: "QUORUM_UNREACHABLE", balance: null, verdict: "unverified", receipt_stored: true });
    expect(out.quorum).toMatchObject({ legs_total: 3, legs_answered: 0, legs_failed: 3 });
    const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
    expect(JSON.parse(Buffer.from(stored.evidence!).toString())).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, fetched_at: null });
  });

  it("a pin with no usable finalized head answers a stored limitation, not a 502", async () => {
    stubBalanceFetch(
      { [ETH[0]]: nativeBehavior(ONE_ETH_WEI), [ETH[1]]: nativeBehavior(ONE_ETH_WEI), [ETH[2]]: nativeBehavior(ONE_ETH_WEI) },
      {},
      { heads: "ERR" },
    );
    const out: any = await handleBalance({ address: VITALIK, chain: "ethereum" });
    // Nothing was pinned, so no leg was ever asked for a balance: the answer states the stage and the
    // leg counts, keeps the split's reason code apart from the pin's, and stores the evidence.
    expect(out).toMatchObject({ measured: false, reason_code: "PIN_HEADS_UNAVAILABLE", balance: null, verdict: "unverified", receipt_stored: true });
    expect(out.quorum).toMatchObject({ stage: "pin", legs_total: 3, legs_answered: 0, legs_failed: 3 });
    // 2026-12-16: the sentence was jargon; it now says plainly that this is a refusal, not a reading, and names the
    // cause. The shape assertion is on both halves, because a reader must be able to tell a refusal from a reading.
    expect(String(out.answer)).toContain("the balance could not be verified on this attempt");
    expect(String(out.answer)).toContain("This is a refusal, not a reading");
    const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
    const ev = JSON.parse(Buffer.from(stored.evidence!).toString());
    expect(ev).toMatchObject({ reason_code: "PIN_HEADS_UNAVAILABLE", stage: "pin", measured: false, fetched_at: null, balance: null, legs_answered: 0, legs_failed: 3 });
    expect(ev.scope).toContain("no certifiable balance");
  }, 15000);

  it("a split in round 1 stays a disagreement when the re-poll answers only one leg", async () => {
    // Round 1: two legs answer different balances and the third fails. The re-poll two blocks lower
    // answers leg 0 only. Without round 1's own count the code would read this as too-few-legs and
    // report QUORUM_UNREACHABLE, losing the only diagnostic the split has - so this case is what
    // pins the capture, and it is the mutant the reviewer found surviving.
    stubBalanceFetch({
      [ETH[0]]: [nativeBehavior(1n), nativeBehavior(1n)],
      [ETH[1]]: [nativeBehavior(2n), { results: {} }],
      [ETH[2]]: [{ results: {} }, { results: {} }],
    });
    const out: any = await handleBalance({ address: VITALIK, chain: "ethereum" });
    expect(out).toMatchObject({ measured: false, reason_code: "QUORUM_DISAGREEMENT", balance: null, verdict: "unverified", receipt_stored: true });
    expect(out.quorum).toMatchObject({ legs_total: 3, legs_answered: 1, stage: "round2_repoll" });
    const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
    const ev = JSON.parse(Buffer.from(stored.evidence!).toString());
    expect(ev).toMatchObject({ reason_code: "QUORUM_DISAGREEMENT", stage: "round2_repoll", round1_legs_answered: 2, legs_answered: 1, measured: false });
  }, 15000);

  it("a persistent split answers a stored limitation, not a 502", async () => {
    stubBalanceFetch({
      [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
      [ETH[1]]: nativeBehavior(2n * ONE_ETH_WEI),
      [ETH[2]]: { results: {} },
    });
    const out: any = await handleBalance({ address: VITALIK, chain: "ethereum" });
    // Two legs answered different balances and no two agreed: the code names the split even where the
    // re-poll leaves too few answers to certify either, and the stage says which round produced it.
    expect(out).toMatchObject({ measured: false, reason_code: "QUORUM_DISAGREEMENT", balance: null, verdict: "unverified", receipt_stored: true });
    expect(out.quorum).toMatchObject({ legs_total: 3, legs_answered: 2, legs_failed: 1, stage: "round2_repoll" });
    const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
    const ev = JSON.parse(Buffer.from(stored.evidence!).toString());
    expect(ev).toMatchObject({ reason_code: "QUORUM_DISAGREEMENT", stage: "round2_repoll", round1_legs_answered: 2, measured: false, fetched_at: null });
    expect(ev.scope).toContain("no certifiable balance");
  }, 15000);
});

describe("handleBalance ERC-20 (stubbed quorum)", () => {
  it("answers a USDC balance via the symbol map with 6-decimal conversion", async () => {
    stubBalanceFetch({
      [ETH[0]]: tokenBehavior(123456789n, 6, "USDC"),
      [ETH[1]]: tokenBehavior(123456789n, 6, "USDC"),
      [ETH[2]]: tokenBehavior(123456789n, 6, "USDC"),
    });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum", token: "usdc" });
    expect(res.balance).toBe(123.456789);
    expect(res.token_symbol).toBe("USDC");
  });

  it("accepts a raw 0x contract address and uses the on-chain symbol", async () => {
    stubBalanceFetch({
      [ETH[0]]: tokenBehavior(100000000n, 8, "WBTC"),
      [ETH[1]]: tokenBehavior(100000000n, 8, "WBTC"),
      [ETH[2]]: { results: {} },
    });
    const res = await handleBalance({
      address: VITALIK,
      chain: "ethereum",
      token: TOKEN_CONTRACTS.ethereum.WBTC,
    });
    expect(res.balance).toBe(1); // 1 WBTC at 8 decimals
    expect(res.token_symbol).toBe("WBTC");
  });

  it("a leg with a different decimals value cannot join the quorum", async () => {
    stubBalanceFetch({
      [ETH[0]]: tokenBehavior(123456789n, 6, "USDC"),
      [ETH[1]]: tokenBehavior(123456789n, 18, "USDC"),
      [ETH[2]]: tokenBehavior(123456789n, 6, "USDC"),
    });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum", token: "USDC" });
    expect(res.balance).toBe(123.456789);
    expect((res.receipt as { quorum_votes: string }).quorum_votes).toBe("2/3 sources agreed");
  });

  it("huge balances keep 6-decimal precision (SHIB-scale, BigInt path)", async () => {
    const huge = 123456789012345678901234567890n; // 18 decimals
    stubBalanceFetch({
      [ETH[0]]: tokenBehavior(huge, 18, "SHIB"),
      [ETH[1]]: tokenBehavior(huge, 18, "SHIB"),
      [ETH[2]]: tokenBehavior(huge, 18, "SHIB"),
    });
    const res = await handleBalance({ address: VITALIK, chain: "ethereum", token: "SHIB" });
    expect(res.balance).toBe(123456789012.345678);
  });
});

describe("handleBalance ENS (stubbed resolvers + quorum)", () => {
  it("resolves an ENS name through both resolvers and answers the balance", async () => {
    stubBalanceFetch(
      {
        [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[1]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[2]]: { results: {} },
      },
      {
        "https://api.ensideas.com/": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
        "https://api.ensdata.net/": "0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
      },
    );
    const res = await handleBalance({ address: "vitalik.eth", chain: "ethereum" });
    expect(res.address).toBe(VITALIK);
    expect(res.balance).toBe(1);
  });

  it("502 ENS_CONFLICT when the resolvers disagree", async () => {
    stubBalanceFetch(
      {
        [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[1]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[2]]: { results: {} },
      },
      {
        "https://api.ensideas.com/": "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
        "https://api.ensdata.net/": "0x0000000000000000000000000000000000000001",
      },
    );
    await expectApiError(handleBalance({ address: "vitalik.eth", chain: "ethereum" }), 502, "ENS_CONFLICT");
  });

  it("502 ENS_UNREACHABLE when both resolvers are down", async () => {
    stubBalanceFetch(
      {
        [ETH[0]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[1]]: nativeBehavior(ONE_ETH_WEI),
        [ETH[2]]: { results: {} },
      },
      {
        "https://api.ensideas.com/": "ERR",
        "https://api.ensdata.net/": "ERR",
      },
    );
    await expectApiError(handleBalance({ address: "vitalik.eth", chain: "ethereum" }), 502, "ENS_UNREACHABLE");
  });
});

describe("handleBalance LIVE (real RPCs + ENS, no stub)", () => {
  const LIVE_TIMEOUT_MS = 90000;

  it(
    "answers vitalik's live ETH balance on ethereum with a verifiable receipt",
    async () => {
      const res = await handleBalance({ address: VITALIK, chain: "ethereum" });
      expect(res.chain).toBe("ethereum");
      expect(res.token_symbol).toBe("ETH");
      expect(res.balance as number).toBeGreaterThan(0);
      const rc = res.receipt as { raw_response_sha256: string; receipt_id: string; intent: string };
      expect(rc.intent).toBe(INTENT);
      expect(rc.raw_response_sha256).toMatch(SHA256_RE);
      const ev = await getReceiptEvidence(rc.receipt_id);
      expect(ev.found).toBe(true);
      expect(sha256Hex(ev.evidence!)).toBe(rc.raw_response_sha256);
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "answers vitalik's live USDC balance on ethereum (symbol map path)",
    async () => {
      const res = await handleBalance({ address: VITALIK, chain: "ethereum", token: "USDC" });
      expect(res.token_symbol).toBe("USDC");
      expect(res.balance as number).toBeGreaterThanOrEqual(0);
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "resolves vitalik.eth live through both resolvers and answers",
    async () => {
      const res = await handleBalance({ address: "vitalik.eth", chain: "ethereum" });
      expect(res.address).toBe(VITALIK);
      expect(res.balance as number).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );
});
