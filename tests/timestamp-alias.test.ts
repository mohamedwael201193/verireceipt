import { describe, expect, it } from "vitest";
import { envelope, makeReceipt } from "../src/core/receipt";

// One name for the timestamp: checked_at on every route, with as_of kept as an alias for a deprecation
// window and carrying the same instant, so the two can never disagree.
describe("checked_at is the name, as_of is the alias", () => {
  const receipt = makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit");
  const meta = { answer: "ok", verdict: "verified", confidence: 1, source: "unit" };

  it("a body that reports as_of carries the same instant in checked_at", () => {
    const out = envelope("TEST_INTENT", { as_of: "2026-12-13T05:00:00.000Z", value: 1 }, receipt, meta);
    expect(out.as_of).toBe("2026-12-13T05:00:00.000Z");
    expect(out.checked_at).toBe("2026-12-13T05:00:00.000Z");
  });

  it("a body without as_of still gets checked_at, and no as_of is invented", () => {
    const out = envelope("TEST_INTENT", { value: 1 }, receipt, meta);
    expect(typeof out.checked_at).toBe("string");
    expect(out.as_of).toBeUndefined();
  });

  it("omitCheckedAt is still honoured", () => {
    const out = envelope("TEST_INTENT", { as_of: "2026-12-13T05:00:00.000Z" }, receipt, { ...meta, omitCheckedAt: true });
    expect(out.checked_at).toBeUndefined();
    expect(out.as_of).toBe("2026-12-13T05:00:00.000Z");
  });
});
