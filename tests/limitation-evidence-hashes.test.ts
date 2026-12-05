// The evidence a limitation builds is not stored (the answer says no receipt was
// written), but makeReceipt hashes those bytes into the served receipt, so the exact
// evidence is observable: freeze the clock, rebuild the expected JSON, compare hashes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = join(mkdtempSync("/tmp/evidence-hash-"), "receipts.sqlite");
import { handleApiHealth } from "../src/handlers/apiHealth";
import { handleThreatIndicator } from "../src/handlers/threatIntel";
import { sha256Hex } from "../src/core/receipt";

const FROZEN = "2026-12-05T12:00:00.000Z";
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("limitation evidence is pinned through the served evidence hash", () => {
  it("api health: target_length and target_limit are exactly what the hash covers", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(FROZEN));
    vi.stubGlobal("fetch", vi.fn());
    const raw = "https://example.com/" + "b".repeat(300);
    const r: any = await handleApiHealth({ url: raw });
    const expected = JSON.stringify({
      reason_code: "URL_TOO_LONG",
      reason: `the target is ${raw.length} characters and this check reads targets of at most 300 characters`,
      target_length: raw.length,
      target_limit: 300,
      checked_at: FROZEN,
      scope: "nothing was measured: no DNS resolution and no HTTP request, and the target was neither shortened nor echoed",
    });
    expect(r.receipt.raw_response_sha256).toBe(sha256Hex(expected));
  });
  it("threat intelligence: indicator_length and indicator_limit are exactly what the hash covers", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(FROZEN));
    vi.stubGlobal("fetch", vi.fn());
    const indicator = "a".repeat(2049);
    const r: any = await handleThreatIndicator({ indicator });
    const expected = JSON.stringify({
      reason_code: "INVALID_INDICATOR",
      reason: `the indicator is ${indicator.length} characters and this intent screens indicators of at most 2048 characters`,
      indicator_length: indicator.length,
      indicator_limit: 2048,
      checked_at: FROZEN,
      scope: "nothing was screened: no feed was read and the indicator was neither shortened nor sent to any source",
    });
    expect(r.receipt.raw_response_sha256).toBe(sha256Hex(expected));
  });
});
