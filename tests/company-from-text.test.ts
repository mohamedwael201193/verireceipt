// The rule for CORPORATE_REGISTRY_LOOKUP: a company parameter that carries a question is read,
// and a company parameter that carries a name is left exactly as it is. The second half is the
// safety of the rule, so it is tested at the handler with a stubbed registry, not only at the
// derivation: a typed name must reach the registry as itself and come back in the answer as
// itself.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "company-from-text-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { deriveCompanyFromText } from "../src/handlers/companyFromText";
import { handleCorporateRegistry } from "../src/handlers/corporateRegistry";
import { resetGleifForTests } from "../src/handlers/gleifRegistry";

afterEach(() => {
  vi.unstubAllGlobals();
  resetGleifForTests();
});

/** A registry that holds nothing: the search completes and matches no entity. */
function stubEmptyRegistry(seen: string[] = []): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ data: [], meta: { pagination: { total: 0 } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

describe("a typed company name is never rewritten", () => {
  // Every one of these is a real company-shaped name that a lead-in rule would have truncated.
  const TYPED = [
    "Do It For You Ltd",
    "Get for Good Ltd",
    "Is of Sound Mind Ltd",
    "Look Up Media Ltd",
    "About Time Ltd",
    "Find Foundry Ltd",
    "Acme Ltd",
    "Circle Internet Financial, LLC",
  ];
  it.each(TYPED)("leaves %s alone at the derivation", (name) => {
    expect(deriveCompanyFromText(name)).toBeNull();
  });
  it("leaves a typed name alone at the handler: it searches the name and the answer names it", async () => {
    const seen: string[] = [];
    stubEmptyRegistry(seen);
    const out = (await handleCorporateRegistry({ company: "Do It For You Ltd", jurisdiction: "GB" })) as {
      answer?: string;
      legal_name?: unknown;
    };
    expect(String(out.answer)).toContain("Do It For You Ltd");
    expect(String(out.answer)).not.toContain('"You Ltd"');
    // The name reached the registry as itself: every search URL carries the full name.
    expect(seen.length).toBeGreaterThan(0);
    // URLSearchParams writes a space as "+", so both forms count as the full name on the wire.
    const names = seen.map((u) => new URL(u).searchParams.get("filter[entity.legalName]") ?? "");
    // The typed name is what was searched first, and no search ever asks for the truncated form.
    expect(names[0]).toBe("Do It For You Ltd");
    expect(names).not.toContain("You Ltd");
  });
  it("still reads a name out of a question, and searches that", async () => {
    const seen: string[] = [];
    stubEmptyRegistry(seen);
    const out = (await handleCorporateRegistry({ company: "What is the registration number of Acme Ltd?", jurisdiction: "GB" })) as {
      answer?: string;
    };
    expect(String(out.answer)).toContain('"Acme Ltd"');
    expect(String(out.answer)).not.toContain("What is the registration number of Acme Ltd? in GB");
    // And it says what it read, the same way the token and route handlers do.
    expect(String(out.answer)).toContain('The company parameter carried a question rather than a name, so "Acme Ltd" was read from the supplied text.');
  });
});
