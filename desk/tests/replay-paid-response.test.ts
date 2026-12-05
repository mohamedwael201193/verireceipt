// The replay script's corruption and freshness cases, built by fixtures/make-replay-cases.py
// so the tests assert the same cases the review documented instead of restating the mutations.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const desk = resolve(__dirname, "..");
const repo = resolve(desk, "..");
const cli = join(desk, "scripts", "replay-paid-response.ts");
const builder = join(desk, "tests", "fixtures", "make-replay-cases.py");
let casesDir = "";

beforeAll(() => {
  casesDir = mkdtempSync(join(tmpdir(), "vr-replay-cases-"));
  const built = spawnSync("python3", [builder, casesDir], { cwd: repo, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`case builder failed (python3 and desk deps are required): ${built.stderr}`);
}, 180_000);

afterAll(() => { if (casesDir) rmSync(casesDir, { recursive: true, force: true }); });

function replay(dir: string) {
  return spawnSync(process.execPath, ["--import", "tsx", cli, dir], { cwd: desk, encoding: "utf8" });
}

describe("replay-paid-response.ts against the review's cases", () => {
  it("c1: a filing_count that contradicts the filings holds", () => {
    const r = replay(join(casesDir, "c1-filing-count"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · answer shape is consistent");
  });

  it("c2: an authorization amount above the ceiling holds on both amount checks", () => {
    const r = replay(join(casesDir, "c2-authorization-amount"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · receipt and signed authorization are within the frozen per-call ceiling");
    expect(r.stdout).toContain("HOLD · receipt amount and payer match the signed authorization");
  });

  it("c3: a plan edited without re-cutting the hash holds", () => {
    const r = replay(join(casesDir, "c3-plan-hash-stale"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · plan hash matches plan.sha256");
  });

  it("c4: a replaced signal_hash stays green offline, because that binding is online-only", () => {
    const r = replay(join(casesDir, "c4-signal-hash"));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("REPLAY OK (offline)");
  });

  it("c5: a plan swapped with a re-cut hash holds on the nonce binding", () => {
    const r = replay(join(casesDir, "c5-plan-swap-recut-hash"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("PASS · plan hash matches plan.sha256");
    expect(r.stdout).toContain("HOLD · saved authorization nonce binds the frozen plan hash");
  });

  it("c6: a receipt dated an hour after the plan holds on freshness", () => {
    const r = replay(join(casesDir, "c6-receipt-stale"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · receipt was issued after the plan and inside its freshness bound");
  });

  it("c7: a receipt dated in the future holds on freshness", () => {
    const r = replay(join(casesDir, "c7-receipt-future"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · receipt was issued after the plan and inside its freshness bound");
  });

  it("c8: a receipt dated before the plan holds on freshness", () => {
    const r = replay(join(casesDir, "c8-receipt-before-plan"));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("HOLD · receipt was issued after the plan and inside its freshness bound");
  });

  it("both committed run folders replay green offline", () => {
    for (const name of ["msft-2025-10q", "nvidia-2025-10q"]) {
      const r = replay(join(desk, "research-runs", name));
      expect(r.status, `${name}: ${r.stdout}`).toBe(0);
      expect(r.stdout).toContain("REPLAY OK (offline)");
    }
  });
});
