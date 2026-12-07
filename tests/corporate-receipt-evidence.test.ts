// What a corporate receipt records about the name. A typed name must store exactly the evidence it
// stored before this field existed - the key is absent, not null - and a name read out of the
// caller's question must carry that question, so a reader can tell the two apart.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

vi.mock("../src/core/storage", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, saveReceipt: (_r: unknown, evidence: unknown) => { (globalThis as Record<string, unknown>).__LAST_EVIDENCE = evidence; } };
});

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "corporate-receipt-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");
afterAll(() => rmSync(SCRATCH_DIR, { recursive: true, force: true }));

import { handleCorporateRegistry } from "../src/handlers/corporateRegistry";
import { resetGleifForTests } from "../src/handlers/gleifRegistry";

afterEach(() => {
  vi.unstubAllGlobals();
  resetGleifForTests();
});

/** A registry that holds nothing: the search completes and matches no entity. */
function stubEmptyRegistry(): void {
  vi.stubGlobal("fetch", async () =>
    new Response(JSON.stringify({ data: [], meta: { pagination: { total: 0 } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

function lastEvidence(): Record<string, unknown> {
  const raw = (globalThis as Record<string, unknown>).__LAST_EVIDENCE;
  expect(typeof raw).toBe("string");
  return JSON.parse(String(raw)) as Record<string, unknown>;
}

describe("the receipt records which name it was given", () => {
  it("stores a typed name exactly as it did before, with no company_input key", async () => {
    stubEmptyRegistry();
    (globalThis as Record<string, unknown>).__LAST_EVIDENCE = null;
    await handleCorporateRegistry({ company: "Do It For You Ltd", jurisdiction: "GB" });
    const ev = lastEvidence();
    expect("company_input" in ev).toBe(false);
    expect(ev.company).toBe("Do It For You Ltd");
    // The field order a typed receipt has always had: company first, then the variants tried.
    expect(Object.keys(ev).slice(0, 3)).toEqual(["company", "name_variants_tried", "requested_jurisdiction"]);
  });

  it("carries the caller's own question when the name was read out of it", async () => {
    stubEmptyRegistry();
    (globalThis as Record<string, unknown>).__LAST_EVIDENCE = null;
    const question = "What is the registration number of Acme Ltd?";
    const out = (await handleCorporateRegistry({ company: question, jurisdiction: "GB" })) as { answer?: string };
    const ev = lastEvidence();
    expect(ev.company).toBe("Acme Ltd");
    expect(ev.company_input).toBe(question);
    // And the answer still says the name was read, so the two records agree.
    expect(String(out.answer)).toContain("was read from the supplied text");
  });
});
