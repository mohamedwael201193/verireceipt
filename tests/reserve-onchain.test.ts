// An asset with no Chainlink proof-of-reserve feed is answered from the chain itself:
// totalSupply at a finalized block two legs agree on, served in micro-units, with the answer
// saying plainly that it is on-chain supply and not an auditor-attested reserve.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "reserve-onchain-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");
afterAll(() => rmSync(SCRATCH_DIR, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

import { handleReserveAttestation } from "../src/handlers/reserveAttestation";
import { CHAIN_RPCS } from "../src/config/chains";
import { TOKEN_CONTRACTS } from "../src/handlers/tokenContracts";

const BLOCK = 26574497;
const BLOCK_HEX = "0x" + BLOCK.toString(16);
const uint = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

interface Leg { supply?: string; decimals?: string; block?: number; }

function stubChain(legs: Record<number, Leg>, seen: Array<{ url: string; block: unknown; selector: string }> = []): void {
  const rpcs = CHAIN_RPCS.ethereum;
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
    const idx = rpcs.indexOf(String(url));
    if (idx < 0) throw new Error(`unexpected fetch to ${String(url)}`);
    const leg = legs[idx] ?? legs[0];
    const req = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
    if (req.method === "eth_getBlockByNumber") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0x" + (leg.block ?? BLOCK).toString(16) } }), { status: 200 });
    }
    const call = req.params[0] as { data: string };
    const selector = call.data.slice(0, 10);
    seen.push({ url: String(url), block: req.params[1], selector });
    const result = selector === "0x18160ddd" ? (leg.supply ?? uint(68426454149800000n)) : (leg.decimals ?? uint(6n));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  });
}

