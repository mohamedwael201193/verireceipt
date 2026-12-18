import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/code-patch-latest-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
// The handler caches a response for 60 s by URL, so without this the handler-driven cases read each other's bodies
// and a case can pass on the previous case's answer.
afterEach(() => { vi.unstubAllGlobals(); resetCodePatchCacheForTests(); });
import { aggregateConclusions, handleCodePatchVerify, parseCheckRuns, parseCommitStatus, resetCodePatchCacheForTests } from "../src/handlers/codePatchVerify";
import { getReceiptEvidence } from "../src/core/storage";

// The case that produced the wrong answer, as the case that proves the fix.
//
// The fixture beside this file is 875 KB on purpose: it is the complete stored evidence document, byte-identical
// (sha256 a9b17a77...), because a rule test would prove that the reduction works while an instance test proves that
// THIS answer was wrong. Do not shrink it to the check_runs array or fetch it at test time - a fixture that can fail
// for someone else's reasons is not a fixture. If a third one of these ever appears, revisit the shape, not the
// principle. These are the exact evidence bytes
// of receipt rcpt_PSWT0I0WK3CGBM37WOBNUZFS02 (actions/checkout@f548e57e544e1ff5a4c46bf1e1b8685f8e4a348a,
// fetched 2026-12-18T14:08:49.836Z). On epoch 219 that ask answered conclusion=failure; the commit's checks were
// all green and eleven superseded Dependabot failures from July and August were the reason.
const FIXTURE = "receipt-rcpt_PSWT0I0WK3CGBM37WOBNUZFS02.json";
const raw = readFileSync(join(__dirname, "fixtures/code-patch", FIXTURE));
const doc = JSON.parse(raw.toString("utf8")) as { raw_bodies: { check_runs: string; commit_status: string } };

describe("the receipt payload is the one we answered wrongly", () => {
  it("is byte-identical to the stored evidence", () => {
    expect(createHash("sha256").update(raw).digest("hex"))
      .toBe("a9b17a77fb68fc4a944e6afbf279197c35acb17e498d482b785f27e21f144c4f");
  });
  it("carries 100 runs under 8 names, 11 of them failures", () => {
    const all = (JSON.parse(doc.raw_bodies.check_runs) as { check_runs: { name: string; conclusion: string | null }[] }).check_runs;
    expect(all.length).toBe(100);
    expect(new Set(all.map((r) => r.name)).size).toBe(8);
    expect(all.filter((r) => r.conclusion === "failure").length).toBe(11);
    expect(all.filter((r) => r.conclusion === "failure").every((r) => r.name === "Dependabot")).toBe(true);
  });
});

