import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/crypto-price-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleCryptoPrice, normalizeSymbol } from "../src/handlers/cryptoPrice";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real Coinbase spot bodies, retrieved 2026-11-23.
const eth = readFileSync(join(__dirname, "fixtures/crypto-price/coinbase-eth-spot.json"), "utf8");
const unlisted = readFileSync(join(__dirname, "fixtures/crypto-price/coinbase-unlisted.json"), "utf8");
function stub(body: string | "ERR" = eth, status = 200): void {
  vi.stubGlobal("fetch", async () => {
    if (body === "ERR") throw new Error("test outage");
    return new Response(body, { status });
  });
}
describe("CRYPTO_PRICE_USD", () => {
  it("answers every symbol it cannot read, and reads the pair spellings", async () => {
    expect(await handleCryptoPrice({})).toMatchObject({ measured: false, reason_code: "MISSING_SYMBOL", price_usd: null });
    for (const bad of ["x", "not a symbol at all", "!!"]) {
      expect((await handleCryptoPrice({ symbol: bad })).reason_code).toBe("UNREADABLE_SYMBOL");
    }
    stub();
    for (const good of ["ETH-USD", "eth/usd", "$ETH", " ETH "]) {
      expect((await handleCryptoPrice({ symbol: good })).price_usd).toBe(1710.305);
    }
  });
  it("serves the real spot quote, honestly scoped to one named exchange", async () => {
    stub();
    const result = await handleCryptoPrice({ symbol: "eth" });
    expect(typeof result.checked_at).toBe("string"); // Brief 15 control: intents that do not opt out keep checked_at
    expect(result.symbol).toBe("ETH");
    expect(result.price_usd).toBe(1710.305);
    const ans = String(result.answer);
    expect(ans).toContain("Coinbase");
    expect(ans).toContain("not an index or VWAP");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("CRYPTO_PRICE_USD");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
  });
  it("an unlisted symbol is answered, not refused: a 200 that says no price was measured", async () => {
    stub(unlisted, 404);
    // A 422 counts to the node as an empty answer, and unresponsiveness is the disqualification rule. The
    // answer must still be unmistakably "could not measure", never a price and never a zero.
    const body = await handleCryptoPrice({ symbol: "ZZQ" });
    expect(body.reason_code).toBe("SYMBOL_NOT_LISTED");
    expect(body.measured).toBe(false);
    expect(body.found).toBe(false);
    expect(body.price_usd).toBeNull();
    expect(body.confidence).toBe(0);
    expect(body.verdict).toBe("unverified");
    expect(String(body.answer)).toContain("because nothing was measured");
    expect(String(body.answer)).toContain("not because the asset is worthless");
    expect(body.receipt).toMatchObject({ intent: "CRYPTO_PRICE_USD" });
    expect(body.receipt_stored).toBe(true);
    // The cross-check is only read once the certified source returns a price, and the label says so
    // rather than claiming the cross-check was unavailable while Kraken may well have answered.
    expect(body.crosscheck_status).toBe("not_used");
    expect(String(body.answer)).toContain("cross-check was not consulted");
  });
  it("an outage answers with nothing measured", async () => {
    stub("ERR");
    expect(await handleCryptoPrice({ symbol: "ETH" })).toMatchObject({ measured: false, reason_code: "PRICE_SOURCES_UNAVAILABLE", price_usd: null });
  });
  it("GET /v1/crypto-price is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/crypto-price" })).toBe(true);
    stub();
    const res = await app.inject({ method: "GET", url: "/v1/crypto-price?symbol=ETH" });
    expect(res.statusCode).toBe(200);
    expect(res.json().price_usd).toBe(1710.305);
    await app.close();
  });
});
