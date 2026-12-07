import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
vi.mock("node:https", async importOriginal => ({ ...await importOriginal<typeof import("node:https")>(), request: vi.fn() }));
vi.mock("node:http", async importOriginal => ({ ...await importOriginal<typeof import("node:http")>(), request: vi.fn() }));
import { request as httpsRequest } from "node:https";
const scratch = mkdtempSync("/tmp/api-health-text-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetHealthReuseForTests(); __clearRateLimitsForTests(); __setLookupForTests(null); vi.clearAllMocks(); });
import { handleApiHealth, resetHealthReuseForTests, urlFromText } from "../src/handlers/apiHealth";
import { __setLookupForTests, __clearRateLimitsForTests } from "../src/handlers/ssrfGuard";
import { buildServer } from "../src/server";

type Lookup = typeof import("node:dns/promises").lookup;
function fakeDns(table: Record<string, string[] | null>): void {
  const fn = (async (host: string, opts?: unknown) => {
    const addrs = table[host];
    if (!addrs) throw new Error("ENOTFOUND");
    if (opts && (opts as { all?: boolean }).all) return addrs.map(a => ({ address: a, family: a.includes(":") ? 6 : 4 }));
    return { address: addrs[0], family: 4 };
  }) as unknown as Lookup;
  __setLookupForTests(fn);
}
function stubFetch(status: number): void {
  vi.mocked(httpsRequest).mockImplementation(((_url: unknown, _options: unknown, response: any) => {
    const request = new EventEmitter() as any;
    request.destroy = vi.fn();
    request.end = () => setTimeout(() => response({ statusCode: status, destroy: vi.fn() }), 5);
    return request;
  }) as any);
}

describe("API_HEALTH_CHECK_GENERAL: the URL written inside the question", () => {
  it.each([
    ["Is this API healthy? https://api.strikefinance.org/v2/l3/snapshot?symbol=ETH-USD", "https://api.strikefinance.org/v2/l3/snapshot?symbol=ETH-USD"],
    ["Check http://example.com/health.", "http://example.com/health"],
    ["https://example.com/a?b=1&c=2 is it up", "https://example.com/a?b=1&c=2"],
    // A parenthesised path is part of the URL and must not be cut at the "(".
    ["Is this page up? https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    // A ")" that closes the sentence, and not the URL, is still trimmed.
    ["Check https://example.com/health) before the call", "https://example.com/health"],
    ["See https://en.wikipedia.org/wiki/Foo_(bar)).", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    // A possessive directly after the URL is not part of it: the URL ends at the host, or at the path.
    ["Is https://example.com's TLS valid?", "https://example.com"],
    ["Check https://example.com/api's.", "https://example.com/api"],
  ])("reads %j as %j", (text, expected) => {
    expect(urlFromText(text)).toBe(expected);
  });

  it.each([
    ["Is this API healthy?", "a question with no URL in it"],
    ["", "empty text"],
    ["example.com", "a bare hostname, which is not a URL this check can read"],
  ])("reads no URL from %j (%s)", text => {
    expect(urlFromText(text)).toBeUndefined();
  });

  it("measures the URL found in the question text", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const out = await handleApiHealth({ query: "Is this API healthy? https://example.com/api" });
    expect(out.url).toBe("https://example.com/api");
    expect(out.healthy).toBe(true);
    expect(out.http_status).toBe(200);
  });

  it("measures a parenthesised URL whole, not a shortened prefix of it", async () => {
    fakeDns({ "en.wikipedia.org": ["93.184.216.34"] });
    stubFetch(200);
    const out = await handleApiHealth({ query: "Is this page up? https://en.wikipedia.org/wiki/Foo_(bar)" });
    expect(out.url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(out.healthy).toBe(true);
  });

  it("an explicit url still wins and is used exactly as given", async () => {
    fakeDns({ "example.com": ["93.184.216.34"] });
    stubFetch(200);
    const out = await handleApiHealth({ url: "https://example.com/explicit", query: "is https://example.com/other up?" });
    expect(out.url).toBe("https://example.com/explicit");
  });

  it("a question with no URL in it is still refused as a missing parameter", async () => {
    await expect(handleApiHealth({ query: "Is this API healthy?" }))
      .rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
  });

  it("GET /v1/api-health accepts the question text the node sends", async () => {
    const app = buildServer();
    try {
      fakeDns({ "example.com": ["93.184.216.34"] });
      stubFetch(200);
      const res = await app.inject({ method: "GET", url: "/v1/api-health?" + new URLSearchParams({ query: "Is this API healthy? https://example.com/api" }).toString() });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { url: string }).url).toBe("https://example.com/api");
    } finally { await app.close(); }
  });
});
