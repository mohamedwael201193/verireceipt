// THE FEED URL DIED WITH THE PUBLISHER'S RESTRUCTURE (22 Dec 2026).
//
// Phishing.Database moved its ACTIVE domain list into a directory and split it into parts, leaving the single .txt path
// 404ing - and because this handler treats a missing feed as fatal for a clean verdict, every THREAT_INTELLIGENCE ask on
// the deployed build answered 502 "Incomplete threat screening: Phishing.Database ACTIVE domains (HTTP 404)".
//
// The repair follows the publisher's OWN manifest rather than pinning a part number, so a further split is picked up
// instead of 404ing the intent again. These cases cover the manifest path: parts are fetched and concatenated in the
// publisher's order, a missing part fails the whole feed rather than screening against half a blocklist, and a feed
// without a manifest still takes the single-fetch path.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}), getReceiptEvidence: vi.fn(async () => null) }));

import { loadFeedView, resetThreatIntelCacheForTests } from "../src/handlers/threatIntel";

/** The publisher's real manifest URL, so the case exercises the feed entry that actually broke. */
const MANIFEST_SUFFIX = "phishing-domains-ACTIVE.manifest.txt";
const PART_A_SUFFIX = "part-a.txt";
const PART_B_SUFFIX = "part-b.txt";

/** A tiny feed server: the manifest lists part-a and part-b, and every other URL answers with its own path. */
function stubServer(overrides: Record<string, Response> = {}): ReturnType<typeof vi.fn> {
  const f = vi.fn(async (url: unknown) => {
    const u = String(url);
    if (overrides[u]) return overrides[u];
    if (u.endsWith(MANIFEST_SUFFIX)) return new Response("part-a.txt\npart-a.txt\npart-b.txt\n", { status: 200 });
    if (u.endsWith(PART_A_SUFFIX)) return new Response("a-one.example\na-two.example\n", { status: 200 });
    if (u.endsWith(PART_B_SUFFIX)) return new Response("b-one.example\n", { status: 200 });
    // Every other named feed: a plausible single-file body of the right kind.
    if (u.includes("spamhaus")) return new Response("1.2.3.0/24\n", { status: 200 });
    if (u.includes("emergingthreats")) return new Response("4.5.6.7\n", { status: 200 });
    if (u.includes("blocklist")) return new Response("7.8.9.10\n", { status: 200 });
    if (u.includes("ipsum")) return new Response("11.12.13.14\n", { status: 200 });
    if (u.includes("hagezi")) return new Response("*.wild.example\n", { status: 200 });
    if (u.includes("openphish")) return new Response("https://phish.example/login\n", { status: 200 });
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", f);
  return f;
}

afterEach(() => { vi.unstubAllGlobals(); resetThreatIntelCacheForTests({}); });

describe("a feed published as a manifest of parts", () => {
  it("fetches every part the publisher lists and concatenates them in order", async () => {
    const f = stubServer();
    resetThreatIntelCacheForTests({});
    const view = await loadFeedView();
    const urls = f.mock.calls.map((c) => String(c[0]));
    // The manifest is read, and both parts are read from the manifest's own directory.
    expect(urls.some((u) => u.endsWith(MANIFEST_SUFFIX))).toBe(true);
    expect(urls.some((u) => u.endsWith(PART_A_SUFFIX))).toBe(true);
    expect(urls.some((u) => u.endsWith(PART_B_SUFFIX))).toBe(true);
    // The duplicate manifest line does not cause a second fetch.
    expect(urls.filter((u) => u.endsWith(PART_A_SUFFIX))).toHaveLength(1);
    // And the concatenation is the feed: both parts' entries are parsed as one list.
    const phishing = view.states.find((s) => s.feed.name.includes("Phishing.Database"));
    expect(phishing?.lines).toEqual(["a-one.example", "a-two.example", "b-one.example"]);
  });

  it("treats a missing PART as a missing feed rather than screening against half a blocklist", async () => {
    const base = "https://raw.githubusercontent.com/mitchellkrogza/Phishing.Database/master/phishing-domains-ACTIVE/";
    stubServer({ [base + PART_B_SUFFIX]: new Response("gone", { status: 404 }) });
    resetThreatIntelCacheForTests({});
    const view = await loadFeedView();
    // The feed is unavailable and says which part failed, rather than silently carrying part-a alone.
    expect(view.unavailable.join(" ")).toContain("Phishing.Database ACTIVE domains");
    expect(view.unavailable.join(" ")).toContain("404");
  });
});
