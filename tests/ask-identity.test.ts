import { afterEach, describe, expect, it, vi } from "vitest";
import { recordRequestCompletion, resetRequestMetricsForTests } from "../src/core/requestMetrics";

/** The completion line must be able to say who asked - a routed pool question and one of our own probes
 *  are otherwise indistinguishable, which is what made two diagnoses tonight undecidable. It must not
 *  carry anything that could be a secret or a request body. */
describe("ask identity on the completion line", () => {
  afterEach(() => { vi.restoreAllMocks(); resetRequestMetricsForTests(); });

  function capture(details: Record<string, unknown>): Record<string, unknown> {
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((line: unknown) => { lines.push(String(line)); });
    recordRequestCompletion("/v1/dns", 200, 12, { query: { name: "example.com", record_type: "A" }, ...details });
    const raw = lines.find((l) => l.includes("request_complete"));
    if (raw === undefined) throw new Error("no completion line");
    return JSON.parse(raw) as Record<string, unknown>;
  }

  it("records the request id, the caller and whether a payment header was present", () => {
    const line = capture({ requestId: "req-abc-1", caller: "telegraph-engine", paid: true });
    expect(line.request_id).toBe("req-abc-1");
    expect(line.caller).toBe("telegraph-engine");
    expect(line.paid).toBe(true);
  });

  it("says paid:false for a direct probe rather than omitting the field", () => {
    const line = capture({ requestId: "req-abc-2", paid: false });
    expect(line.paid).toBe(false);
    expect(line.request_id).toBe("req-abc-2");
    expect(line).not.toHaveProperty("caller");
  });

  it("drops a caller value that is not a short printable token, and never logs the query", () => {
    const line = capture({ requestId: "req-abc-3", caller: "has spaces and = signs in it", paid: true });
    expect(line).not.toHaveProperty("caller");
    expect(line).not.toHaveProperty("query");
    expect(JSON.stringify(line)).not.toContain("example.com");
  });
});