describe("the latest run per check name decides the conclusion", () => {
  it("reduces 100 runs to the 8 current checks and they all pass", () => {
    const { conclusions, runs } = parseCheckRuns(doc.raw_bodies.check_runs);
    expect(runs.length).toBe(8);
    expect(conclusions).toEqual(Array(8).fill("success"));
    expect(aggregateConclusions(conclusions)).toBe("success");
  });
  it("a commit with no commit statuses reads as no statuses, not pending", () => {
    const status = parseCommitStatus(doc.raw_bodies.commit_status);
    expect(status.conclusions).toEqual([]);
    // The state is the field a consumer branches on; there is deliberately no parallel boolean.
    expect(status.state).toBe("none");
  });
  it("a queued run with no started_at or completed_at still displaces an older failure", () => {
    // The residual the reviewer named: a run with no started_at and no completed_at used to get an empty timestamp,
    // and an empty string can never be greater than a real one, so an OLD failure survived a NEWER queued run and
    // the answer said FAILURE where the truth was PENDING. created_at is the fallback that closes it.
    const body = JSON.stringify({ check_runs: [
      { name: "build", status: "completed", conclusion: "failure", started_at: "2026-08-10T00:00:00Z", completed_at: "2026-08-10T00:05:00Z", created_at: "2026-08-10T00:00:00Z", app: { slug: "github-actions" } },
      { name: "build", status: "queued", conclusion: null, created_at: "2026-12-15T00:00:00Z", app: { slug: "github-actions" } },
    ] });
    const { conclusions, runs } = parseCheckRuns(body);
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("queued");
    expect(conclusions).toEqual(["pending"]);
    expect(aggregateConclusions(conclusions)).toBe("pending");
  });
  // THIS TEST USED TO REBUILD THE PIPELINE WITHOUT THE COVERAGE TERM AND ASSERT "success", which the handler never
  // returned for this commit - the handler added "pending" because one page cannot hold 105 runs. A test that
  // recomputes the answer minus one term is how that got through, so these drive the HANDLER and assert what it
  // actually returns.
  const PAGE_TWO_RAW = readFileSync(join(__dirname, "fixtures/code-patch", "check-runs-page2-f548e57e.json"));
  const PAGE_TWO = PAGE_TWO_RAW.toString("utf8");
  it("page two is the bytes GitHub served, not a reconstruction", () => {
    expect(createHash("sha256").update(PAGE_TWO_RAW).digest("hex"))
      .toBe("fd8e8a9fec586ab39264f686c9dfe4b4011a11ffa0422d353d4a6f27538ae8cc");
    const page2 = JSON.parse(PAGE_TWO) as { total_count: number; check_runs: { name: string; conclusion: string; started_at: string }[] };
    expect(page2.total_count).toBe(105);
    expect(page2.check_runs.length).toBe(5);
    expect(page2.check_runs.every((r) => r.conclusion === "success")).toBe(true);
    expect(page2.check_runs.every((r) => r.started_at.startsWith("2026-07-20"))).toBe(true);
  });
  const PATCH = "actions/checkout@f548e57e544e1ff5a4c46bf1e1b8685f8e4a348a";
  function stubPaged(pages: Record<number, string>) {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("/check-runs")) {
        const m = /[&?]page=(\d+)/.exec(u);
        const n = m ? Number(m[1]) : 1;
        const body = pages[n];
        if (body === undefined) return new Response("not found", { status: 404 });
        return new Response(body, { status: 200 });
      }
      if (u.includes("/status")) return new Response(doc.raw_bodies.commit_status, { status: 200 });
      return new Response("not found", { status: 404 });
    });
  }
  it("the handler answers SUCCESS for this commit once page two is read", async () => {
    // Page one is the evidence exactly as GitHub served it: total_count 105, 100 runs, 8 names. Page two carries
    // the remaining five, all older runs of names page one already has, so the reduction still sees 8 current checks.
    // PAGE TWO IS THE REAL PAGE TWO, not an invented one: five successes dated 2026-07-20, each an older run of a name
    // page one already carries. Fetched from the same URL the handler reads, stored beside the receipt, and asserted
    // byte-identical below, so this is an instance test in both directions rather than a rule test wearing its clothes.
    stubPaged({ 1: doc.raw_bodies.check_runs, 2: PAGE_TWO });
    const out = (await handleCodePatchVerify({ patch: PATCH })) as Record<string, unknown>;
    expect(out.conclusion).toBe("success");
    expect(out.passed).toBe(true);
    expect(String(out.answer)).not.toContain("incomplete within the three-call budget");
    // THE RECEIPT STILL CARRIES THE BYTES GITHUB SERVED. raw_bodies.check_runs must be page one exactly as returned -
    // a verifier has to be able to re-fetch that URL and hash the same bytes - and page two is recorded beside it with
    // the URL it came from. A merged synthetic body under a field named "raw" would be a body nobody can check.
    const receipt = out.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    expect(stored.found).toBe(true);
    const pinned = JSON.parse(stored.evidence!.toString("utf8")) as { raw_bodies: { check_runs: string; check_runs_additional_pages?: { url: string; body: string }[] } };
    expect(pinned.raw_bodies.check_runs).toBe(doc.raw_bodies.check_runs);
    expect(pinned.raw_bodies.check_runs_additional_pages?.length).toBe(1);
    expect(pinned.raw_bodies.check_runs_additional_pages![0].url).toContain("page=2");
    expect(pinned.raw_bodies.check_runs_additional_pages![0].body).toBe(PAGE_TWO);
  });
  it("a commit with more runs than three pages hold is PENDING and says so", async () => {
    // The honest fallback, pinned rather than assumed: when the endpoint declares more runs than the cap can read,
    // the coverage term forces pending and the answer states the limitation.
    const page1 = JSON.parse(doc.raw_bodies.check_runs) as { check_runs: unknown[] };
    stubPaged({ 1: JSON.stringify({ total_count: 1000, check_runs: page1.check_runs }), 2: JSON.stringify({ total_count: 1000, check_runs: page1.check_runs }), 3: JSON.stringify({ total_count: 1000, check_runs: page1.check_runs }) });
    const out = (await handleCodePatchVerify({ patch: PATCH })) as Record<string, unknown>;
    expect(out.conclusion).toBe("pending");
    expect(out.passed).toBe(false);
    expect(String(out.answer)).toContain("incomplete within the three-call budget");
  });
  it("a run with NO timestamp at all never displaces a timestamped run", () => {
    // Both halves of the ordering rule, pinned. A queued run wins on its created_at (the test below this one); a run
    // carrying no timestamp of any kind is not evidence of anything and must not hide a real failure behind a
    // phantom pending.
    const body = JSON.stringify({ check_runs: [
      { name: "build", status: "completed", conclusion: "failure", started_at: "2026-08-10T00:00:00Z", completed_at: "2026-08-10T00:05:00Z", app: { slug: "github-actions" } },
      { name: "build", status: "queued", conclusion: null, app: { slug: "github-actions" } },
    ] });
    const { conclusions, runs } = parseCheckRuns(body);
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("completed");
    expect(conclusions).toEqual(["failure"]);
  });
});
