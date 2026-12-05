import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/crypto-price-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); state.failSave = false; });

const state = vi.hoisted(() => ({ failSave: false }));
vi.mock("../src/core/storage", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    saveReceipt: async (r: unknown, e: string) => {
      if (state.failSave) throw new Error("disk full");
      return (actual.saveReceipt as (a: unknown, b: string) => Promise<void>)(r, e);
    },
  };
});
import { handleCryptoPrice, normalizeSymbol } from "../src/handlers/cryptoPrice";
import { buildServer } from "../src/server";

const eth = readFileSync(join(__dirname, "fixtures/crypto-price/coinbase-eth-spot.json"), "utf8");
const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { symbol: null, price_usd: null, quote_currency: "USD", as_of: null, crosscheck_status: "not_used", deviation_bps: null, price_method: "not_measured", measured: false, verdict: "unverified", confidence: 0, receipt_stored: false };

function serve(body = eth, status = 200): void {
  vi.stubGlobal("fetch", async () => new Response(body, { status }));
}

describe("CRYPTO_PRICE answers 200 with nothing measured", () => {
  it("no symbol at all", async () => {
    for (const q of [{}, { symbol: "" }, { symbol: "   " }]) {
      const out = await handleCryptoPrice(q as Record<string, string | undefined>);
      expect(out.answer).toBe(S("no symbol was supplied, so no price was measured; send a symbol such as BTC or ETH"));
      expect(out).toMatchObject({ ...NOTHING, reason_code: "MISSING_SYMBOL" });
    }
  });

  it("a symbol it cannot read", async () => {
    for (const bad of ["x", "not a symbol at all", "!!", "BTC USD EUR"]) {
      const out = await handleCryptoPrice({ symbol: bad });
      expect(out.answer).toBe(S("the symbol could not be read as a 2 to 12 character asset symbol, so no price was measured; send the base asset, for example BTC, and not a whole pair"));
      expect(out).toMatchObject({ ...NOTHING, reason_code: "UNREADABLE_SYMBOL" });
    }
  });

  it("a source that cannot be read", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("test outage"); });
    const out = await handleCryptoPrice({ symbol: "ETH" });
    expect(out.answer).toBe(S("the price source could not be read as an answer for this symbol within the time budget, so no price was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "PRICE_SOURCES_UNAVAILABLE" });
  });

  it("a source that answers for a different asset", async () => {
    const mismatched = JSON.parse(eth) as { data: { base: string } };
    mismatched.data.base = "BTC";
    serve(JSON.stringify(mismatched));
    const out = await handleCryptoPrice({ symbol: "ETH" });
    expect(out.reason_code).toBe("PRICE_SOURCES_UNAVAILABLE");
    expect(out.measured).toBe(false);
  });

  it("a quote outside the contract range", async () => {
    serve(JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "0.00001" } }));
    const out = await handleCryptoPrice({ symbol: "ETH" });
    expect(out.answer).toBe(S("the quoted price falls outside the contract range of 0.0001 to 10,000,000 USD, so nothing is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "OUT_OF_CONTRACT_RANGE" });
  });

  it("an answer that cannot be evidenced", async () => {
    state.failSave = true;
    serve();
    const out = await handleCryptoPrice({ symbol: "ETH" });
    expect(out.answer).toBe(S("the price could not be evidenced because the receipt could not be stored, so no result is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });

  it("an unexpected fault logs a closed label with no input and still answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile = { get symbol(): string { throw new TypeError("boom 4242424242424242"); } } as unknown as Record<string, string | undefined>;
    const out = await handleCryptoPrice(hostile);
    expect(out.answer).toBe(S("the price read could not be completed, so no price was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "PRICE_UNAVAILABLE" });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "crypto_price_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242|boom/);
    warn.mockRestore();
  });
});

describe("CRYPTO_PRICE reads the symbol spellings callers send", () => {
  it("a pair spelling is the base asset", async () => {
    serve();
    for (const good of ["ETH", "eth", " ETH ", "$ETH", "ETH-USD", "eth/usd", "ETH:USD", "ETH USD"]) {
      const out = await handleCryptoPrice({ symbol: good });
      expect(out.symbol).toBe("ETH");
      expect(out.price_usd).toBe(1710.305);
    }
  });

  it("normalizeSymbol pins the spellings it accepts", () => {
    expect(normalizeSymbol("btc")).toBe("BTC");
    expect(normalizeSymbol(" BTC ")).toBe("BTC");
    expect(normalizeSymbol("$BTC")).toBe("BTC");
    expect(normalizeSymbol("BTC-USD")).toBe("BTC");
    expect(normalizeSymbol("btc/usd")).toBe("BTC");
    expect(normalizeSymbol("BTC USD")).toBe("BTC");
    expect(normalizeSymbol("")).toBeUndefined();
    expect(normalizeSymbol(undefined)).toBeUndefined();
  });
});

describe("CRYPTO_PRICE over the wire", () => {
  it("GET /v1/crypto-price answers 200 for a symbol it cannot read", async () => {
    const app = buildServer();
    try {
      const bad = await app.inject({ url: "/v1/crypto-price?symbol=" + encodeURIComponent("not a symbol at all") });
      expect(bad.statusCode).toBe(200);
      expect((bad.json() as { reason_code: string }).reason_code).toBe("UNREADABLE_SYMBOL");
      serve();
      const ok = await app.inject({ url: "/v1/crypto-price?symbol=ETH-USD" });
      expect(ok.statusCode).toBe(200);
      expect((ok.json() as { symbol: string }).symbol).toBe("ETH");
    } finally {
      await app.close();
    }
  });
});

describe("CRYPTO_PRICE guards a pair it cannot read", () => {
  it("a run-together pair is not split into a base asset", async () => {
    expect(normalizeSymbol("BTCUSD")).toBe("BTCUSD");
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const out = await handleCryptoPrice({ symbol: "BTCUSD" });
    expect(out).toMatchObject({ measured: false, price_usd: null });
    expect(["PRICE_SOURCES_UNAVAILABLE", "UNREADABLE_SYMBOL"]).toContain(out.reason_code);
  });

  it("a pair quoted in another currency is not read as USD", async () => {
    expect(normalizeSymbol("BTC-EUR")).toBe("BTC-EUR");
    const out = await handleCryptoPrice({ symbol: "BTC-EUR" });
    expect(out.answer).toBe(S("the symbol could not be read as a 2 to 12 character asset symbol, so no price was measured; send the base asset, for example BTC, and not a whole pair"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "UNREADABLE_SYMBOL" });
  });
});
