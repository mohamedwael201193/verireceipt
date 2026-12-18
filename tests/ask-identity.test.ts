import { afterEach, describe, expect, it, vi } from "vitest";
import { recordRequestCompletion, resetRequestMetricsForTests } from "../src/core/requestMetrics";
import { chainAskClass, tvlAskClass } from "../src/handlers/tvl";

/** The completion line must be able to say who asked - a routed pool question and one of our own probes
 *  are otherwise indistinguishable, which is what made two diagnoses tonight undecidable. It must not
 *  carry anything that could be a secret or a request body. */
describe("ask identity on the completion line", () => {
  afterEach(() => { vi.restoreAllMocks(); resetRequestMetricsForTests(); });

  function capture(
    details: Record<string, unknown>,
    route = "/v1/dns",
    query: Record<string, unknown> = { name: "example.com", record_type: "A" },
  ): Record<string, unknown> {
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((line: unknown) => { lines.push(String(line)); });
    recordRequestCompletion(route, 200, 12, { query, ...details });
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

  /** TVL's chain path used to attach no answer_class at all, so a chain ask logged a receipt id and nothing else and
   *  the chain name survived only inside the receipt. These pin the line's side of that fix. */
  it("names the chain a chain ask resolved to", () => {
    const cls = chainAskClass("Hyperliquid L1", "Hyperliquid L1");
    const line = capture({ answerClass: cls }, "/v1/tvl", { protocol: "Hyperliquid L1" });
    expect(line.chain).toBe("Hyperliquid L1");
    expect(line.tvl_resolution).toBe("resolved");
    expect(line.ask_sha12).toBe(cls.tvl_ask_sha12);
    // A chain name is not a protocol slug and must never be published as one.
    expect(line).not.toHaveProperty("protocol");
  });

  it("logs the tracked protocol name a protocol ask resolved to", () => {
    const cls = tvlAskClass("Aave V3", "aave-v3", { tvl_resolution: "resolved" });
    const line = capture({ answerClass: cls }, "/v1/tvl", { protocol: "Aave V3" });
    expect(line.protocol).toBe("aave-v3");
    expect(line.protocol_match).toBe("tracked");
    expect(line.ask_sha12).toBe(cls.tvl_ask_sha12);
  });

  it("drops a chain name outside the bounded shape instead of truncating it", () => {
    const cls = chainAskClass("x", "a chain: named with punctuation");
    const line = capture({ answerClass: cls }, "/v1/tvl", { protocol: "a chain: named with punctuation" });
    expect(line).not.toHaveProperty("chain");
    expect(JSON.stringify(line)).not.toContain("punctuation");
  });

  it("keeps the TVL identity fields off another route", () => {
    const cls = chainAskClass("ethereum", "ethereum");
    const line = capture({ answerClass: cls });
    expect(line).not.toHaveProperty("chain");
    expect(line).not.toHaveProperty("protocol");
  });
});
