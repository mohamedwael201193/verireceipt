// 2026-12-23: the deploy path had no containment check, a push whose failure stopped nothing, and an unconditional
// exit 0. It triggers the Render deploy on the BRANCH sha at :95 and only pushes main at :234, so a tree that does not
// contain main is served live while main stays put - 684b3bf was exactly that tree (based on 7370b58 while main was
// bd4f2db, six of its seven files reverting the VENDOR change).
//
// These tests run the REAL gate script and a REAL git repository, not a copy of the logic. Each one asserts the
// fixture's own shape first, so a gate that passes because the fixture was wrong cannot pass here.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

// Captures stdout AND stderr, and can unset a variable, because the refusals this branch adds are bash parameter
// errors that write to stderr - a runner that only reads stdout would score a refusal as a silent nothing.
function runCapture(
  cwd: string,
  script: string,
  extraEnv: Record<string, string> = {},
  unset: string[] = [],
): { rc: number; out: string } {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  for (const key of unset) delete env[key];
  try {
    const out = execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", env: env as NodeJS.ProcessEnv });
    return { rc: 0, out };
  } catch (error: any) {
    const rc = typeof error.status === "number" ? error.status : 1;
    return { rc, out: String(error.stdout ?? "") + String(error.stderr ?? "") };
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

describe("contains-live: the serving sha must be an ancestor, and an unknown one is a refusal", () => {
  const { dir, base, live, descendant } = fixture();
  it("passes when the serving sha is an ancestor of the candidate", () => {
    const r = run(dir, `. "${GATE}"; deploy_contains_live_gate ${live} ${descendant}`);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("contains-live ok");
  });
  it("REFUSES the revert shape: a candidate that is behind the serving sha", () => {
    const r = run(dir, `. "${GATE}"; deploy_contains_live_gate ${descendant} ${base}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("NOT an ancestor");
  });
  it("REFUSES an unknown serving sha instead of skipping the check and continuing", () => {
    const r = run(dir, `. "${GATE}"; deploy_contains_live_gate 1111111111111111111111111111111111111111 ${descendant}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("not a commit in this clone");
    expect(r.out).not.toContain("skipped");
  });
  it("refuses an empty sha on either side", () => {
    expect(run(dir, `. "${GATE}"; deploy_contains_live_gate "" ${descendant}`).rc).toBe(1);
    expect(run(dir, `. "${GATE}"; deploy_contains_live_gate ${live} ""`).rc).toBe(1);
  });
});

// THE WIRING, TESTED (main 23 Dec 17:58Z): deleting the call at :133 left the suite 11/11 green, which is the decoration
// problem in the instrument that enforces every other rule. This cannot prove behaviour; it stops a silent deletion,
// which is the failure mode that matters.
describe("the script calls the gates, so a deleted call cannot stay green", () => {
  const src = readFileSync(join(__dirname, "../scripts/deploy.sh"), "utf8");
  const lines = src.split("\n");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));

  it("calls all four gates and the contains-live check", () => {
    for (const call of [
      'deploy_containment_gate "$LIVE_MAIN" "$FULL"',
      'deploy_contains_live_gate "$LIVE_SHA" "$FULL"',
      'deploy_push_gate "$PUSH_RC"',
      'deploy_final_gate "$MAIN_AFTER" "$FULL"',
    ]) {
      expect(at(call), `missing call: ${call}`).toBeGreaterThan(-1);
    }
  });

  it("calls containment BEFORE the Render trigger", () => {
    const containment = at('deploy_containment_gate "$LIVE_MAIN" "$FULL"');
    const trigger = at("== trigger deploy of");
    expect(containment).toBeGreaterThan(-1);
    expect(trigger).toBeGreaterThan(-1);
    expect(containment).toBeLessThan(trigger);
  });

  it("sources the gate from origin/main, never from the worktree copy", () => {
    expect(src).toContain("git show origin/main:scripts/deploy-gate.sh");
    expect(src).not.toContain('GATE_LIB="${REPO}/scripts/deploy-gate.sh"');
  });

  it("no longer skips the contains-live check when the serving sha is unknown", () => {
    expect(src).not.toContain("contains-live check skipped");
  });

  it("the bootstrap path is GONE, so the gate can only come from main", () => {
    // 24 Dec: main carries all four gates now, so the bootstrap could not fire again and its line promised a deletion
    // that no commit made. Deleted outright rather than left as dead code a later reader would trust.
    expect(src).not.toContain("BOOTSTRAP_GATE_SHA");
    expect(src).not.toContain("BOOTSTRAP GATE FIRED");
    expect(src).not.toContain("command -v deploy_containment_gate");
  });

  it("refuses when the running script is not the repo's own script, naming the path that ran", () => {
    // reviewer 24 Dec: content is pinned (HEAD must equal the sha, the gate file is checked clean), but nothing
    // verified the version of the SCRIPT doing the verifying. An 18 December copy runs its own checks and silently
    // skips the ones it does not carry. This is the refusal that makes the wrong file unable to run at all.
    const dir = mkdtempSync(join(tmpdir(), "deploy-self-"));
    const copy = join(dir, "deploy.sh");
    writeFileSync(copy, src);
    const repo = join(__dirname, "..");
    const r = runCapture(repo, `bash ${JSON.stringify(copy)} some-branch abc1234`, { REPO: repo });
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSING: this script is running from");
    expect(r.out).toContain(copy);
    expect(r.out).toContain(join(repo, "scripts", "deploy.sh"));
    // The ordering claim the change makes: the refusal lands BEFORE the epoch clock fetch, so the wrong file cannot
    // even make a network call, let alone reach the trigger.
    expect(r.out).not.toContain("== epoch clock");
  });

  it("refuses when REPO is not set rather than operating in a scratch worktree", () => {
    // It used to default to /tmp/vr/wtAns and `cd` there before anything was checked, so a window launched without
    // REPO silently operated in whatever worktree happened to sit at that path.
    const repo = join(__dirname, "..");
    const r = runCapture(repo, `bash ${JSON.stringify(join(repo, "scripts", "deploy.sh"))} some-branch abc1234`, {}, ["REPO"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("REPO must be set");
  });

  it("prints the repo and the script as the first two lines of the record, before any network call", () => {
    // Behavioural, not a read of the source: a stub curl on PATH means the run can get past the clock without a
    // network, and the assertions are on what the record actually printed and in what order.
    const repo = join(__dirname, "..");
    const bin = mkdtempSync(join(tmpdir(), "deploy-bin-"));
    const stub = join(bin, "curl");
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\necho \'{"current_epoch":265,"epoch_duration_seconds":10800,"next_epoch_at":"2026-12-24T13:51:15Z","time_until_next_epoch_seconds":5000}\'\n',
      { mode: 0o755 },
    );
    const r = runCapture(repo, `PATH=${JSON.stringify(bin)}:$PATH bash ${JSON.stringify(join(repo, "scripts", "deploy.sh"))} some-branch abc1234`, { REPO: repo });
    const record = r.out.split("\n").filter((line) => line.startsWith("== "));
    expect(record.length).toBeGreaterThanOrEqual(3);
    expect(record[0].startsWith("== repo: ")).toBe(true);
    expect(record[1].startsWith("== script: ")).toBe(true);
    expect(record[1].endsWith("/scripts/deploy.sh")).toBe(true);
    expect(record[2].startsWith("== now ")).toBe(true);
    expect(record[3]).toBe("== epoch clock");
  });

  function fixtureRepo(): { dir: string; full: string; sha7: string } {
    const dir = mkdtempSync(join(tmpdir(), "deploy-repo-"));
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "deploy.sh"), readFileSync(join(__dirname, "../scripts/deploy.sh")));
    writeFileSync(join(dir, "scripts", "deploy-gate.sh"), readFileSync(join(__dirname, "../scripts/deploy-gate.sh")));
    gitIn(dir, "init", "-q", "-b", "main");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "init");
    const full = gitIn(dir, "rev-parse", "HEAD").trim();
    const sha7 = gitIn(dir, "rev-parse", "--short=7", "HEAD").trim();
    gitIn(dir, "remote", "add", "origin", dir);
    gitIn(dir, "fetch", "-q", "origin");
    gitIn(dir, "checkout", "-q", "-b", "b1");
    return { dir, full, sha7 };
  }

  function stubCurl(dir: string, full: string): string {
    const bin = mkdtempSync(join(tmpdir(), "deploy-bin-"));
    const stub = join(bin, "curl");
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\nif [[ "$*" == *"/health"* ]]; then echo \'{"git_sha":"' + full + '"}\'; else echo \'{"current_epoch":265,"epoch_duration_seconds":10800,"next_epoch_at":"2026-12-24T13:51:15Z","time_until_next_epoch_seconds":5000}\'; fi\n',
      { mode: 0o755 },
    );
    return bin;
  }

  it("refuses a dirty executing script, which a path check alone cannot see", () => {
    // reviewer 24 Dec: the self-check compares resolved PATHS, so an uncommitted edit to the repo's own
    // scripts/deploy.sh passed it, and so did a symlink at that path. `git checkout` leaves a modified tracked file
    // alone when the branch is already checked out, so HEAD == sha does not cover it either.
    const dir = mkdtempSync(join(tmpdir(), "deploy-repo-"));
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "deploy.sh"), readFileSync(join(__dirname, "../scripts/deploy.sh")));
    writeFileSync(join(dir, "scripts", "deploy-gate.sh"), readFileSync(join(__dirname, "../scripts/deploy-gate.sh")));
    gitIn(dir, "init", "-q", "-b", "main");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "init");
    const full = gitIn(dir, "rev-parse", "HEAD").trim();
    const sha7 = gitIn(dir, "rev-parse", "--short=7", "HEAD").trim();
    // The script fetches origin and sources the gate from origin/main, so the fixture is its own origin: a remote
    // pointing at the same directory fetches cleanly and creates refs/remotes/origin/main.
    gitIn(dir, "remote", "add", "origin", dir);
    gitIn(dir, "fetch", "-q", "origin");
    gitIn(dir, "checkout", "-q", "-b", "b1");
    // The fixture's own shape first: the branch is checked out and the file is committed clean.
    expect(gitIn(dir, "status", "--porcelain").trim()).toBe("");
    writeFileSync(join(dir, "scripts", "deploy.sh"), readFileSync(join(dir, "scripts", "deploy.sh"), "utf8") + "\n# uncommitted edit\n");
    expect(gitIn(dir, "status", "--porcelain")).toContain("scripts/deploy.sh");
    const bin = mkdtempSync(join(tmpdir(), "deploy-bin2-"));
    const stub = join(bin, "curl");
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\nif [[ "$*" == *"/health"* ]]; then echo \'{"git_sha":"' + full + '"}\'; else echo \'{"current_epoch":265,"epoch_duration_seconds":10800,"next_epoch_at":"2026-12-24T13:51:15Z","time_until_next_epoch_seconds":5000}\'; fi\n',
      { mode: 0o755 },
    );
    const r = runCapture(dir, `PATH=${JSON.stringify(bin)}:$PATH WINDOW_CLASS=mid-epoch bash ${JSON.stringify(join(dir, "scripts", "deploy.sh"))} b1 ${sha7} /tmp/vr/verify.sh`, { REPO: dir });
    expect(r.rc).toBe(1);
    expect(r.out).toContain("has uncommitted changes, so it is not the reviewed copy at");
    expect(r.out).toContain(full);
    // And it is refused before the trigger, which is the only place it matters.
    expect(r.out).not.toContain("== trigger deploy of");
  });
  it("refuses an edit hidden from git by --assume-unchanged, which the diff check alone cannot see", () => {
    // The reviewer's second bypass: the index flag makes git report no difference while the bytes on disk are edited.
    // hash-object reads the file itself, so the flag cannot hide it.
    const { dir, full, sha7 } = fixtureRepo();
    gitIn(dir, "update-index", "--assume-unchanged", "scripts/deploy.sh");
    writeFileSync(join(dir, "scripts", "deploy.sh"), readFileSync(join(dir, "scripts", "deploy.sh"), "utf8") + "\n# hidden edit\n");
    // The fixture's own shape first: git really does report nothing, which is the whole reason this needs a second check.
    expect(run(dir, "git status --porcelain").out.trim()).toBe("");
    expect(run(dir, "git diff --quiet HEAD -- scripts/deploy.sh").rc).toBe(0);
    const r = runCapture(dir, `PATH=${JSON.stringify(stubCurl(dir, full))}:$PATH WINDOW_CLASS=mid-epoch bash ${JSON.stringify(join(dir, "scripts", "deploy.sh"))} b1 ${sha7} /tmp/vr/verify.sh`, { REPO: dir });
    expect(r.rc).toBe(1);
    expect(r.out).toContain("is not the committed script at");
    // It is the hash refusal that stopped it, not some later gate: containment never ran, so the message above is the
    // reason and not a coincidence of ordering.
    expect(r.out).not.toContain("== containment ok");
    expect(r.out).not.toContain("== trigger deploy of");
  });

  it("refuses an edit hidden from git by --skip-worktree, the same bypass by another name", () => {
    const { dir, full, sha7 } = fixtureRepo();
    gitIn(dir, "update-index", "--skip-worktree", "scripts/deploy.sh");
    writeFileSync(join(dir, "scripts", "deploy.sh"), readFileSync(join(dir, "scripts", "deploy.sh"), "utf8") + "\n# hidden edit\n");
    expect(run(dir, "git status --porcelain").out.trim()).toBe("");
    expect(run(dir, "git diff --quiet HEAD -- scripts/deploy.sh").rc).toBe(0);
    const r = runCapture(dir, `PATH=${JSON.stringify(stubCurl(dir, full))}:$PATH WINDOW_CLASS=mid-epoch bash ${JSON.stringify(join(dir, "scripts", "deploy.sh"))} b1 ${sha7} /tmp/vr/verify.sh`, { REPO: dir });
    expect(r.rc).toBe(1);
    expect(r.out).toContain("is not the committed script at");
    // It is the hash refusal that stopped it, not some later gate: containment never ran, so the message above is the
    // reason and not a coincidence of ordering.
    expect(r.out).not.toContain("== containment ok");
    expect(r.out).not.toContain("== trigger deploy of");
  });

});
