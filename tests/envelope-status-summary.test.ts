import { describe, expect, it } from "vitest";
import { envelope, makeReceipt } from "../src/core/receipt";

// status and summary are additive: status carries the verdict word, summary is the answer's own first
// sentence, and neither overwrites a field the handler set itself.
describe("the envelope adds status and summary without inventing anything", () => {
  const receipt = makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit");
  const meta = { answer: "Gas price on base: 0.006 gwei, so a transfer costs about $0.000187. Read at 2026-12-13T05:00:00.000Z.", verdict: "verified", confidence: 1, source: "unit" };

  it("status is the verdict word and summary is the first sentence of the answer", () => {
    const out = envelope("TEST_INTENT", { chain: "base" }, receipt, meta);
    expect(out.status).toBe("verified");
    expect(out.summary).toBe("Gas price on base: 0.006 gwei, so a transfer costs about $0.000187.");
  });

  it("a handler's own status and summary are never overwritten", () => {
    const out = envelope("TEST_INTENT", { status: "reachable", summary: "host is up" }, receipt, meta);
    expect(out.status).toBe("reachable");
    expect(out.summary).toBe("host is up");
  });

  it("an answer with no sentence break still yields a summary of the whole answer", () => {
    const out = envelope("TEST_INTENT", {}, receipt, { ...meta, answer: "no punctuation here" });
    expect(out.summary).toBe("no punctuation here");
  });

  it("the unstored sentence cannot reach the summary, even with no sentence break in the answer", () => {
    const unstoredReceipt = makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit");
    Object.assign(unstoredReceipt, { stored: false, store_error: "disk full" });
    const out = envelope("TEST_INTENT", {}, unstoredReceipt, { ...meta, answer: "no punctuation here" });
    expect(out.summary).toBe("no punctuation here");
    expect(String(out.answer)).toContain("could not be stored");
    expect(String(out.summary)).not.toContain("could not be stored");
  });

  it("a dotted legal name does not end the sentence", () => {
    const cases: [string, string][] = [
      ["Apple Inc. - SEC EDGAR registry (US). Two filings this period.", "Apple Inc. - SEC EDGAR registry (US)."],
      ["Matched SEC legal name: Apple Inc. Filings counted: 3.", "Matched SEC legal name: Apple Inc. Filings counted: 3."],
      ["U.S. Bancorp is a bank holding company. It files quarterly.", "U.S. Bancorp is a bank holding company."],
      ["NESTLE S.A. is listed in Switzerland. Two filings.", "NESTLE S.A. is listed in Switzerland."],
      ["Grupo Bimbo S.A. de C.V. files in Mexico. Two filings this period.", "Grupo Bimbo S.A. de C.V. files in Mexico."],
      ["Acme U.S.A. Inc. is private. It files nothing.", "Acme U.S.A. Inc. is private."],
      ["Gas is 0.006 gwei today. Read at noon.", "Gas is 0.006 gwei today."],
    ];
    for (const [answer, expected] of cases) {
      const out = envelope("TEST_INTENT", {}, makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit"), { ...meta, answer });
      expect(out.summary).toBe(expected);
    }
  });

  it("the two captured answers keep the part the old cut threw away", () => {
    const mk = (answer: string) => envelope("TEST_INTENT", {}, receipt, { answer, verdict: "matched", confidence: 1, source: "unit" });
    const registry = mk("Apple Inc. - SEC EDGAR registry (US).");
    expect(String(registry.summary)).toContain("SEC EDGAR registry");
    const filings = mk("Matched SEC legal name: Apple Inc. 12 filings in the period.");
    expect(String(filings.summary)).toContain("Matched SEC legal name: Apple Inc.");
    expect(String(filings.summary)).toContain("12 filings");
  });
});
