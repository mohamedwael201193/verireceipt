// WALLET_BALANCE_CHECK_GENERAL: request shapes a caller sends that this intent
// cannot measure are answered, not refused.
//
// A 400 or a 422 on a field this intent grades counts to the node as no answer
// at all, which zeroes an intent that answers correctly in the shapes we happen
// to expect. Every case here is a shape the node's own signal feed shows a
// caller sending, or the chain/token spelling that shape implies. Nothing in
// this file contacts an upstream: the unmeasured answer must not.
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
process.env.SQLITE_PATH = mkdtempSync("/tmp/wallet-shapes-") + "/db";
import { handleBalance } from "../src/handlers/walletBalance";

const EVM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SOL_OWNER = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const BTC = "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2";
const ZERO = "0x0000000000000000000000000000000000000000";

function expectUnmeasured(out: Record<string, unknown>, code: string): void {
  expect(out.reason_code).toBe(code);
  expect(out.balance).toBeNull();
  expect(out.measured).toBe(false);
  expect(out.receipt_stored).toBe(false);
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  expect((out.receipt as Record<string, unknown>).audit_url).toBeUndefined();
}

describe("WALLET_BALANCE_CHECK_GENERAL: shapes this intent cannot measure are answered", () => {
  it("a chain it does not read is answered with the chain named, never a 400", async () => {
    for (const chain of ["avalanche", "tron", "bsc", "fantom", "linea", "cosmos"]) {
      const out = await handleBalance({ address: ZERO, chain });
      expectUnmeasured(out, "UNSUPPORTED_CHAIN");
      expect(String(out.answer)).toContain(chain);
    }
  });

  it("a test cluster is named as such: a mainnet balance would be the wrong measurement", async () => {
    const out = await handleBalance({
      address: SOL_OWNER,
      chain: "solana-devnet",
      token: "DThEeRe6uhj2eT8SLrjiLexUiuxrggysA4zCuHE2sUFb",
    });
    expectUnmeasured(out, "UNSUPPORTED_CHAIN");
    expect(String(out.reason)).toContain("solana devnet");
    expect(String(out.reason)).toContain("mainnet only");
    const btc = await handleBalance({ address: BTC, chain: "bitcoin-testnet" });
    expectUnmeasured(btc, "UNSUPPORTED_CHAIN");
    expect(String(btc.reason)).toContain("bitcoin testnet");
  });

  it("a missing field is answered with the field and the accepted names", async () => {
    const out = await handleBalance({ chain: "ethereum" });
    expectUnmeasured(out, "MISSING_PARAM");
    expect(out.missing_field).toBe("address");
    expect(out.accepted_names).toEqual(["address"]);
  });

  it("a missing chain is still MISSING_PARAM for a shape that is genuinely ambiguous (ENS, non-EVM, short hex)", async () => {
    for (const address of ["vitalik.eth", SOL_OWNER, BTC, "0x1234"]) {
      const out = await handleBalance({ address });
      expectUnmeasured(out, "MISSING_PARAM");
      expect(out.missing_field).toBe("chain");
      expect(out.chain_defaulted).toBeUndefined();
    }
  });

  it("an address it cannot read is answered with the accepted forms, not refused", async () => {
    for (const address of ["0x1234", "not an address", "0x" + "zz".repeat(20), SOL_OWNER]) {
      const out = await handleBalance({ address, chain: "ethereum" });
      expectUnmeasured(out, "INVALID_ADDRESS");
      expect(String(out.reason)).toContain("0x-prefixed 40-hex-character address or an ENS name");
    }
  });

  it("two named chains that disagree are answered, never silently resolved to one", async () => {
    const out = await handleBalance({ address: `${EVM} on base`, chain: "ethereum" });
    expectUnmeasured(out, "CHAIN_MISMATCH");
    expect(String(out.reason)).toContain("base");
    expect(String(out.reason)).toContain("ethereum");
  });

  it("a token it does not read on a served chain is answered with the accepted symbols", async () => {
    const out = await handleBalance({ address: ZERO, chain: "gnosis", token: "SHIB" });
    expectUnmeasured(out, "UNSUPPORTED_TOKEN");
    expect(String(out.reason)).toContain("SHIB");
    expect(String(out.reason)).toContain("WXDAI");
  });

  it("a token it does not read on bitcoin is answered", async () => {
    const out = await handleBalance({ address: BTC, chain: "bitcoin", token: "ETH" });
    expectUnmeasured(out, "UNSUPPORTED_TOKEN");
    expect(String(out.reason)).toContain("ETH");
  });
});
