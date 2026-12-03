import { describe, expect, it } from "vitest";
import { envelope, type Receipt } from "../src/core/receipt";
const receipt = { receipt_id: "rcpt_x", fetched_at: "2026-12-03T00:00:00.000Z" } as unknown as Receipt;
const meta = { answer: "a", verdict: "verified", confidence: 1, source: "s" };
describe("envelope checked_at opt-out (Brief 15)", () => {
  it("default keeps checked_at (control for every intent that does not opt out)", () => {
    const e = envelope("CRYPTO_PRICE_GENERAL", { x: 1 }, receipt, meta);
    expect(typeof e.checked_at).toBe("string");
    expect(Number.isNaN(Date.parse(String(e.checked_at)))).toBe(false);
  });
  it("omitCheckedAt: false keeps it", () => {
    expect(envelope("FX_GENERAL", {}, receipt, { ...meta, omitCheckedAt: false })).toHaveProperty("checked_at");
  });
  it("omitCheckedAt: true drops only checked_at; the receipt keeps fetched_at; other keys unchanged", () => {
    const e = envelope("VALIDATOR_PERFORMANCE_VERIFY_GENERAL", { x: 1 }, receipt, { ...meta, omitCheckedAt: true });
    expect(e).not.toHaveProperty("checked_at");
    expect(Object.keys(e)).toEqual(["answer", "x", "verdict", "confidence", "source", "receipt"]);
    expect((e.receipt as Receipt).fetched_at).toBe("2026-12-03T00:00:00.000Z");
  });
  it("a field named checked_at is still refused as reserved", () => {
    expect(() => envelope("X", { checked_at: "z" }, receipt, { ...meta, omitCheckedAt: true })).toThrow(/reserved/);
  });
});
