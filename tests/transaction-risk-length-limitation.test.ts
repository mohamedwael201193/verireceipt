import { afterEach, describe, expect, it, vi } from "vitest";
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
import { answerDiagnostics } from "../src/core/answerClass";
import { sha256Hex } from "../src/core/receipt";

const FROZEN = "2026-12-05T12:00:00.000Z";

afterEach(() => { vi.unstubAllGlobals(); });

const over = "pay ".repeat(500) + "x"; // 2001 characters

describe("TRANSACTION_RISK_GENERAL input length", () => {
  it("answers a transaction text past the limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleTransactionRisk({ transaction: over });
    expect(over.length).toBe(2001);
    expect(r.reason_code).toBe("INVALID_TRANSACTION");
    expect(r.risk_level).toBeNull();
    expect(r.risk_score).toBeNull();
    expect(r.signals).toEqual([]);
    expect(r.assessment_mode).toBe("not_assessed");
    expect(r.sanctions_screened).toBe(false);
    expect(r.transaction_length).toBe(2001);
    expect(r.transaction_limit).toBe(2000);
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(r.receipt.quorum_votes).toBeNull();
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", r).answerClass?.mode).toBe("not_assessed");
    expect(f).not.toHaveBeenCalled();
  });
  it("names the limit and never repeats the text", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleTransactionRisk({ transaction: over });
    expect(String(r.answer)).toContain("is 2001 characters");
    expect(String(r.answer)).toContain("at most 2000 printable characters");
    expect(String(r.answer)).toContain("risk_level and risk_score are null (not low)");
    expect(String(r.answer)).toContain("not an assessment of this transaction");
    expect(String(r.answer)).toContain("a shortened description is a different transaction");
    expect(JSON.stringify(r)).not.toContain("pay pay pay");
  });
  it("a control character is answered with its own reason, not the length reason", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleTransactionRisk({ transaction: "transfer 10 USDC\u0007 now" });
    expect(r.reason_code).toBe("INVALID_TRANSACTION");
    expect(String(r.answer)).toContain("control characters");
    expect(String(r.answer)).not.toContain("at most 2000");
  });
  it("does not take this branch at the limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const at = "pay ".repeat(499) + "pay!"; // 2000 characters
    expect(at.length).toBe(2000);
    let out: any = null; let err: any = null;
    try { out = await handleTransactionRisk({ transaction: at }); } catch (error) { err = error; }
    expect(out?.reason_code).not.toBe("INVALID_TRANSACTION");
    expect(String(err?.code ?? "")).not.toBe("INVALID_TRANSACTION");
  });
});

describe("TRANSACTION_RISK_GENERAL limitation evidence is pinned through the served hash", () => {
  const scope = "nothing was assessed: no source was read, no rubric was applied, and the text was neither shortened nor echoed";
  it("the long-text branch covers the measured length and the limit", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(FROZEN));
    vi.stubGlobal("fetch", vi.fn());
    const raw = "a".repeat(2001);
    const r: any = await handleTransactionRisk({ transaction: raw });
    const expected = JSON.stringify({
      reason_code: "INVALID_TRANSACTION",
      reason: `the transaction text is ${raw.length} characters and this intent reads at most 2000 printable characters`,
      transaction_length: raw.length,
      transaction_limit: 2000,
      control_characters: false,
      checked_at: FROZEN,
      scope,
    });
    expect(r.receipt.raw_response_sha256).toBe(sha256Hex(expected));
    vi.useRealTimers();
  });
  it("the control-character branch is marked as such in the evidence", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(FROZEN));
    vi.stubGlobal("fetch", vi.fn());
    const raw = "a\u0000b";
    const r: any = await handleTransactionRisk({ transaction: raw });
    const expected = JSON.stringify({
      reason_code: "INVALID_TRANSACTION",
      reason: "the transaction text carries control characters and this intent reads printable text only",
      transaction_length: raw.length,
      transaction_limit: 2000,
      control_characters: true,
      checked_at: FROZEN,
      scope,
    });
    expect(r.receipt.raw_response_sha256).toBe(sha256Hex(expected));
    vi.useRealTimers();
  });
});