describe("an asset with no proof-of-reserve feed answers from the chain", () => {
  it("serves USDC total supply at a pinned finalized block, in a supply field and never in attested_reserve", async () => {
    const seen: Array<{ url: string; block: unknown; selector: string }> = [];
    stubChain({ 0: {}, 1: {}, 2: {} }, seen);
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    // The contract defines attested_reserve as an attestation; on-chain totalSupply is not one, so it stays null and the
    // verified supply is published under a field that names it.
    expect(out.attested_reserve).toBeNull();
    expect(out.attestation_held).toBe(false);
    expect(out.onchain_supply_micro_units).toBe("68426454149800000");
    expect(out.onchain_total_supply_exact).toBe("68426454149.8");
    expect(out.reason_code).toBe("onchain_supply_only_no_attestation");
    expect(out.asset).toBe("USDC");
    expect(out.block).toBe(`block ${BLOCK} (finalized)`);
    expect(out.status).toBe("onchain_supply");
    expect(String(out.answer)).toContain("68426454149.8 tokens");
    expect(String(out.answer)).toContain("68426454149800000 micro-units");
    expect(String(out.answer)).toContain(`at finalized block ${BLOCK}`);
    expect(String(out.answer)).toContain("it is not an auditor-attested reserve");
    expect(String(out.answer)).toContain("no collateral ratio is asserted");
    // every supply read was made at the block the quorum agreed on, never at "latest"
    const supplyReads = seen.filter((r) => r.selector === "0x18160ddd");
    expect(supplyReads.length).toBeGreaterThanOrEqual(2);
    expect(supplyReads.every((r) => r.block === BLOCK_HEX)).toBe(true);
  }, 20000);

  it("answers PYUSD and USDT the same way, each with its own figure", async () => {
    stubChain({ 0: { supply: uint(528000000000000n) }, 1: { supply: uint(528000000000000n) }, 2: { supply: uint(528000000000000n) } });
    const pyusd = (await handleReserveAttestation({ asset: "PYUSD" })) as Record<string, any>;
    expect(pyusd.attested_reserve).toBeNull();
    expect(pyusd.onchain_supply_micro_units).toBe("528000000000000");
    expect(String(pyusd.answer)).toContain("528000000 tokens");
    stubChain({ 0: { supply: uint(183000000000000000n) }, 1: { supply: uint(183000000000000000n) }, 2: { supply: uint(183000000000000000n) } });
    const usdt = (await handleReserveAttestation({ asset: "USDT" })) as Record<string, any>;
    expect(usdt.attested_reserve).toBeNull();
    expect(usdt.onchain_supply_micro_units).toBe("183000000000000000");
    expect(String(usdt.answer)).toContain("183000000000 tokens");
  }, 20000);

  it("a supply quorum disagreement serves null and names the reason", async () => {
    stubChain({ 0: { supply: uint(1000n) }, 1: { supply: uint(2000n) }, 2: { supply: uint(3000n) } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(out.block).toBeNull();
    expect(String(out.answer)).toContain("On-chain total supply was not served");
    expect(String(out.answer)).toContain("RPC_QUORUM_DISAGREEMENT");
      expect(out.status).toBe("rpc_unavailable");
    expect(out.verdict).toBe("unverified");
  }, 20000);

  it("a block-number disagreement serves null rather than one leg's block", async () => {
    stubChain({ 0: { block: BLOCK }, 1: { block: BLOCK + 5 }, 2: { block: BLOCK + 9 } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(String(out.answer)).toContain("RPC_QUORUM_DISAGREEMENT");
  }, 20000);

  it("a body that is not a 32-byte word is never decoded as a supply", async () => {
    const longBody = "0x" + "ab".repeat(160);
    stubChain({ 0: { supply: longBody }, 1: { supply: longBody }, 2: { supply: longBody } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(String(out.answer)).toContain("FEED_BAD_BODY");
  }, 20000);

  it("a two-decimal asset is multiplied up to micro-units, never left in base units", async () => {
    // SYNTHETIC: DAI's binding carries no pinned decimals, so the on-chain read decides. 10,000,000
    // whole tokens at 2 decimals is 1,000,000,000 base units and must serve 10,000,000,000,000 micro.
    const raw = 10_000_000n * 10n ** 2n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(2n) }, 1: { supply: uint(raw), decimals: uint(2n) }, 2: { supply: uint(raw), decimals: uint(2n) } });
    const out = (await handleReserveAttestation({ asset: "DAI" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(out.onchain_supply_micro_units).toBe("10000000000000");
    expect(out.total_supply_exact).toBe("10000000");
    expect(String(out.answer)).toContain("10000000000000 micro-units");
  }, 20000);

  it("the opening states the measurement and the backing verdict before the disclosure", async () => {
    const raw = 68426454149800900n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(6n) }, 1: { supply: uint(raw), decimals: uint(6n) }, 2: { supply: uint(raw), decimals: uint(6n) } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(String(out.answer).startsWith("USDC: on-chain total supply 68426454149.8009 tokens (68426454149800900 micro-units) at finalized block ")).toBe(true);
    expect(String(out.answer)).toContain("no proof-of-reserve attestation is held for this asset, and no Chainlink proof-of-reserve feed on Ethereum covers it, so no attested reserve is served");
    expect(String(out.answer)).toContain("it is not an auditor-attested reserve, and no collateral ratio is asserted");
  }, 20000);

  it("an odd base-unit count is served as exact micro text, not a rounded double", async () => {
    const raw = 68426454149800901n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(6n) }, 1: { supply: uint(raw), decimals: uint(6n) }, 2: { supply: uint(raw), decimals: uint(6n) } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(out.onchain_supply_micro_units).toBe("68426454149800901");
    expect(String(out.answer)).toContain("(68426454149800901 micro-units)");
    expect(String(out.answer)).toContain("the exact figure is onchain_total_supply_exact");
    expect(out.total_supply_exact).toBe("68426454149.800901");
  }, 20000);

  it("above six decimals the micro figure says it is floored", async () => {
    const raw = 5000000n * 10n ** 18n + 1n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(18n) }, 1: { supply: uint(raw), decimals: uint(18n) }, 2: { supply: uint(raw), decimals: uint(18n) } });
    const out = (await handleReserveAttestation({ asset: "DAI" })) as Record<string, any>;
    expect(out.onchain_supply_micro_units).toBe("5000000000000");
    expect(String(out.answer)).toContain("floored from the base-unit read");
  }, 20000);

  it("the whole-token figure is exact decimal text, not float arithmetic", async () => {
    const raw = 68426454149800900n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(6n) }, 1: { supply: uint(raw), decimals: uint(6n) }, 2: { supply: uint(raw), decimals: uint(6n) } });
    const out = (await handleReserveAttestation({ asset: "USDC" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(out.onchain_supply_micro_units).toBe("68426454149800900");
    expect(out.total_supply_exact).toBe("68426454149.8009");
    expect(String(out.answer)).toContain("68426454149.8009 tokens");
    expect(String(out.answer)).not.toContain("68426454149.800896");
  }, 20000);

  it("a supply above the field's representable range says so, not that the read failed", async () => {
    const raw = 589_000_000_000_000n * 10n ** 18n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(18n) }, 1: { supply: uint(raw), decimals: uint(18n) }, 2: { supply: uint(raw), decimals: uint(18n) } });
    const out = (await handleReserveAttestation({ asset: "DAI" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(out.reason_code).toBe("no_verified_reserve_source");
    expect(out.status).toBe("supply_out_of_range");
    expect(out.verdict).toBe("unverified");
    expect(String(out.reason)).toContain("above the declared field range of 1e18 micro-units");
    expect(String(out.reason)).not.toContain("could not be read");
    expect(String(out.answer)).toContain('above the declared field range of 1e18 micro-units');
  }, 20000);

  it("an 18-decimal asset is converted to micro-units, not served in base units", async () => {
    const raw = 5000000n * 10n ** 18n;
    stubChain({ 0: { supply: uint(raw), decimals: uint(18n) }, 1: { supply: uint(raw), decimals: uint(18n) }, 2: { supply: uint(raw), decimals: uint(18n) } });
    const out = (await handleReserveAttestation({ asset: "DAI" })) as Record<string, any>;
    expect(out.attested_reserve).toBeNull();
    expect(out.onchain_supply_micro_units).toBe("5000000000000");
    expect(String(out.answer)).toContain("5000000 tokens");
    expect(String(out.answer)).toContain("5000000000000 micro-units");
  }, 20000);
});
