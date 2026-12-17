import { afterEach, describe, expect, it, vi } from "vitest";
import { recordCallerAbort } from "../src/core/requestMetrics";

afterEach(() => vi.restoreAllMocks());

function capture(): { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { /* ignore */ }
  });
  return { lines };
}
const aborts = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "caller_abort");

describe("caller-abort records", () => {
  it("an aborted request produces one record naming its route, elapsed time and phase", () => {
    const { lines } = capture();
    recordCallerAbort({}, "/v1/tvl", 9916.44, false, false);
    const rows = aborts(lines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "caller_abort", intent: "TVL_LOOKUP_GENERAL", path: "/v1/tvl", elapsed_ms: 9916.4, phase: "in_handler" });
  });

  it("a request that is closed twice still produces exactly one record", () => {
    const { lines } = capture();
    const request = {};
    recordCallerAbort(request, "/v1/weather-check", 4500, false, false);
    recordCallerAbort(request, "/v1/weather-check", 4600, false, false);
    expect(aborts(lines)).toHaveLength(1);
  });

  it("a response we actually delivered produces no record at all", () => {
    const { lines } = capture();
    recordCallerAbort({}, "/v1/tvl", 300, true, false);
    expect(aborts(lines)).toHaveLength(0);
  });

  it("the phase is the one the server could see: nothing matched, handler running, or reply on the wire", () => {
    const { lines } = capture();
    recordCallerAbort({}, undefined, 12, false, false);
    recordCallerAbort({}, "/v1/tvl", 1200, false, false);
    recordCallerAbort({}, "/v1/tvl", 8000, false, true);
    expect(aborts(lines).map((r) => r.phase)).toEqual(["before_handler", "in_handler", "sending"]);
    expect(aborts(lines)[0].path).toBe("unmapped");
  });
});
