// Reviewer 2: the guard's applicability filter and the null were decided by different conditions, so the fix was
// IP-shaped. These three cases pin that incompleteness is judged only by the feeds that screen this indicator type.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/threat-guard-app-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleThreatIndicator, resetThreatIntelCacheForTests } from "../src/handlers/threatIntel";

const TFX = join(__dirname, "fixtures/threat-indicator");
const BODIES: Record<string, string> = {
  "spamhaus.org": readFileSync(join(TFX, "spamhaus-drop.txt"), "utf8"),
  "emergingthreats.net": readFileSync(join(TFX, "et-compromised.txt"), "utf8"),
  "blocklist.de": readFileSync(join(TFX, "blocklistde.txt"), "utf8"),
  "stamparm": readFileSync(join(TFX, "ipsum.txt"), "utf8"),
  "Phishing.Database": readFileSync(join(TFX, "phishing-db.txt"), "utf8"),
  "hagezi": readFileSync(join(TFX, "hagezi-tif.txt"), "utf8"),
  "openphish": readFileSync(join(TFX, "openphish.txt"), "utf8"),
};
function stub(feedDown: string[]): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    for (const key of Object.keys(BODIES)) {
      if (u.includes(key)) {
        if (feedDown.includes(key)) throw new Error("feed outage");
        return new Response(BODIES[key], { status: 200 });
      }
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}
beforeEach(() => resetThreatIntelCacheForTests({})); // zero floors: tiny real excerpts

describe("threat guard judges incompleteness by applicable feeds", () => {
  it("an IP with an IP-applicable feed down is a partial negative at 0.2", async () => {
    stub(["spamhaus.org"]);
    const out: any = await handleThreatIndicator({ indicator: "8.8.8.8" });
    expect(out.malicious).toBeNull();
    expect(out.verdict).toBe("partial_feeds");
    expect(out.confidence).toBe(0.2);
  });

  it("a domain with a domain-applicable feed down serves a partial negative, not a 502", async () => {
    stub(["hagezi"]);
    const out: any = await handleThreatIndicator({ indicator: "example.com" });
    expect(out.malicious).toBeNull();
    expect(out.verdict).toBe("partial_feeds");
    expect(out.confidence).toBe(0.2);
  });

  it("a domain with only an IP-only feed down stays a measured false", async () => {
    stub(["spamhaus.org"]);
    const out: any = await handleThreatIndicator({ indicator: "example.com" });
    expect(out.malicious).toBe(false);
    expect(out.verdict).toBe("verified");
    expect(out.confidence).toBe(0.9);
  });
});
