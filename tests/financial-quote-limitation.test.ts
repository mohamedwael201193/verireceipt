// The price-source limitation is a claim about what happened, so these tests pin the claim itself:
// whether a request left the process, whether the source answered badly or was never reached, whether
// the search ran, and that a limitation we cannot store is still a 502 and never a served answer.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/financial-quote-limitation-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
const state = vi.hoisted(() => ({ failSave: false, saved: [] as { receipt: any; evidence: string }[] }));
vi.mock("../src/core/storage", async (original) => {
  const real: any = await (original as any)();
  return {
    ...real,
    saveReceipt: vi.fn(async (receipt: any, evidence: string) => {
      if (state.failSave) throw new Error("disk full");
      state.saved.push({ receipt, evidence });
    }),
  };
});
import { handleFinancialData } from "../src/handlers/financialData";
import { noteYahooRateLimit, resetEquityCacheForTests } from "../src/handlers/equityQuoteCache";
import { resetSecFinancialCacheForTests } from "../src/handlers/secFinancialCache";

const tickers = readFileSync(join(__dirname, "fixtures/corporate-registry/company-tickers-excerpt.json"), "utf8");
const shares = readFileSync(join(__dirname, "fixtures/financial-data/sec-aapl-shares.json"), "utf8");
const chart = readFileSync(join(__dirname, "fixtures/financial-data/yahoo-chart-aapl.json"), "utf8");

beforeAll(() => { process.env.SEC_USER_AGENT = "VeriReceipt tests contact@example.com"; });
afterAll(() => { delete process.env.SEC_USER_AGENT; rmSync(scratch, { recursive: true, force: true }); });
afterEach(() => {
  state.failSave = false; state.saved = [];
  resetSecFinancialCacheForTests(); resetEquityCacheForTests(); vi.unstubAllGlobals();
});

/** SEC index and shares answer from fixtures; the price source does whatever this test needs. */
const stubFetch = (chartBehaviour: () => Promise<Response>) => vi.stubGlobal("fetch", async (input: unknown) => {
  const u = String(input);
  if (u.includes("finance/chart")) return chartBehaviour();
  if (u.includes("company_tickers")) return new Response(tickers);
  if (u.includes("companyconcept")) return new Response(shares);
  return new Response("", { status: 404 });
});

const lastEvidence = () => JSON.parse(state.saved[state.saved.length - 1].evidence);

describe("price-source limitation", () => {
  it("a transport failure records that a request was made, and never calls the asset unsupported", async () => {
    stubFetch(async () => { throw new TypeError("fetch failed"); });
    const out: any = await handleFinancialData({ asset: "AAPL" });
    expect(out).toMatchObject({ measured: false, reason_code: "quote_unavailable", verdict: "unverified", market_cap_usd: null, volume_24h_usd: null });
    expect(out.answer).toContain("did not give a usable price");
    expect(out.answer).toContain("not a statement that the asset is unsupported");
    const evidence = lastEvidence();
    expect(evidence.request_made).toBe(true);
    expect(evidence.upstream_status).toBeNull();
    // AAPL resolved from the SEC index, so no name-to-ticker search ran and the receipt must not claim one.
    expect(evidence.search_acquired).toBe(false);
    expect(evidence.search_acquired_at).toBeUndefined();
  });

  it("a cooldown that stops the request before it leaves records request_made false", async () => {
    stubFetch(async () => new Response(chart));
    // Change 1 holds the cooldown per observation key, so the block has to name the key the chart leg uses.
    noteYahooRateLimit("quote:AAPL", null);
    const out: any = await handleFinancialData({ asset: "AAPL" });
    expect(out).toMatchObject({ measured: false, reason_code: "quote_unavailable", verdict: "unverified" });
    expect(out.answer).toContain("was not contacted");
    expect(out.answer).toContain("no chart request was made");
    const evidence = lastEvidence();
    expect(evidence.request_made).toBe(false);
    expect(evidence.search_acquired).toBe(false);
  });

  it("an upstream coded error is a limitation that says the source answered badly", async () => {
    stubFetch(async () => new Response("upstream exploded", { status: 500 }));
    const out: any = await handleFinancialData({ asset: "AAPL" });
    expect(out).toMatchObject({ measured: false, reason_code: "quote_unavailable", verdict: "unverified" });
    expect(out.answer).toContain("answered HTTP 500");
    const evidence = lastEvidence();
    expect(evidence.request_made).toBe(true);
    expect(evidence.upstream_status).toBe(500);
  });

  it("a limitation whose receipt cannot be stored is a 502, never a served answer", async () => {
    stubFetch(async () => { throw new TypeError("fetch failed"); });
    state.failSave = true;
    await expect(handleFinancialData({ asset: "AAPL" })).rejects.toMatchObject({ status: 502, code: "RECEIPT_PERSIST_FAILED" });
  });
});
