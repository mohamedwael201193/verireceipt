// Reviewer 2's finding, pinned: clauses split on ; ! . and newline but not "?", and NEGATION_RE
// matches "?", so a prose draw phrased as a question dropped its whole assertion and priced nothing.
// "Is this transaction risky? 0.5 ETH transfer with an unlimited token approval on a new contract"
// returned LOW 0.0 on both trees. A question mark is punctuation, not a negation.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/transaction-risk-question-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { scenarioRisk } from "../src/handlers/transactionRisk";

describe("a question-shaped prose draw prices its assertion", () => {
  it("reads the assertion after the question mark", async () => {
    const out: any = await scenarioRisk("Is this transaction risky? 0.5 ETH transfer with an unlimited token approval on a new contract");
    const names = (out.signals as string[]).map((x) => String(x).split(":")[0]);
    expect(names).toContain("UNLIMITED_APPROVAL");
    expect(out.risk_score).toBeGreaterThan(0);
  });
  it("keeps a plain question with no assertion unassessed", async () => {
    const out: any = await scenarioRisk("Is this transaction risky?");
    expect((out.signals as unknown[]).length).toBe(0);
  });
  it("still honours a negation inside a clause", async () => {
    const out: any = await scenarioRisk("The approval is not unlimited? The transaction transfers 0.5 ETH");
    const names = (out.signals as string[]).map((x) => String(x).split(":")[0]);
    expect(names).not.toContain("UNLIMITED_APPROVAL");
  });
});
