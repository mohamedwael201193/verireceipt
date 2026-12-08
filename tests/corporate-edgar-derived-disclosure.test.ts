// The SEC EDGAR hit branch of CORPORATE_REGISTRY_LOOKUP_GENERAL now discloses a name that was read out
// of the caller's question, the way the GLEIF path already does. A typed request must be untouched: no
// key in the stored evidence, no sentence in the answer, byte-for-byte what it stored before this field
// existed. A derived request must carry the caller's own words in both places.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/edgar-derived-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
process.env.SEC_USER_AGENT = "VeriReceipt tests contact@example.com";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
vi.mock("../src/core/storage", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, saveReceipt: (_r: unknown, evidence: unknown) => { (globalThis as Record<string, unknown>).__EDGAR_EV = evidence; } };
});
import { handleCorporateRegistry, __clearCorporateRegistryCacheForTests } from "../src/handlers/corporateRegistry";
// Real SEC bodies, retrieved 2026-11-23.
const appleSub = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
const tickers = readFileSync(join(__dirname, "fixtures/corporate-registry/company-tickers-excerpt.json"), "utf8");
const PINNED = new Date("2026-12-08T01:00:00.000Z");
const DISCLOSURE = 'The company parameter carried a question rather than a name, so "Apple Inc" was read from the supplied text. ';
beforeEach(() => {
  __clearCorporateRegistryCacheForTests();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(PINNED);
  vi.stubGlobal("fetch", async (u: string) => {
    const s = String(u);
    if (s.includes("company_tickers")) return new Response(tickers);
    if (s.includes("api.gleif.org")) return new Response(readFileSync(join(__dirname, "fixtures/corporate-gleif/negative.json"), "utf8"));
    return new Response(appleSub);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); __clearCorporateRegistryCacheForTests(); });
const evidence = () => String((globalThis as Record<string, unknown>).__EDGAR_EV);

it("a typed name stores no company_input and answers without the disclosure", async () => {
  const out: any = await handleCorporateRegistry({ company: "Apple Inc", jurisdiction: "US" });
  expect(out.cik).toBe("0000320193");
  expect(out.verdict).toBe("verified");
  expect(evidence()).not.toContain("company_input");
  expect(String(out.answer)).not.toContain("read from the supplied text");
  expect(String(out.answer).startsWith("Apple Inc. — SEC EDGAR registry (US)")).toBe(true);
});

it("a name read out of the question carries the question in the evidence and the sentence in the answer", async () => {
  const out: any = await handleCorporateRegistry({ company: "What is the registration number of Apple Inc?", jurisdiction: "US" });
  expect(out.cik).toBe("0000320193");
  const ev = evidence();
  expect(ev).toContain('"company_input":"What is the registration number of Apple Inc?"');
  expect(String(out.answer).startsWith(DISCLOSURE)).toBe(true);
  expect(String(out.answer)).toContain("CIK 320193");
});

it("the two evidences differ only by the inserted key", async () => {
  await handleCorporateRegistry({ company: "Apple Inc", jurisdiction: "US" });
  const typed = evidence();
  __clearCorporateRegistryCacheForTests();
  await handleCorporateRegistry({ company: "What is the registration number of Apple Inc?", jurisdiction: "US" });
  const derived = evidence();
  expect(derived).not.toBe(typed);
  expect(derived.replace('"company_input":"What is the registration number of Apple Inc?",', "")).toBe(typed);
});
