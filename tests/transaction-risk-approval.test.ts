// TRANSACTION_RISK_GENERAL scenario rubric: an unlimited token approval is a named,
// priced risk, and the graded sentence states what was read and what it measured.
// Pure local rubric: no network, no fixtures, no RPC.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-risk-approval-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { scenarioRisk, RUBRIC, SCENARIO_RUBRIC } from "../src/handlers/transactionRisk";

const signalsOf = (r: Record<string, unknown>) =>
  ((r.signals as string[] | undefined) ?? []).map((s) => s.split(":")[0]);

describe("scenario rubric: unlimited approval", () => {
  it("prices an unlimited approval on a new contract at HIGH 0.70", async () => {
    const r = await scenarioRisk(
      "0.5 ETH transfer from 0xA1 to 0xB2 with an unlimited token approval on a new contract",
    );
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.7);
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL", "APPROVAL_TO_NEW_CONTRACT"]);
    // POLICY CHANGE, 2026-12-07: verdict and number in one clause, no brackets, one hedge after the reason.
    expect(String(r.summary)).toContain("Scenario risk HIGH, rubric score 0.70");
    expect(String(r.summary)).toContain("UNLIMITED_APPROVAL +0.50");
  });

  it("prices a max-uint256 allowance as unlimited at HIGH 0.50", async () => {
    const r = await scenarioRisk(
      "The approve() call sets the allowance to 115792089237316195423570985008687907853269984665640564039457584007913129639935",
    );
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.5);
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL"]);
  });

  it("keeps an unlimited approval on an established contract at HIGH 0.50", async () => {
    const r = await scenarioRisk("The wallet granted an unlimited allowance to the USDC contract");
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.5);
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL"]);
  });

  it("never reaches CRITICAL without an OFAC SDN address match", async () => {
    const r = await scenarioRisk(
      "The transaction reverted. It sets an unlimited approval on a brand new contract. It transfers 250 ETH.",
    );
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBeLessThan(0.75);
  });

  it("does not price a negated approval", async () => {    const r = await scenarioRisk("The transfer was not to a sanctioned address and no unlimited approval was granted");
    expect(r.risk_level).toBe("LOW");
    expect(r.risk_score).toBe(0);
    expect(signalsOf(r)).toEqual([]);
  });

  it("does not price an approval that was taken back", async () => {
    for (const text of [
      "The wallet revoked the unlimited approval yesterday",
      "The unlimited approval was removed by the owner",
      "The owner reset the unlimited allowance to zero",
    ]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("LOW");
      expect(signalsOf(r), text).toEqual([]);
    }
  });

  it("prices an unlimited approval on a contract described as new", async () => {
    const r = await scenarioRisk("The approval is unlimited and the contract is new");
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.7);
  });

  it("does not price a bounded maximum as unlimited", async () => {
    for (const text of [
      "The wallet approved a maximum of 100 tokens to the router",
      "approve max 50 USDC for the swap",
      "The maximum value of the transfer was 100 tokens",
    ]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("LOW");
      expect(signalsOf(r), text).toEqual([]);
    }
  });

  it("keeps a max with no number attached as unlimited", async () => {
    const r = await scenarioRisk("The router was granted max allowance by the wallet");
    expect(r.risk_level).toBe("HIGH");
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL"]);
  });

  it("reads a grant joined by and to a negated clause", async () => {
    const r = await scenarioRisk("The transfer was not reversed and granted an unlimited approval");
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.5);
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL"]);
  });

  it("keeps every negated approval form LOW", async () => {
    for (const text of [
      "no unlimited approval was granted",
      "unlimited approval was not granted",
      "the allowance is not unlimited",
    ]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("LOW");
      expect(signalsOf(r), text).toEqual([]);
    }
  });

  it("prices an asserted no-cap approval even though no carries a negation", async () => {
    const r = await scenarioRisk("the token approval has no spending cap");
    expect(r.risk_level).toBe("HIGH");
    expect(signalsOf(r)).toEqual(["UNLIMITED_APPROVAL"]);
  });

  it("does not attribute a transfer's no-cap to an approval described as standard", async () => {
    const r = await scenarioRisk("The transfer has no cap and the token approval is standard");
    expect(r.risk_level).toBe("LOW");
    expect(r.risk_score).toBe(0);
    expect(signalsOf(r)).toEqual([]);
  });

  it("does not price neither/nor as an asserted grant", async () => {
    const r = await scenarioRisk("The wallet neither approved nor granted max allowance");
    expect(r.risk_level).toBe("LOW");
    expect(signalsOf(r)).toEqual([]);
  });

  it("prices an approval stated as no cap or no limit", async () => {
    for (const text of ["the token approval has no spending cap", "no limit on the approval amount"]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("HIGH");
      expect(r.risk_score, text).toBe(0.5);
      expect(signalsOf(r), text).toEqual(["UNLIMITED_APPROVAL"]);
    }
  });

  it("keeps a no-cap or no-limit about something other than an approval LOW", async () => {
    for (const text of ["no cap on the transfer amount", "no limit to the number of tokens", "the approval has no expiry"]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("LOW");
      expect(signalsOf(r), text).toEqual([]);
    }
  });

  it("cites the clause that named the fresh contract, not the approval clause", async () => {
    const r = await scenarioRisk("The wallet granted an unlimited approval. The contract was deployed a day ago.");
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.7);
    const evidence = ((r.signals as string[]) ?? []).find((s) => s.startsWith("APPROVAL_TO_NEW_CONTRACT"));
    expect(evidence).toBeTruthy();
    expect(String(evidence)).toContain("deployed a day ago");
    expect(String(evidence)).not.toContain("granted an unlimited approval");
  });

  it("prices an approval on a contract stated as having no prior interaction", async () => {
    for (const text of [
      "an unlimited approval to a contract with no prior interaction",
      "an unlimited approval to a contract with no prior history",
      "an unlimited approval on a contract that had no prior transactions",
    ]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("HIGH");
      expect(r.risk_score, text).toBe(0.7);
      expect(signalsOf(r), text).toEqual(["UNLIMITED_APPROVAL", "APPROVAL_TO_NEW_CONTRACT"]);
    }
  });

  it("does not let a no-prior phrase swallow the approval it denies", async () => {
    for (const text of [
      "the contract has no prior history of an unlimited approval",
      "there is no prior history of an approval with no cap",
    ]) {
      const r = await scenarioRisk(text);
      expect(r.risk_level, text).toBe("LOW");
      expect(r.risk_score, text).toBe(0);
      expect(signalsOf(r), text).toEqual([]);
    }
  });

  it("does not read a no-cap about gas as an unlimited approval", async () => {
    const r = await scenarioRisk("the approval is for 100 tokens with no cap on gas");
    expect(r.risk_level).toBe("LOW");
    expect(r.risk_score).toBe(0);
    expect(signalsOf(r)).toEqual([]);
  });

  it("leaves a reverted 150 ETH transfer at MEDIUM 0.40, unchanged from base", async () => {
    const r = await scenarioRisk("the tx transfers 150 ETH. The tx has reverted.");
    expect(r.risk_level).toBe("MEDIUM");
    expect(r.risk_score).toBe(0.4);
  });

  it("carries the same sentence to HIGH 0.70 once an unlimited approval is asserted", async () => {
    const r = await scenarioRisk("the tx transfers 150 ETH. The tx has reverted. It also granted an unlimited approval to the router.");
    expect(r.risk_level).toBe("HIGH");
    expect(r.risk_score).toBe(0.7);
  });

  it("treats a spelled-out maximum as bounded", async () => {
    const r = await scenarioRisk("The wallet approved a maximum of one hundred tokens");
    expect(r.risk_level).toBe("LOW");
    expect(signalsOf(r)).toEqual([]);
  });

  it("states the verdict and the six signals instead of 'no recognized rubric signal'", async () => {
    const r = await scenarioRisk("A wallet moved 12 ETH to another wallet");
    const summary = String(r.summary);
    // POLICY CHANGE, 2026-12-07: the sentence leads with the verdict and the number in one clause and states that the
    // grade is the absence of asserted risk, instead of an "unassessed" clause beside a LOW field.
    expect(summary).toContain("Scenario risk LOW, rubric score 0.00");
    expect(summary).toContain("None of the rubric signals this path reads was recognised");
    expect(summary).toContain("not a verified safe transaction");
    expect(summary).not.toContain("no recognized rubric signal");
    // POLICY CHANGE, 2026-12-07: the six signals the rubric looked for moved out of the sentence and into the fields.
    // The sentence says only that nothing was asserted; the served rubric still names every signal it searched for.
    // The rubric text is what the receipt stores for this answer, so every signal the sentence no longer enumerates is
    // still readable where it belongs.
    const rubric = SCENARIO_RUBRIC;
    for (const sig of ["reverted", "contract creation", "zero value with no logs", "value >= 100 ETH", "unlimited", "no prior interaction"]) {
      expect(rubric.toLowerCase()).toContain(sig.toLowerCase());
    }
  });

  it("keeps the hash-path rubric byte-identical and confines the approval rules to the scenario rubric", () => {
    // The exact string every hash-lookup receipt already publishes on 54772e8.
    expect(RUBRIC).toBe(
      "sanctioned counterparty (exact OFAC SDN Digital Currency Address match) = 1.0 CRITICAL; " +
        "reverted (status 0) +0.3; contract creation +0.1; zero value with no logs +0.1; value >= 100 ETH +0.1; " +
        "levels: >=0.75 CRITICAL, >=0.5 HIGH, >=0.25 MEDIUM, else LOW; heuristic-only combinations (no ground-truth signal) are capped at 0.4, never reaching HIGH",
    );
    expect(SCENARIO_RUBRIC.startsWith(RUBRIC)).toBe(true);
    expect(SCENARIO_RUBRIC).toContain("unlimited token approval");
    expect(SCENARIO_RUBRIC).toContain("+0.5");
    expect(SCENARIO_RUBRIC).toContain("at most 0.7 HIGH");
    expect(RUBRIC).not.toContain("unlimited token approval");
  });
});
