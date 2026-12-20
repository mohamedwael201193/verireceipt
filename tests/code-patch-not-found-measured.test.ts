// 2026-12-20: GitHub's 404 on an EXACT reference (one repo, one commit/pull/run id) is a complete measurement, so it
// is answered as a measured 200 instead of an unmeasured one that scores nothing. A 404 on a sub-read (check-runs,
// status) is NOT that measurement and must never produce this answer.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/code-patch-nf-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); resetCodePatchCacheForTests(); });
import { handleCodePatchVerify, resetCodePatchCacheForTests } from "../src/handlers/codePatchVerify";

const SHA = "4f7d00ce271d5bbea8ca112167b857ae7bfaabac";

// PROVEN MUTATION (2026-12-20): routing BOTH sub-read 404s (check-runs and commit-status) into the measured builder
// fails these two cases, 2 failed / 1 passed, with the marker grep'd in the file and the diff printed first. An
// earlier run mutated only the check-runs site and passed 3/3, because the unmutated status catch rejected the same
// Promise.all with PATCH_NOT_FOUND and masked it. A mutation is evidence only once it is proven to have applied.
describe("an exact reference GitHub does not have", () => {
  it("answers a MEASURED 200 naming the repo and the reference", async () => {
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
    const r: any = await handleCodePatchVerify({ patch: "mohamedwael201193/verireceipt#12" });
    expect(r.measured).toBe(true);
    expect(r.patch_exists).toBe(false);
    expect(r.verdict).toBe("not_found");
    expect(r.repository).toBe("mohamedwael201193/verireceipt");
    expect(r.reference_kind).toBe("pull request");
    expect(r.answer).toContain("mohamedwael201193/verireceipt");
    expect(r.answer).toContain("404");
    expect(r.answer).toContain("no CI result exists to read");
  });

  it("a 404 on the check-runs read of a commit that was not asked for by id is NOT a measurement", async () => {
    // The commit sha is exact, so the identifier read is skipped; the 404 comes from a sub-read. Claiming the
    // reference does not exist here would be a false statement about a commit we never asked about.
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    const r: any = await handleCodePatchVerify({ patch: "mohamedwael201193/verireceipt@" + SHA });
    expect(r.measured).not.toBe(true);
    expect(r.patch_exists).toBeUndefined();
    expect(r.repository).toBeUndefined();
    expect(r.reference_kind).toBeUndefined();
    expect(String(r.answer)).toContain("No value was measured");
    // THE BITE: the answer must still be the PATCH_NOT_FOUND limitation, not whatever a mis-routed sub-read would
    // leave behind (an internal fault, or the measured builder's object). A mutation that routes a check-runs 404
    // into the measured builder changes this sentence and fails here.
    expect(String(r.answer)).toContain("GitHub has no repository, commit, pull request or run matching that reference");
  });

  it("a 404 on the status read alone is NOT a measurement either", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("check-runs")) return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200 });
      return new Response("nope", { status: 404 });
    });
    const r: any = await handleCodePatchVerify({ patch: "mohamedwael201193/verireceipt@" + SHA });
    expect(r.measured).not.toBe(true);
    expect(r.patch_exists).toBeUndefined();
    expect(String(r.answer)).toContain("GitHub has no repository, commit, pull request or run matching that reference");
  });
});
