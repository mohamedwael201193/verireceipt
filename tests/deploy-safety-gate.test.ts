// 2026-12-23: the deploy path had no containment check, a push whose failure stopped nothing, and an unconditional
// exit 0. It triggers the Render deploy on the BRANCH sha at :95 and only pushes main at :234, so a tree that does not
// contain main is served live while main stays put - 684b3bf was exactly that tree (based on 7370b58 while main was
// bd4f2db, six of its seven files reverting the VENDOR change).
//
// These tests run the REAL gate script and a REAL git repository, not a copy of the logic. Each one asserts the
// fixture's own shape first, so a gate that passes because the fixture was wrong cannot pass here.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const GATE = join(__dirname, "../scripts/deploy-gate.sh");

function run(cwd: string, script: string): { rc: number; out: string } {
  try {
    return { rc: 0, out: execFileSync("bash", ["-c", script], { cwd, encoding: "utf8" }).trim() };
  } catch (error: any) {
    return { rc: typeof error.status === "number" ? error.status : 1, out: String(error.stdout ?? "").trim() };
  }
}

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "gate-test",
      GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
      GIT_COMMITTER_NAME: "gate-test",
      GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
    },
  });
}

function fixture(): { dir: string; base: string; live: string; descendant: string; contaminated: string } {
  const dir = mkdtempSync(join(tmpdir(), "deploy-safety-gate-"));
  gitIn(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-qm", "base");
  const base = gitIn(dir, "rev-parse", "HEAD").trim();
  writeFileSync(join(dir, "b.txt"), "b\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-qm", "live");
  const live = gitIn(dir, "rev-parse", "HEAD").trim();
  writeFileSync(join(dir, "c.txt"), "c\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-qm", "descendant");
  const descendant = gitIn(dir, "rev-parse", "HEAD").trim();
  gitIn(dir, "checkout", "-q", "-b", "contaminated", base);
  writeFileSync(join(dir, "d.txt"), "d\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-qm", "contaminated");
  const contaminated = gitIn(dir, "rev-parse", "HEAD").trim();
  gitIn(dir, "checkout", "-q", "main");
  return { dir, base, live, descendant, contaminated };
}

describe("containment against live main: live main must be an ancestor of the candidate", () => {
  const { dir, base, live, descendant, contaminated } = fixture();

  it("the fixture has the shape the real failure had: live is not an ancestor of the contaminated commit", () => {
    expect(run(dir, `git merge-base --is-ancestor ${live} ${contaminated}`).rc).toBe(1);
    expect(run(dir, `git merge-base --is-ancestor ${base} ${contaminated}`).rc).toBe(0);
  });

  it("allows the live commit itself and anything that descends from it", () => {
    const atLive = run(dir, `. "${GATE}"; deploy_containment_gate ${live} ${live}`);
    expect(atLive.rc).toBe(0);
    expect(atLive.out).toContain("containment ok");
    const ahead = run(dir, `. "${GATE}"; deploy_containment_gate ${live} ${descendant}`);
    expect(ahead.rc).toBe(0);
    expect(ahead.out).toContain(`live main ${live} is an ancestor of ${descendant}`);
  });

  it("REFUSES the 684b3bf shape: a candidate that does not contain live main", () => {
    const r = run(dir, `. "${GATE}"; deploy_containment_gate ${live} ${contaminated}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("NOT an ancestor");
    expect(r.out).toContain(live);
    expect(r.out).toContain(contaminated);
  });

  it("refuses a live main this clone does not have, rather than passing on a failed check", () => {
    const r = run(dir, `. "${GATE}"; deploy_containment_gate 0000000000000000000000000000000000000000 ${contaminated}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("not a commit in this clone");
  });

  it("refuses an empty sha on either side", () => {
    expect(run(dir, `. "${GATE}"; deploy_containment_gate "" ${contaminated}`).rc).toBe(1);
    expect(run(dir, `. "${GATE}"; deploy_containment_gate ${live} ""`).rc).toBe(1);
  });
});

describe("the push status is read, not swallowed", () => {
  const { dir } = fixture();
  it("accepts a zero status", () => {
    const r = run(dir, `. "${GATE}"; deploy_push_gate 0`);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("push ok");
  });
  it("REFUSES a failed push and says main was not moved", () => {
    const r = run(dir, `. "${GATE}"; deploy_push_gate 1`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("FAILED (rc=1)");
    expect(r.out).toContain("Main was not moved");
  });
  it("refuses an unreadable status instead of treating it as success", () => {
    expect(run(dir, `. "${GATE}"; deploy_push_gate ""`).rc).toBe(1);
    expect(run(dir, `. "${GATE}"; deploy_push_gate not-a-number`).rc).toBe(1);
  });
});

describe("a window cannot end successfully while claiming a build that is not serving", () => {
  const { dir, live, descendant } = fixture();
  it("passes when main and the deployed sha are the same, and prints both", () => {
    const r = run(dir, `. "${GATE}"; deploy_final_gate ${live} ${live}`);
    expect(r.rc).toBe(0);
    expect(r.out).toContain(`main is now ${live}`);
    expect(r.out).toContain("MAIN HEAD == DEPLOYED SHA");
  });
  it("FAILS when they differ - the case that used to print MISMATCH and exit 0", () => {
    const r = run(dir, `. "${GATE}"; deploy_final_gate ${live} ${descendant}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("MISMATCH");
    expect(r.out).toContain(live);
    expect(r.out).toContain(descendant);
  });
  it("fails when either sha is unreadable", () => {
    expect(run(dir, `. "${GATE}"; deploy_final_gate "" ${live}`).rc).toBe(1);
    expect(run(dir, `. "${GATE}"; deploy_final_gate ${live} ""`).rc).toBe(1);
  });
});
