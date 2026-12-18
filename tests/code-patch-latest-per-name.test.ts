import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/code-patch-latest-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { aggregateConclusions, parseCheckRuns, parseCommitStatus } from "../src/handlers/codePatchVerify";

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
  it("the aggregate for this commit is success, which is what the ask asked", () => {
    const checks = parseCheckRuns(doc.raw_bodies.check_runs);
    const status = parseCommitStatus(doc.raw_bodies.commit_status);
    expect(aggregateConclusions([...checks.conclusions, ...status.conclusions])).toBe("success");
  });
});
