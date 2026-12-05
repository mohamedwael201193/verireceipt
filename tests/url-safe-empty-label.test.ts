// The empty-label half of the unscreenable class, taken as a class rather than as two examples.
//
// "http://a../" and "http://example..com/" carry a dot, so they passed every earlier guard, reached loadFeedView -
// which downloads the blocklist feeds - and were only then refused by the shared reader's domain validation with a
// 400 UNSUPPORTED_INDICATOR_TYPE. A 4xx on a shape a caller sends is no answer at all, and the epoch board shows
// that code more often than any other. The guard now decides before any source is read, so the assertion that
// matters is the throwing fetch stub: if the guard is ever moved back below loadFeedView, these cases fail on the
// stub rather than on a count, which is exactly the regression we want caught.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleUrlSafe, isScreenableHost } from "../src/handlers/urlSafe";

afterEach(() => vi.unstubAllGlobals());

/** A fetch that throws if anything touches it: an unscreenable host must not read a source at all. */
function throwingFetch(): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.reject(new Error("no source may be read for an unscreenable host")));
  vi.stubGlobal("fetch", spy);
  return spy;
}

const UNSCREENABLE: Array<[string, string]> = [
  // [url, the reason code it answers with] - every one of them is an answered limitation, and which layer names the
  // string is the only difference. "example.123" is refused by the URL reader before the host guard sees it, because
  // a numeric top-level label is not a name; the rest reach the guard.
  ["http://a../", "UNSUPPORTED_INDICATOR_TYPE"],
  ["http://example..com/", "UNSUPPORTED_INDICATOR_TYPE"],
  ["http://.example.com/", "UNSUPPORTED_INDICATOR_TYPE"],
  ["http://a-.com/", "UNSUPPORTED_INDICATOR_TYPE"],
  ["http://-a.com/", "UNSUPPORTED_INDICATOR_TYPE"],
  ["http://example.123/", "INVALID_URL"],
  [`http://${"a".repeat(64)}.com/`, "UNSUPPORTED_INDICATOR_TYPE"],
  [`http://${"a.".repeat(130)}com/`, "UNSUPPORTED_INDICATOR_TYPE"],
];

describe("a host that carries a dot but is not a well-formed name", () => {
  it("is not screenable, and the predicate says so for every form of the class", () => {
    expect(isScreenableHost("a..")).toBe(false);
    expect(isScreenableHost("example..com")).toBe(false);
    expect(isScreenableHost(".example.com")).toBe(false);
    expect(isScreenableHost("a-.com")).toBe(false);
    expect(isScreenableHost("-a.com")).toBe(false);
    expect(isScreenableHost("example.123")).toBe(false);
    expect(isScreenableHost(`${"a".repeat(64)}.com`)).toBe(false);
    expect(isScreenableHost(`${"a.".repeat(130)}com`)).toBe(false);
    expect(isScreenableHost("localhost")).toBe(false);
  });

  it("still says yes to every host we can actually screen, so the guard is not too wide", () => {
    expect(isScreenableHost("example.com")).toBe(true);
    expect(isScreenableHost("sub.domain.co.uk")).toBe(true);
    expect(isScreenableHost("ex-ample.com")).toBe(true);
    expect(isScreenableHost("xn--80ak6aa92e.com")).toBe(true);
    expect(isScreenableHost("example.xn--p1ai")).toBe(true);
    expect(isScreenableHost("1.2.3.4")).toBe(true);
    expect(isScreenableHost(`${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.com`)).toBe(true);
    expect(isScreenableHost(`${"a".repeat(63)}.com`)).toBe(true);
  });

  it.each(UNSCREENABLE)("answers %s as a limitation (%s) with the declared verdict, no detection count and no source read", async (url, expectedCode) => {
    const fetchSpy = throwingFetch();
    const body = (await handleUrlSafe({ url })) as Record<string, unknown>;
    expect(body.url).toBeNull();
    expect(body.url_check).toEqual({ verdict: "Unknown" });
    expect(body.detections).toBeNull();
    expect(body.structure_signals).toEqual([]);
    expect(body.receipt_stored).toBe(false);
    expect(body.measured).toBe(false);
    expect(String(body.reason_code)).toBe(expectedCode);
    expect([
      "the url's host is neither a well-formed DNS domain nor an IPv4 address, so no blocklist verdict can be read for it",
      "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it",
    ]).toContain(String(body.reason));
    expect(String(body.answer)).toContain("No value was measured");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the route serves that answer over HTTP, not a 400", async () => {
    throwingFetch();
    const { buildServer } = await import("../src/server");
    const app = await buildServer();
    try {
      for (const url of ["http://a../", "http://example..com/"]) {
        const res = await app.inject({ method: "GET", url: `/v1/url-safe?url=${encodeURIComponent(url)}` });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { url_check: { verdict: string }; detections: unknown };
        expect(body.url_check.verdict).toBe("Unknown");
        expect(body.detections).toBeNull();
      }
    } finally {
      await app.close();
    }
  });

  it.each(["http://ex-ample.com/", "http://sub.domain.co.uk/", "http://xn--80ak6aa92e.com/", "http://1.2.3.4/"])(
    "a screenable host %s still reaches the feed path instead of being answered unscreenable",
    async (url) => {
      const fetchSpy = throwingFetch();
      // The feed read is what happens next; whether it succeeds is not this test's subject.
      await handleUrlSafe({ url }).catch(() => undefined);
      expect(fetchSpy).toHaveBeenCalled();
    },
  );
});
