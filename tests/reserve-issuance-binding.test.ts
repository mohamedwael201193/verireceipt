import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/reserve-issuance-binding-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import {
  classifyIssuanceLegs, handleReserveAttestation, issuanceEvidence, issuanceSentence, readIssuanceSupply,
} from "../src/handlers/reserveAttestation";
import { CHAIN_RPCS } from "../src/config/chains";
import { getReceiptEvidence } from "../src/core/storage";

const STETH_FEED = "0xad410e655c0fe4741f573152592eeb766e686ce7";
const STETH_TOKEN = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
const WBTC_TOKEN = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
// uniBTC's Chainlink PoR aggregator, read live 2026-12-17: decimals() answers 18 on every leg and totalSupply()
// reverts on every leg. Binding it would look like a fix and move nothing, so it is pinned here as a test.
const UNIBTC_AGGREGATOR = "0xbbaf2f253dec10c17ef9531bc8cd7a7c708a10bc";

const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const rpc = (result: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const rpcError = (message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message } }), { status: 200 });
const roundBody = (answer: bigint, updatedAt: number) =>
  rpc("0x" + BigInt(1).toString(16).padStart(64, "0") + answer.toString(16).padStart(64, "0")
    + "0".repeat(64) + BigInt(updatedAt).toString(16).padStart(64, "0") + "0".repeat(64));

/** Stub the three ethereum legs: the stETH feed answers a reserve, the stETH token answers a supply, and the
 * caller decides what the token legs do for the negative cases. */
function stubToken(opts: { supply?: (url: string) => Response | Promise<Response>; decimals?: (url: string) => Response; tokenOnly?: boolean } = {}) {
  const updatedAt = Math.floor(Date.now() / 1000) - 60;
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const call = JSON.parse(String(init?.body ?? "{}")).params?.[0] as { to?: string; data?: string };
    const to = String(call?.to ?? "").toLowerCase();
    if (to === STETH_FEED || (!opts.tokenOnly && to !== STETH_TOKEN)) {
      return call?.data === "0x313ce567" ? rpc(word(18)) : roundBody(9700000000000000000000000n, updatedAt);
    }
    if (to === STETH_TOKEN) {
      if (call?.data === "0x18160ddd") return opts.supply ? opts.supply(String(url)) : rpc(word(9645070460634503947792589n));
      return opts.decimals ? opts.decimals(String(url)) : rpc(word(18));
    }
    throw new Error("unexpected host in test: " + to);
  });
}

describe("classifyIssuanceLegs", () => {
  it("needs two agreeing legs for a read, two reverts for a reverted read, and names what was missing otherwise", () => {
    expect(classifyIssuanceLegs([
      { url: "a", kind: "word", word: "0x1" }, { url: "b", kind: "word", word: "0x1" }, { url: "c", kind: "reverted", detail: "x" },
    ])).toMatchObject({ kind: "word", word: "0x1" });
    // one word is not a quorum, and it is not a revert either
    expect(classifyIssuanceLegs([{ url: "a", kind: "word", word: "0x1" }, { url: "b", kind: "reverted", detail: "x" }, { url: "c", kind: "unreachable" }]))
      .toEqual({ kind: "unmet", answered: ["a"], failed: ["b", "c"] });
    expect(classifyIssuanceLegs([{ url: "a", kind: "reverted", detail: "execution reverted" }, { url: "b", kind: "reverted", detail: "execution reverted" }, { url: "c", kind: "word", word: "0x1" }]))
      .toMatchObject({ kind: "reverted", detail: "execution reverted" });
  });
});

