import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/url-scan-len-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
vi.mock("../src/handlers/urlProbe", () => ({ probeUrlHeaders: vi.fn(async () => ({ kind: "test-disabled header probe", stop: "probe-unavailable", hops: [] })) }));
import { handleUrlScan, urlEcho } from "../src/handlers/urlScan";
import { resetUrlStructureForTests } from "../src/handlers/urlStructure";
import { resetThreatIntelCacheForTests } from "../src/handlers/threatIntel";

const FX = join(__dirname, "fixtures/threat-indicator");
const BODIES: Record<string, string> = {
  "spamhaus.org": readFileSync(join(FX, "spamhaus-drop.txt"), "utf8"),
  "emergingthreats.net": readFileSync(join(FX, "et-compromised.txt"), "utf8"),
  "blocklist.de": readFileSync(join(FX, "blocklistde.txt"), "utf8"),
  "stamparm": readFileSync(join(FX, "ipsum.txt"), "utf8"),
  "Phishing.Database": readFileSync(join(FX, "phishing-db.txt"), "utf8"),
  "hagezi": readFileSync(join(FX, "hagezi-tif.txt"), "utf8"),
  "openphish": readFileSync(join(FX, "openphish.txt"), "utf8"),
};
function stub(): void {
  resetThreatIntelCacheForTests({}); resetUrlStructureForTests(); // zero floors: tiny real excerpts
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    if (u.startsWith("https://rdap.org/domain/")) {
      return new Response(JSON.stringify({ objectClassName: "domain", events: [{ eventAction: "registration", eventDate: new Date(Date.now() - 4000 * 86400000).toISOString() }] }), { status: 200 });
    }
    const key = Object.keys(BODIES).find((k) => u.includes(k));
    if (key) return new Response(BODIES[key], { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe("URL_SCAN_VERDICT length and echo", () => {
  it("answers a target past the length limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const over = "https://example.com/" + "a".repeat(2100);
    const r: any = await handleUrlScan({ url: over });
    expect(over.length).toBe(2120);
    expect(r.reason_code).toBe("INVALID_URL");
    expect(r.url).toBeNull();
    expect(r.url_length).toBe(2120);
    expect(r.url_limit).toBe(2048);
    expect(r.safe).toBeNull();
    expect(r.url_check.verdict).toBe("Unknown");
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(r.receipt.quorum_votes).toBeNull();
    expect(String(r.answer)).toContain("at most 2048 characters");
    expect(String(r.answer)).toContain("a shortened target is a different host");
    expect(String(r.answer)).toContain("not a safety result about the target");
    expect(JSON.stringify(r)).not.toContain("aaaaaaaaaa");
    expect(f).not.toHaveBeenCalled();
  });
  it("fires on a target one character past the limit: the boundary is exact", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const at = "https://example.com/" + "a".repeat(2029); // 2049 characters
    expect(at.length).toBe(2049);
    const r: any = await handleUrlScan({ url: at });
    expect(r.reason_code).toBe("INVALID_URL");
    expect(r.url_length).toBe(2049);
  });
  it("does not take this branch at the limit", async () => {
    stub();
    const at = "https://example.com/" + "a".repeat(2028); // 2048 characters
    expect(at.length).toBe(2048);
    let out: any = null; let err: any = null;
    try { out = await handleUrlScan({ url: at }); } catch (error) { err = error; }
    expect(out?.reason_code).not.toBe("INVALID_URL");
    expect(String(err?.code ?? "")).not.toBe("INVALID_URL");
  });
  it("a target carrying script text is screened as written but never repeated back", async () => {
    stub();
    const hostile = "https://example.com/<script>alert(1)</script>";
    const r: any = await handleUrlScan({ url: hostile });
    expect(r.reason_code).toBeUndefined();
    expect(r.url).toBe("an unrecognised url");
    expect(String(r.answer)).not.toContain("<script>");
    expect(JSON.stringify(r)).not.toContain("alert(1)");
  });
  it("percent-encoding is preserved as written, not decoded for display", async () => {
    stub();
    const encoded = "https://example.com/%3Cscript%3E";
    const r: any = await handleUrlScan({ url: encoded });
    expect(r.reason_code).toBeUndefined();
    expect(r.url).toBe(encoded);
    expect(urlEcho(encoded)).toBe(encoded);
  });
  it("the echo gate holds both bounds", () => {
    expect(urlEcho("a".repeat(2048))).toBe("a".repeat(2048));
    expect(urlEcho("a".repeat(2049))).toBe("an unrecognised url");
    expect(urlEcho("https://example.com/path?q=1&r=2#f")).toBe("https://example.com/path?q=1&r=2#f");
    expect(urlEcho("https://example.com/\u202e")).toBe("an unrecognised url");
  });
});
