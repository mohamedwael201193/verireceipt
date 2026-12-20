// 2026-12-20: /search/pools is a RANKED SEARCH, not an exact address lookup, so a real pool the page does not surface
// refused exactly like a wallet address - a hard 422 on the intent where we are rank 1. The fallback is the
// address-keyed reads the 429 rescue already uses, and the exact-match test is unchanged.
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";
const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const TRADES = fx("eth_0xa43fe16908251ee70ef74718545e4fe6c5ccec9f.json").replace(/"eth_0xa43fe16908251ee70ef74718545e4fe6c5ccec9f/g, `"eth_${POOL}`);
afterEach(() => { vi.restoreAllMocks(); setWashFetchForTests(null); });

it("a pool the search page does not surface is read by address instead of refused", async () => {
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });          // the ranked page misses it
    if (url.endsWith(`/pools/${POOL}/trades`)) return TRADES;                        // the address-keyed read finds it
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: POOL });
  expect(urls[0]).toContain("/search/pools");
  expect(urls.some((u) => u.endsWith(`/pools/${POOL}/trades`))).toBe(true);
  expect(r.verdict).toBeDefined();
  expect(r.wash_volume_pct).toBeGreaterThanOrEqual(0);
});

it("a genuine non-pool still refuses, because the fallback found no exact match", async () => {
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const error: any = await handleWashTrading({ subject: POOL }).catch((e) => e);
  expect(error.code).toBe("SUBJECT_NOT_A_POOL_OR_TOKEN");
  expect(urls.some((u) => u.endsWith(`/pools/${POOL}/trades`))).toBe(true); // the fallback was tried before refusing
});

it("a token whose pools the search misses is still accepted only on an exact token-id match", async () => {
  const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const urls: string[] = [];
  setWashFetchForTests(async (url) => {
    urls.push(url);
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    if (url.endsWith(`/tokens/${TOKEN}/pools`)) return fx("eth_tokens_0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.json");
    if (url.endsWith("/trades")) return TRADES;
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const r: any = await handleWashTrading({ subject: TOKEN }).catch((e) => e);
  expect(r.code).toBeUndefined();
  expect(r.verdict).toBeDefined();
});

it("a fallback page that does not match the subject exactly is refused, not used", async () => {
  // The exact-match test is the whole safety of this fallback: a pool about a different token must never answer.
  // The trades read is stubbed to 404 for this address, so the only thing the fallback can find is a token page that
  // is about some other token - which must not be used.
  const OTHER = "0x1111111111111111111111111111111111111111";
  setWashFetchForTests(async (url) => {
    if (url.includes("/search/pools")) return JSON.stringify({ data: [] });
    if (url.endsWith(`/tokens/${OTHER}/pools`)) return fx("eth_tokens_0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.json");
    throw Object.assign(new Error("404"), { status: 404 });
  });
  const error: any = await handleWashTrading({ subject: OTHER }).catch((e) => e);
  expect(error.code).toBe("SUBJECT_NOT_A_POOL_OR_TOKEN");
});