describe("the binding table is read, not trusted", () => {
  it("binds stETH issuance from the registry address and computes the Ethereum-only ratio", async () => {
    stubToken();
    const out = await handleReserveAttestation({ asset: "stETH" });
    expect(out.ethereum_supply_state).toBe("read");
    expect(out.ethereum_supply_reason).toBeNull();
    expect(out.ethereum_total_supply).toBe(9645070.460634504);
    expect(out.reserve_vs_ethereum_supply_pct as number).toBeCloseTo(9700000 / 9645070.460634504 * 100, 8);
    expect(out.collateral_ratio_pct).toBeNull();
    expect(String(out.answer)).toContain("Ethereum total supply 9645070.460634504 stETH");
    const stored = await getReceiptEvidence((out.receipt as { receipt_id: string }).receipt_id);
    const evidence = JSON.parse(String(stored.evidence));
    expect(evidence.ethereum_supply).toMatchObject({ state: "read", decimals: 18, reason_code: "token_supply_read" });
    expect(String(evidence.ethereum_supply.address).toLowerCase()).toBe(STETH_TOKEN);
  });

  it("an address that answers decimals() and reverts totalSupply() stays unbound and its answer names the reverted read", async () => {
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? "{}")).params?.[0] as { data?: string };
      return call?.data === "0x313ce567" ? rpc(word(18)) : rpcError("execution reverted");
    });
    const issuance = await readIssuanceSupply({ address: UNIBTC_AGGREGATOR, decimals: 18 }, CHAIN_RPCS.ethereum, Date.now() + 900);
    expect(issuance).toMatchObject({ state: "read_reverted", contract: UNIBTC_AGGREGATOR, selector: "0x18160ddd", legs_reverted: 3, legs_total: 3 });
    const sentence = issuanceSentence(issuance);
    expect(sentence).toContain(UNIBTC_AGGREGATOR);
    expect(sentence).toContain("0x18160ddd");
    expect(sentence).toContain("reverted");
    expect(sentence).toContain("supply unavailable");
    expect(issuanceEvidence(issuance)).toMatchObject({ state: "read_reverted", reason_code: "token_binding_read_reverted" });
  });

  it("a binding whose read does not reach quorum names what answered and what did not", async () => {
    stubToken({ supply: (url) => (url.includes("drpc") || url.includes("mevblocker") ? Promise.reject(new Error("rpc outage")) : rpc(word(9645070460634503947792589n))) });
    const out = await handleReserveAttestation({ asset: "stETH" });
    expect(out.ethereum_supply_state).toBe("quorum_unmet");
    expect(out.ethereum_total_supply).toBeNull();
    expect(out.reserve_vs_ethereum_supply_pct).toBeNull();
    expect(out.collateral_ratio_pct).toBeNull();
    const reason = String(out.ethereum_supply_reason);
    expect(reason).toContain("did not reach a 2-of-N quorum");
    expect(reason).toContain("1 of 3 legs answered");
    expect(reason).toContain("tenderly");
    expect(reason).toContain("supply unavailable");
    expect(String(out.answer)).toContain("supply unavailable");
  });

  it("a decimals mismatch refuses the binding instead of scaling a false supply", async () => {
    const issuance = await (async () => {
      vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
        const call = JSON.parse(String(init?.body ?? "{}")).params?.[0] as { data?: string };
        return call?.data === "0x313ce567" ? rpc(word(18)) : rpc(word(11638188357262n));
      });
      return readIssuanceSupply({ address: WBTC_TOKEN, decimals: 8 }, CHAIN_RPCS.ethereum, Date.now() + 900);
    })();
    expect(issuance).toMatchObject({ state: "decimals_mismatch", pinned_decimals: 8, read_decimals: 18 });
    expect(issuanceSentence(issuance)).toContain("decimals() read 18 while the binding pins 8");
  });

  it("a zero supply is refused as unusable rather than served as a denominator", async () => {
    stubToken({ supply: () => rpc(word(0)) });
    const out = await handleReserveAttestation({ asset: "stETH" });
    expect(out.ethereum_supply_state).toBe("read_unusable");
    expect(out.ethereum_total_supply).toBeNull();
    expect(String(out.answer)).toContain("supply unavailable");
  });

  it("an asset with no binding says it is a coverage gap and never claims a read was attempted", async () => {
    stubToken();
    const out = await handleReserveAttestation({ asset: "USDW" });
    expect(out.ethereum_supply_state).toBe("no_binding");
    expect(out.attested_reserve).not.toBeNull();
    expect(out.collateral_ratio_pct).toBeNull();
    expect(String(out.ethereum_supply_reason)).toContain("never read: that is a gap in coverage, not a reading of zero");
    expect(String(out.ethereum_supply_reason)).not.toContain("reverted");
    expect(String(out.answer)).not.toContain("reverted");
  });
});
