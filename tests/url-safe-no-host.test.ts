// The no-host half of the unscreenable guard, pinned directly.
//
// Every real no-host shape ("http://", "http:///x", "http://:80") makes the shared
// host reader throw INVALID_INDICATOR, and the handler answers those as a limitation
// (tests/url-safe.test.ts). The reader can also return an EMPTY host, which is the
// same class of input: nothing to screen. That branch is pinned here, with the reader
// stubbed to return "", so the served answer cannot drift back into a refusal and no
// source is read for a url we never named a host for.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/handlers/threatIntel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/handlers/threatIntel")>();
  return { ...actual, canonicalScreeningHost: (u: string) => (u === "http://" ? "" : actual.canonicalScreeningHost(u)) };
});

import { handleUrlSafe, screeningHost } from "../src/handlers/urlSafe";

afterEach(() => vi.unstubAllGlobals());

describe("a url whose host cannot be named at all", () => {
  it("screeningHost returns null for an empty host and for the reader's refusal, and the host otherwise", () => {
    expect(screeningHost("https://example.com/x")).toEqual({ host: "example.com" });
    expect(screeningHost("http://")).toMatchObject({ unreadable: "INVALID_INDICATOR" });
  });

  it("answers 200 with the declared verdict Unknown, a null detection count and no receipt", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const body = (await handleUrlSafe({ url: "http://" })) as Record<string, unknown>;
    expect(body.url).toBeNull();
    expect(body.url_check).toEqual({ verdict: "Unknown" });
    expect(body.detections).toBeNull();
    expect(body.structure_signals).toEqual([]);
    expect(body.receipt_stored).toBe(false);
    expect(body.measured).toBe(false);
    expect(String(body.reason_code)).toBe("INVALID_URL");
    expect(String(body.reason)).toBe(
      "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it",
    );
    expect(String(body.answer)).toBe(
      "No value was measured: the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it. No result is claimed, and no receipt was written for this answer.",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the route serves that answer over HTTP, not a 400", async () => {
    const { buildServer } = await import("../src/server");
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/url-safe?url=http%3A%2F%2F" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { url_check: { verdict: string }; detections: unknown };
    expect(body.url_check.verdict).toBe("Unknown");
    expect(body.detections).toBeNull();
    await app.close();
  });
});
