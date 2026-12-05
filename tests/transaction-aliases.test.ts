// TRANSACTION_RISK_GENERAL parameter aliases.
//
// The live feed shows this intent called with tx_hash while we read
// transaction, and a 400 for the name we happened to code to counts to the node
// as an empty answer. The alias must reach the identical code path, so the
// answer is the same answer; when two accepted names disagree, the canonical
// name wins and the conflict never changes the claim.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-alias-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
import { getReceiptEvidence } from "../src/core/storage";

// Free-text mode performs no chain or sanctions lookup, so these tests are
// offline and deterministic.
const SCENARIO = "I am about to swap 1 ETH for USDC on a router I have not used before";

describe("TRANSACTION_RISK_GENERAL parameter aliases", () => {
  it.each(["transaction", "tx_hash", "tx"])("answers the %s name", async (name) => {
    const body = await handleTransactionRisk({ [name]: SCENARIO } as Record<string, string>);
    expect(body.risk_level).toBeDefined();
    expect(body.assessment_mode).toBeDefined();
    expect(body.receipt).toMatchObject({ intent: "TRANSACTION_RISK_GENERAL" });
  });

  it("tx_hash produces the identical answer to transaction", async () => {
    const canonical = await handleTransactionRisk({ transaction: SCENARIO });
    const alias = await handleTransactionRisk({ tx_hash: SCENARIO });
    expect(alias.risk_level).toBe(canonical.risk_level);
    expect(alias.risk_score).toBe(canonical.risk_score);
    expect(alias.signals).toEqual(canonical.signals);
    expect(alias.assessment_mode).toBe(canonical.assessment_mode);
    expect(alias.confidence).toBe(canonical.confidence);
  });

  it("when two accepted names disagree the canonical name wins", async () => {
    const canonical = await handleTransactionRisk({ transaction: SCENARIO });
    const conflicting = await handleTransactionRisk({
      transaction: SCENARIO,
      tx_hash: "0xnot-a-real-hash",
    });
    expect(conflicting.risk_level).toBe(canonical.risk_level);
    expect(conflicting.assessment_mode).toBe(canonical.assessment_mode);
  });

  it("a missing transaction is a 200 that names the field and the accepted names, not a 400", async () => {
    const body = await handleTransactionRisk({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.measured).toBe(false);
    expect(body.missing_field).toBe("transaction");
    expect(body.accepted_names).toEqual(["transaction", "tx_hash", "tx"]);
    expect(body.risk_level).toBeNull();
    expect(body.risk_score).toBeNull();
    expect(body.signals).toEqual([]);
    expect(body.confidence).toBe(0);
    expect(body.verdict).toBe("unverified");
    expect(String(body.answer)).toContain("No answer was measured");
  });

  it.each([[{}, "empty"], [{ x: "1" }, "one junk parameter"], [{ transaction: "" }, "empty value"], [{ a: "1", b: "2" }, "two parameters"]])(
    "the missing-field answer writes no receipt row whatever the shape: %j (%s)",
    async (query, _label) => {
      // Any rule that lets some shapes write is a rule a stranger can reach: one junk parameter is
      // free to send. So the write is off for every shape, and storage is read back rather than trusted.
      const body = await handleTransactionRisk(query as unknown as Parameters<typeof handleTransactionRisk>[0]);
      expect(body.reason_code).toBe("MISSING_PARAM");
      expect(body.receipt_stored).toBe(false);
      const receipt = body.receipt as { receipt_id: string; audit_url?: string };
      expect(receipt.audit_url).toBeUndefined();
      // getReceiptEvidence answers a record for an unknown id with found:false, not null.
      const stored = await getReceiptEvidence(receipt.receipt_id);
      expect((stored as { found?: boolean; evidence?: string | null }).found).toBe(false);
      expect((stored as { evidence?: string | null }).evidence ?? null).toBeNull();
    },
  );

  it("a normal answer still records its receipt, so the pair means what it claims", async () => {
    const body = await handleTransactionRisk({ transaction: SCENARIO });
    const receipt = body.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    expect((stored as { found?: boolean }).found).toBe(true);
  });
});
