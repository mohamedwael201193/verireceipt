import { expect } from "vitest";

/**
 * The answered contract for a World Bank leg that did not answer.
 *
 * A publisher outage, or a body we cannot bind to the requested series, is a
 * fact about the source and not about the economy. The intent answers it: the
 * outage is named, every result field a caller reads stays present and null,
 * and no value is claimed.
 *
 * The null checks are the point of the pin. An answer that says
 * source_unavailable while carrying a number would be worse than the 502 it
 * replaced, because a reader would have no way to tell that number from a
 * measurement. The prose check is the same rule for the sentence.
 */
export function expectSourceUnavailable(
  out: Record<string, any>,
  reasonCode = "WORLD_BANK_UNAVAILABLE",
): void {
  expect(out.data_status).toBe("source_unavailable");
  expect(out.reason_code).toBe(reasonCode);
  expect(out.measured).toBe(false);
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  expect(out.rate_pct).toBeNull();
  expect(out.value).toBeNull();
  expect(out.stale).toBeNull();
  expect(out.as_of).toBeNull();
  expect(out.receipt_stored).toBe(false);
  expect(typeof out.answer).toBe("string");
  expect(out.answer).toContain("No value was measured");
  expect(out.answer).not.toMatch(/\d+(?:\.\d+)?\s?%/);
}
