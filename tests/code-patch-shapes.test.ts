import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/code-patch-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const mode = vi.hoisted(() => ({ saveFails: false }));
vi.mock("../src/core/storage", async (orig) => {
  const real: any = await orig();
  return { ...real, saveReceipt: async (...a: any[]) => { if (mode.saveFails) throw new Error("disk full"); return real.saveReceipt(...a); } };
});
import { handleCodePatchVerify, extractPatchRef, resetCodePatchCacheForTests } from "../src/handlers/codePatchVerify";
afterEach(() => { mode.saveFails = false; vi.unstubAllGlobals(); resetCodePatchCacheForTests(); });
const fixture = (n: string) => readFileSync(join(__dirname, "fixtures/code-patch", n), "utf8");
const SHA = "4f7d00ce271d5bbea8ca112167b857ae7bfaabac";
const checks = fixture("github-check-runs-success.json");
const status = fixture("github-commit-status-success.json");
const sentence = (reason: string) => `No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { conclusion: null, passed: null, commit: null, pipeline: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false };
const stubOk = (calls: string[] = []) => vi.stubGlobal("fetch", async (url: string) => {
  const u = String(url); calls.push(u);
  if (u.includes("/pulls/")) return new Response(JSON.stringify({ head: { sha: SHA }, html_url: "https://github.com/octo/hello/pull/12" }));
  if (u.includes("/commits/") && !u.includes("check-runs") && !u.endsWith("/status")) return new Response(JSON.stringify({ sha: SHA }));
  return new Response(u.includes("check-runs") ? checks : status);
});

describe("CODE_PATCH_VERIFY reads the spellings callers send", () => {
  it.each([
    ["https://github.com/octo/hello/pull/12/files", "pr", "12"],
    ["https://github.com/octo/hello/pull/12#issuecomment-5", "pr", "12"],
    ["github.com/octo/hello/pull/12", "pr", "12"],
    ["https://github.com/octo/hello/commit/" + SHA + "/checks", "commit", SHA],
    ["https://github.com/octo/hello/commits/" + SHA, "commit", SHA],
    ["octo/hello commit " + SHA, "commit", SHA],
    ["Did CI pass for PR #12 in octo/hello?", "pr", "12"],
    ["check pull request 12 of octo/hello please", "pr", "12"],
    ["is commit " + SHA + " of octo/hello green", "commit", SHA],
    ["Patch octo/hello@" + SHA + " verified?", "commit", SHA],
    ["https://github.com/octo/hello/tree/dev", "commit", "dev"],
    ["https://github.com/octo/hello.git", "head", "HEAD"],
    ["octo/hello.git", "head", "HEAD"],
    ["https://github.com/octo/hello/actions/runs/123/job/456", "run", "123"],
  ])("%j resolves to octo/hello %s %s", (input, kind, ref) => {
    expect(extractPatchRef(input)).toMatchObject({ many: false, ref: { owner: "octo", repo: "hello", kind, ref } });
  });
  it("a resolved prose request reads CI and serves the verified sentence", async () => {
    const calls: string[] = []; stubOk(calls);
    const out = await handleCodePatchVerify({ patch: "Did CI pass for PR #12 in octo/hello?" });
    expect(calls[0]).toBe("https://api.github.com/repos/octo/hello/pulls/12");
    expect(out.passed).toBe(true);
    expect(String(out.answer).startsWith("passed=true; conclusion=success; failing checks: none")).toBe(true);
  });
  it("query is read when patch is absent", async () => {
    stubOk();
    expect((await handleCodePatchVerify({ query: "octo/hello#12" })).passed).toBe(true);
  });
});

describe("CODE_PATCH_VERIFY answers 200 with nothing measured", () => {
  it.each(["abcdef1", "not a patch", "https://evil.example/a/b", "a/b/c@d", "12", "https://github.com/octo"])("%j resolves to no GitHub reference", async (patch) => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handleCodePatchVerify({ patch });
    expect(out.answer).toBe(sentence("the input does not resolve to a GitHub repository, commit, pull request or Actions run, so no CI result was read"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "UNRESOLVED_PATCH" });
    expect(f).not.toHaveBeenCalled();
  });
  it("two different references are not collapsed into one", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handleCodePatchVerify({ patch: "octo/hello#12 and octo/other#3" });
    expect(out.answer).toBe(sentence("the request names more than one GitHub commit, pull request or run, so no single CI result was read; send exactly one"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "MULTIPLE_PATCH" });
    expect(f).not.toHaveBeenCalled();
  });
  it("a missing patch", async () => {
    const out = await handleCodePatchVerify({});
    expect(out.answer).toBe(sentence("no patch reference was supplied, so no CI result was read; send owner/repo@commit, owner/repo#pr or a github.com commit, pull or Actions URL"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "MISSING_PATCH" });
  });
  it("an unknown repository", async () => {
    vi.stubGlobal("fetch", async () => new Response("nf", { status: 404 }));
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("GitHub has no repository, commit, pull request or run matching that reference, so no CI result was read"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "PATCH_NOT_FOUND" });
  });
  it("a rate limit", async () => {
    vi.stubGlobal("fetch", async () => new Response("slow", { status: 429 }));
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("GitHub's unauthenticated API refused the request (rate limit), so no CI result was read"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "GITHUB_RATE_LIMITED" });
  });
  it("GitHub unreachable", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("socket hang up"); });
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("GitHub could not be reached, so no CI result was read"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "GITHUB_UNREACHABLE" });
  });
  it("an unusable GitHub body", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>gateway</html>"));
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("GitHub returned a response that could not be matched to the requested commit, so no CI result was read"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "GITHUB_BAD_BODY" });
  });
  it("a pull request with no head sha", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ head: {} })));
    const out = await handleCodePatchVerify({ patch: "octo/hello#12" });
    expect(out.answer).toBe(sentence("GitHub returned a response that could not be matched to the requested commit, so no CI result was read"));
  });
  it("a receipt that cannot be stored", async () => {
    stubOk(); mode.saveFails = true;
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("the CI result could not be evidenced because the receipt could not be stored, so no result is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });
  it("a PR in one repo and a second repo named is two subjects, not the first", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    expect(extractPatchRef("octo/hello#12 in other/repo")).toEqual({ ref: null, many: true });
    expect((await handleCodePatchVerify({ patch: "octo/hello#12 in other/repo" })).reason_code).toBe("MULTIPLE_PATCH");
    expect(f).not.toHaveBeenCalled();
    expect(extractPatchRef("octo/hello#12 in octo/hello").many).toBe(false);
  });
  it("a bare owner/repo/tree/main is not read as a commit ref, a github.com URL is", () => {
    expect(extractPatchRef("octo/hello/tree/main please").ref).toBeNull();
    expect(extractPatchRef("https://github.com/octo/hello/tree/main").ref).toMatchObject({ owner: "octo", repo: "hello", kind: "commit", ref: "main" });
  });
  it("an internal fault is not blamed on GitHub: its own code and sentence, and a closed log line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (url: string) => String(url).includes("check-runs") ? new Response(JSON.stringify({ check_runs: [null] })) : new Response(JSON.stringify({ sha: SHA })));
    const out = await handleCodePatchVerify({ patch: "octo/hello@" + SHA });
    expect(out.answer).toBe(sentence("an internal fault stopped the read before any CI result was obtained, so nothing was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "INTERNAL_FAULT" });
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])))).toContainEqual({ event: "code_patch_internal_fault", code: "unexpected" });
    warn.mockRestore();
  });
});
