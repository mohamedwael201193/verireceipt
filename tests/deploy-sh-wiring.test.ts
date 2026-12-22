// REVIEWER F2 (22 Dec): everything the gate branch fixes lives in deploy.sh's WIRING, and none of it was under test.
// The 12 cases prove deploy_window_gate and deploy_override_gate in isolation; a deploy.sh that called them and then
// ignored the answer - or that skipped the override rule - passed all 12. Forcing GATE_RC=0 was a green run.
//
// These cases run the REAL deploy.sh with a fake curl on PATH, so the assertions are about what the script does rather
// than about what its helpers return. The fake curl answers the epoch endpoint and records every call, which is how we
// can assert the one thing that matters most: a refused gate never reaches the Render deploy API.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DEPLOY = join(__dirname, "../scripts/deploy.sh");

/** margin = seconds the fake clock reports to the boundary. */
function harness(margin: number) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-wiring-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "curl.log");
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n` +
      `printf '%s' '{"current_epoch":248,"next_epoch_at":"'"$(date -u -d "+${margin} seconds" +%Y-%m-%dT%H:%M:%SZ)"'","time_until_next_epoch_seconds":${margin},"settlement_epoch":248}'\n`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  const verify = join(dir, "verify.sh");
  writeFileSync(verify, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(verify, 0o755);
  return { dir, bin, log, verify };
}

function run(margin: number, extra: Record<string, string> = {}) {
  const h = harness(margin);
  const env: Record<string, string> = {
    PATH: `${h.bin}:${process.env.PATH ?? ""}`,
    REPO: h.dir,
    VERIFY: h.verify,
    CURLRC: join(h.dir, "curlrc"),
    HOME: process.env.HOME ?? "/tmp",
    ...extra,
  };
  let out = "";
  let rc = 0;
  try {
    out = execFileSync("bash", [DEPLOY, "some-branch", "abc1234"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error: any) {
    rc = typeof error.status === "number" ? error.status : 1;
    out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  return { rc, out, curlLog: existsSync(h.log) ? readFileSync(h.log, "utf8") : "" };
}

describe("deploy.sh acts on the gate's answer rather than printing it", () => {
  it("refuses a deploy the gate rejected, and never reaches the deploy API", () => {
    const r = run(5000);
    expect(r.rc).not.toBe(0);
    // The gate's own line proves only that the helper was CALLED - deploy.sh echoes it before it decides anything, so
    // asserting it alone passes even when the answer is ignored (verified: with GATE_RC forced to 0 this case stayed
    // green). What proves the wiring is the script's OWN refusal, and that it stopped there rather than running on into
    // the next check.
    expect(r.out).toContain("REFUSING: pre-edge class fires inside the last quarter hour");
    expect(r.out).toContain("REFUSING: the window gate disagreed and no override was declared");
    expect(r.out).not.toContain("serving sha");
    expect(r.curlLog).not.toContain("/deploys");
    expect(r.curlLog).not.toContain("api.render.com");
  });

  it("refuses a bare override with the override rule's own words", () => {
    const r = run(5000, { ALLOW_OUTSIDE_WINDOW: "1" });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("must name the class it claims");
    expect(r.out).not.toContain("serving sha");
    expect(r.curlLog).not.toContain("/deploys");
  });

  it("lets a declared override past the gate and records what was claimed", () => {
    const r = run(5000, {
      ALLOW_OUTSIDE_WINDOW: "1",
      WINDOW_OVERRIDE_CLASS: "mid-epoch",
      WINDOW_OVERRIDE_REASON: "stale clock, 3h cadence boundary 38 min past, offset measured from the rows",
    });
    // It fails later for an unrelated reason in this harness (the fake clock has no serving sha to read), and that is
    // fine: what is asserted is that the gate did not stop it and that the claim was printed.
    expect(r.out).toContain("WARNING: OVERRIDE. Declared class: mid-epoch");
    expect(r.out).toContain("stale clock");
    expect(r.out).toContain("the gate disagreed");
  });

  it("refuses a boundary in the past before the class rule runs", () => {
    const h = harness(0);
    const bin = h.bin;
    // A clock whose boundary is an hour behind: the saturated-clock shape.
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(h.log)}\n` +
        `printf '%s' '{"current_epoch":248,"next_epoch_at":"'"$(date -u -d "-3600 seconds" +%Y-%m-%dT%H:%M:%SZ)"'","time_until_next_epoch_seconds":0,"settlement_epoch":248}'\n`,
    );
    chmodSync(join(bin, "curl"), 0o755);
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      REPO: h.dir,
      VERIFY: h.verify,
      CURLRC: join(h.dir, "curlrc"),
      HOME: process.env.HOME ?? "/tmp",
    };
    let out = "";
    let rc = 0;
    try {
      out = execFileSync("bash", [DEPLOY, "some-branch", "abc1234"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error: any) {
      rc = typeof error.status === "number" ? error.status : 1;
      out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    expect(rc).not.toBe(0);
    // Not the exact second: the fake clock stamps its boundary when curl runs and the gate reads its own clock a moment
    // later, so the offset is 3600 or 3599 depending on where the second boundary falls. Pinning the number would make
    // this case flaky for a reason that has nothing to do with the guard.
    expect(out).toMatch(/is already 36\d\ds in the past/);
    expect(out).toContain("cannot be overridden");
    expect(existsSync(h.log) ? readFileSync(h.log, "utf8") : "").not.toContain("/deploys");
  });
});
