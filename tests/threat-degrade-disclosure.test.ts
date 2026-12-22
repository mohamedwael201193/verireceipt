// DEGRADE WITH DISCLOSURE (22 Dec 2026, parent ruling).
//
// A refusal is a certain zero and a disclosed degraded answer is a possible score, so none of the three gate branches
// refuses any more: more than one feed unavailable, fewer than two applicable feeds, and the default no-hit case all
// degrade. What must not happen is that a degraded answer collapses into a clean verdict by omission, so every case
// here asserts three things together - the answer is served, the disclosure is IN THE SENTENCE, and the verdict word
// does not read as clean or safe.
//
// The one refusal that survives is the degenerate case: a shape with NO applicable feed read at all, where there is no
// screening to report and a 5xx is the truthful answer.
import { afterAll, afterEach, beforeEach, it, expect, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/threat-degrade-");
process.env.SQLITE_PATH = join(scratch, "r.sqlite");
import {
  handleThreatIndicator, resetThreatIntelCacheForTests, loadFeedView, threatCoverage, coverageClause,
} from "../src/handlers/threatIntel";
import { handleUrlSafe } from "../src/handlers/urlSafe";
import { handleUrlScan } from "../src/handlers/urlScan";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => resetThreatIntelCacheForTests({}));

const fx = join(__dirname, "fixtures/threat-indicator");
const bodies: Record<string, string> = Object.fromEntries(Object.entries({
  "spamhaus.org": "spamhaus-drop.txt", "emergingthreats.net": "et-compromised.txt", "blocklist.de": "blocklistde.txt",
  "stamparm": "ipsum.txt", "Phishing.Database": "phishing-db.txt", "hagezi": "hagezi-tif.txt", "openphish": "openphish.txt",
}).map(([k, f]) => [k, readFileSync(join(fx, f), "utf8")]));

function stub(down: string[] = []) {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const key = Object.keys(bodies).find((k) => String(url).includes(k));
    if (!key) throw new Error("not a feed");
    if (down.includes(key)) throw new Error("synthetic outage");
    return new Response(bodies[key], { status: 200 });
  });
}

/** No degraded answer may contain a verdict word that reads as clean. */
function assertNoCleanWord(answer: string) {
  expect(answer).not.toContain("appears safe to visit");
  expect(answer).not.toContain("Safe (blocklist sense)");
  expect(answer).not.toMatch(/\bis clean\b/i);
  expect(answer).not.toMatch(/\bis safe to visit\b/i);
}

it("one applicable feed left is named, and a miss on it is not evidence of safety", async () => {
  // A domain ask with two of its three applicable feeds down: the answer must name both and say what it rests on.
  stub(["Phishing.Database", "openphish"]);
  const view = await loadFeedView();
  const cov = threatCoverage(view, "https://example.com/", "url");
  // The input's own shape first: two applicable feeds really are missing, and exactly one was read.
  expect(cov.missingApplicable).toHaveLength(2);
  expect(cov.applicable).toHaveLength(1);
  expect(cov.degraded).toBe(true);
  const clause = coverageClause(cov);
  expect(clause).toContain("Phishing.Database ACTIVE domains");
  expect(clause).toContain("OpenPhish community feed");
  expect(clause).toContain("rests on the 1 applicable feed that was read");

  const safe = await handleUrlSafe({ url: "https://example.com/" });
  expect(safe.url_check).toEqual({ verdict: "Unknown" });
  expect(String(safe.answer)).toContain("Phishing.Database ACTIVE domains");
  expect(String(safe.answer)).toContain("cannot be determined");
  assertNoCleanWord(String(safe.answer));

  const scan = await handleUrlScan({ url: "https://example.com/" });
  expect(scan.safe).toBeNull();
  assertNoCleanWord(String(scan.answer));
});

it("with nothing missing but only one applicable feed read, the sentence says the claim rests on that one feed", async () => {
  stub();
  const view = await loadFeedView();
  // A domain-only view: the shape this branch exists for, where the config itself is thin rather than a feed failing.
  const thin = { ...view, states: view.states.filter((s) => s.feed.kind === "domain"), unavailable: [] };
  const cov = threatCoverage(thin, "https://example.com/", "url");
  expect(cov.unavailable).toHaveLength(0);
  expect(cov.applicable).toHaveLength(1);
  expect(cov.single).toBe(true);
  expect(cov.degraded).toBe(true);
  const clause = coverageClause(cov);
  expect(clause).toContain("Phishing.Database ACTIVE domains");
  expect(clause).toContain("single applicable feed");
  expect(clause).toContain("not evidence of safety");
});

it("the three routes serve the disclosure in the sentence, and none of them serves a clean verdict word", async () => {
  stub(["blocklist.de"]);
  const t = await handleThreatIndicator({ indicator: "8.8.8.8" });
  const scan = await handleUrlScan({ url: "https://example.com/" });
  const safe = await handleUrlSafe({ url: "https://example.com/" });
  for (const body of [t, scan, safe]) {
    expect(body.screening_complete).toBe(false);
    expect(String(body.answer)).toContain("blocklist.de");
    assertNoCleanWord(String(body.answer));
  }
  expect(t.answer).toContain("screening was INCOMPLETE");
  expect(scan.url_check).toEqual({ verdict: "Unknown" });
  expect(safe.url_check).toEqual({ verdict: "Unknown" });
});

it("zero applicable feeds is the one refusal left, and it is the documented code", async () => {
  // Every domain/wildcard/url feed is down; the IP feeds are up, so the loader has a partial view and must not refuse
  // on its own. The refusal belongs to the shape that has nothing to screen against.
  stub(["Phishing.Database", "hagezi", "openphish"]);
  const view = await loadFeedView();
  expect(view.states.length).toBe(4);
  expect(threatCoverage(view, "https://example.com/", "url").applicable).toHaveLength(0);
  await expect(handleUrlSafe({ url: "https://example.com/" })).rejects.toMatchObject({ status: 502, code: "THREAT_FEED_DEGRADED" });
  await expect(handleUrlScan({ url: "https://example.com/" })).rejects.toMatchObject({ status: 502, code: "THREAT_FEED_DEGRADED" });
  // An IP ask in the same process still answers: the refusal is per shape, not per process. It is still marked
  // incomplete and still names the missing feeds - the ruling is that a feed which was missing keeps the verdict word
  // from reading as clean, whatever shape the ask has.
  const ip = await handleThreatIndicator({ indicator: "8.8.8.8" });
  expect(ip.malicious).toBe(false);
  expect(ip.screening_complete).toBe(false);
  expect(String(ip.answer)).toContain("Phishing.Database ACTIVE domains");
  assertNoCleanWord(String(ip.answer));
});
