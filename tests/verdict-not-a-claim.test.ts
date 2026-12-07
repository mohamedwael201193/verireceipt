import { describe, expect, it } from "vitest";
import { envelope, disclaimsMeasurement, makeReceipt } from "../src/core/receipt";

const receipt = () => makeReceipt("TEST_INTENT", "urn:test", "{}", "test");

describe("served verdict never claims verification of an unmeasured answer", () => {
  it("downgrades verified to null when the answer says nothing was measured", () => {
    const out = envelope("TEST_INTENT", { price_usd: null }, receipt(), {
      answer: "No value was measured: the upstream could not be read, so no price was measured; the price is unknown, not zero.",
      verdict: "verified", confidence: 0.9, source: "test",
    });
    expect(out.verdict).toBeNull();
  });
  it("downgrades verified to null on a 'not proof the file is clean' answer", () => {
    const out = envelope("TEST_INTENT", { malicious: null }, receipt(), {
      answer: "No malicious record for abc: unknown to the database — no record flags it, which is NOT proof the file is clean.",
      verdict: "verified", confidence: 0.9, source: "test",
    });
    expect(out.verdict).toBeNull();
  });
  it("keeps verified on a measured answer", () => {
    const out = envelope("TEST_INTENT", { price_usd: 101.5 }, receipt(), {
      answer: "AAPL closed at 101.50 USD on the primary listing.", verdict: "verified", confidence: 0.9, source: "test",
    });
    expect(out.verdict).toBe("verified");
  });
  it("leaves an unmeasured verdict word alone, because it is already not a claim", () => {
    for (const v of ["unverified", "unresolved", "unknown", "not_listed", "partial_feeds"]) {
      const out = envelope("TEST_INTENT", { value: null }, receipt(), {
        answer: "No value was measured: nothing was read.", verdict: v, confidence: 0, source: "test",
      });
      expect(out.verdict).toBe(v);
    }
  });
  it("disclaimsMeasurement does not fire on ordinary prose", () => {
    expect(disclaimsMeasurement("Vercel uptime was 99.9 percent across 2 counted incidents.")).toBe(false);
    expect(disclaimsMeasurement("No value was measured: the source timed out.")).toBe(true);
  });
});
