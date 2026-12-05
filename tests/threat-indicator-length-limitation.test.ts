import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = join(mkdtempSync("/tmp/threat-len-"), "receipts.sqlite");
import { handleThreatIndicator } from "../src/handlers/threatIntel";

afterEach(() => { vi.unstubAllGlobals(); });

const over = "a".repeat(2049);

describe("THREAT_INTELLIGENCE_INDICATOR length", () => {
  it("answers an indicator past the length limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleThreatIndicator({ indicator: over });
    expect(r.reason_code).toBe("INVALID_INDICATOR");
    expect(r.indicator).toBeNull();
    expect(r.indicator_length).toBe(2049);
    expect(r.indicator_limit).toBe(2048);
    expect(r.malicious).toBeNull();
    expect(r.matches).toEqual([]);
    expect(r.listed_by).toEqual([]);
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unknown");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(r.receipt.quorum_votes).toBeNull();
    expect(f).not.toHaveBeenCalled();
    // No receipt row is written on this branch by design, so the served envelope's
    // indicator_length and indicator_limit are the pinned disclosure.
  });
  it("names the limit, never repeats the indicator, and never reads as a clearance", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleThreatIndicator({ indicator: over });
    expect(String(r.answer)).toContain("is 2049 characters");
    expect(String(r.answer)).toContain("at most 2048 characters");
    expect(String(r.answer)).toContain("malicious is null (not false)");
    expect(String(r.answer)).toContain("an indicator that was not screened is not an indicator that was cleared");
    // The anti-clearance closing, verbatim, and the reason we do not shorten.
    expect(String(r.answer)).toContain("This is not a clean result");
    expect(String(r.answer)).toContain("a shortened indicator is a different indicator");
    expect(JSON.stringify(r)).not.toContain("aaaaaaaaaa");
    expect(r.verdict).not.toBe("not_listed");
  });
  it("does not take this branch at the limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const at = "a".repeat(2048);
    let out: any = null; let err: any = null;
    try { out = await handleThreatIndicator({ indicator: at }); } catch (error) { err = error; }
    expect(out?.reason_code).not.toBe("INVALID_INDICATOR");
    expect(String(err?.code ?? "")).not.toBe("INVALID_INDICATOR");
  });
});
