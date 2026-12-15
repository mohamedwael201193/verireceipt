// Neither TVL log line may carry the caller's text (2026-12-15, restored).
//
// WHY BOTH LINES: a fix applied only to the completion line turns the two red tests green while the leak keeps running on
// every /v1/tvl request, because the arrival line is a separate spread. This test drives the recorder directly for the
// arrival line and the completion line in one place, so a future "exception" cannot be added to either one silently.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordRequestArrival, recordRequestCompletion } from "../src/core/requestMetrics";

const SECRET = "Secret-Protocol-Zq31337 Polygon";
let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "info").mockImplementation((m: unknown) => { lines.push(String(m)); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("the caller's protocol string stays out of every TVL log line", () => {
  it("is absent from the arrival line and the completion line alike", () => {
    recordRequestArrival("/v1/tvl", { protocol: SECRET });
    recordRequestCompletion("/v1/tvl", 200, 12, { query: { protocol: SECRET }, receiptId: "rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY" });
    const joined = lines.join("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(joined).not.toContain("Secret");
    expect(joined).not.toContain("Zq31337");
    // And the lines are still useful: the arrival line records that a TVL ask arrived, the completion line the status.
    const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.some((r) => r.event === "request_start")).toBe(true);
    expect(rows.some((r) => r.event === "request_complete")).toBe(true);
  });
  it("holds for a refusal as well as an answer", () => {
    recordRequestArrival("/v1/tvl", { protocol: SECRET });
    recordRequestCompletion("/v1/tvl", 422, 9, { query: { protocol: SECRET }, errorCode: "PROTOCOL_NOT_FOUND" });
    expect(lines.join("\n")).not.toContain("Secret");
  });
});
