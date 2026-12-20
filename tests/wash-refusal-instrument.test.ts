// 2026-12-20: the instrument, placed where the OUTCOME is produced, not where the failure is reported. A 422 counter
// cannot show that the fallback converts anything - every address-keyed read 404ing is what a wallet address produces
// AND what a pool on a network outside RESCUE_ORDER produces. So the line that matters is the success side.
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";
const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const TRADES = fx("eth_0xa43fe16908251ee70ef74718545e4fe6c5ccec9f.json").replace(/"eth_0xa43fe16908251ee70ef74718545e4fe6c5ccec9f/g, `"eth_${POOL}`);
const OTHER = "0x1111111111111111111111111111111111111111";
const lines = (spy: any, event: string) => spy.mock.calls.map((c: any[]) => String(c[0])).filter((s: string) => s.includes(`"${event}"`)).map((s: string) => JSON.parse(s));
afterEach(() => { vi.restoreAllMocks(); setWashFetchForTests(null); });

it("logs fallback_used with the network and the read that found the pool", async () => {
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: [{ id: "eth_" + OTHER, attributes: { address: OTHER } }] });
    if (url.endsWith(`/pools/${POOL}/trades`)) return TRADES;
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: POOL });
  expect(r.verdict).toBeDefined();
  const used = lines(spy, "wash_fallback_used");
  expect(used).toHaveLength(1);
  expect(used[0]).toMatchObject({ fallback_used: true, path: "search_miss", network: "eth", found_by: "trades", search_rows_returned: "1-5", intent: "WASH_TRADING_DETECTION_GENERAL" });
  expect(JSON.stringify(used[0])).not.toContain(POOL); // never the subject, in any field
});

it("logs fallback_used with found_by token_pools when the token page is what answered", async () => {
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    if (url.endsWith(`/tokens/${TOKEN}/pools`)) return fx("eth_tokens_0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.json");
    // the subject's own address is not a pool on this network, so the token page is what has to answer; the pool it
    // selects then reads trades normally
    if (url.includes("/trades") && !url.includes(`/pools/${TOKEN}/trades`)) return TRADES;
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: TOKEN }).catch((e) => e);
  expect(r.verdict).toBeDefined();
  const used = lines(spy, "wash_fallback_used");
  expect(used).toHaveLength(1);
  expect(used[0]).toMatchObject({ fallback_used: true, path: "search_miss", found_by: "token_pools", search_rows_returned: "0" });
  expect(JSON.stringify(used[0])).not.toContain(TOKEN);
});

it("the refusal line carries counts and status classes only, with the empty-page bucket", async () => {
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const error: any = await handleWashTrading({ subject: POOL }).catch((e) => e);
  expect(error.code).toBe("SUBJECT_NOT_A_POOL_OR_TOKEN");
  const ref = lines(spy, "wash_subject_refused");
  expect(ref).toHaveLength(1);
  expect(ref[0]).toMatchObject({
    intent: "WASH_TRADING_DETECTION_GENERAL",
    error_code: "SUBJECT_NOT_A_POOL_OR_TOKEN",
    networks_tried: 3,
    address_reads: 6,
    search_rows_returned: "0",
  });
  expect(ref[0].outcomes).toBe("eth:trades_404;eth:tokens_404;base:trades_404;base:tokens_404;bsc:trades_404;bsc:tokens_404");
  expect(typeof ref[0].latency_ms).toBe("number");
  // address_shaped was dropped: a non-address subject never reaches this line, so the field was a constant true.
  expect("address_shaped" in ref[0]).toBe(false);
  const raw = JSON.stringify(ref[0]);
  expect(raw).not.toContain(POOL);
  expect(raw).not.toContain(POOL.slice(0, 10));
  expect(lines(spy, "wash_fallback_used")).toHaveLength(0);
});

it("separates a page of rows that did not match from an empty page", async () => {
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: `eth_0x${String(i).repeat(40)}`, attributes: { address: `0x${String(i).repeat(40)}` } }));
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: rows });
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const error: any = await handleWashTrading({ subject: POOL }).catch((e) => e);
  expect(error.code).toBe("SUBJECT_NOT_A_POOL_OR_TOKEN");
  const ref = lines(spy, "wash_subject_refused");
  expect(ref[0].search_rows_returned).toBe("6+");
});

it("a 2xx that is not a data array is not accepted as a pool, so the refusal stands and no fallback is logged", async () => {
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    if (url.endsWith(`/pools/${POOL}/trades`)) return "not json at all";   // 2xx, and not a trade list
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const error: any = await handleWashTrading({ subject: POOL }).catch((e) => e);
  expect(error.code).toBe("SUBJECT_NOT_A_POOL_OR_TOKEN");
  expect(lines(spy, "wash_fallback_used")).toHaveLength(0);
  // it fell through to the token read for the same network rather than accepting the body as a pool
  expect(urls.some((u) => u.endsWith(`/tokens/${POOL}/pools`))).toBe(true);
  const ref = lines(spy, "wash_subject_refused");
  expect(ref[0].outcomes).toContain("eth:trades_non_404");
});

it("a non-address subject is answered before any address-keyed read, so neither line is written", async () => {
  // Measured, not assumed: a name is answered as inconclusive upstream of the pool resolution, so it never reaches the
  // refusal this instrument watches. The test pins that, so a future change that starts refusing names writes a line.
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: "some wallet label" }).catch((e) => e);
  expect(r.code).toBeUndefined();
  expect(r.verdict).toBe("inconclusive");
  expect(lines(spy, "wash_subject_refused")).toHaveLength(0);
  expect(lines(spy, "wash_fallback_used")).toHaveLength(0);
});

it("the 429 rescue writes the same event with path search_429, and says the search rows are n/a", async () => {
  // The other half of the counter: the rescue answers through the same address-keyed reads when the search is rate
  // limited. Without this line the counter covered one of the two places the fallback can answer.
  const spy = vi.spyOn(console, "info").mockImplementation(() => { });
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) throw Object.assign(new Error("429"), { status: 429 });
    if (url.endsWith(`/pools/${POOL}/trades`)) return TRADES;
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: POOL }).catch((e) => e);
  expect(r.code).toBeUndefined();
  const used = lines(spy, "wash_fallback_used");
  expect(used).toHaveLength(1);
  expect(used[0]).toMatchObject({ fallback_used: true, path: "search_429", network: "eth", found_by: "trades", search_rows_returned: "n/a" });
  expect(JSON.stringify(used[0])).not.toContain(POOL);
});
