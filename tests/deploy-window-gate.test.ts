// 2026-12-21: the deploy gate encoded ONE class - "a window is the last quarter hour before the boundary" - so a
// legitimate mid-epoch deploy was refused by construction and the only way to use the other class was a boolean
// override. On 5d049a0 at 12:15Z that is exactly what happened: the gate refused, the override was taken, and the gate
// proved nothing while reading as protection.
//
// These tests run the REAL gate script, not a copy of its logic, by sourcing it and calling the function. The one that
// matters is "mid-epoch ten minutes from an edge is REFUSED": if that passes trivially the new class is decoration.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const GATE = join(__dirname, "../scripts/deploy-gate.sh");

function gate(cls: string, left: number, dur?: number): { rc: number; out: string } {
  const args = dur === undefined ? `${left}` : `${left} ${dur}`;
  const script = `. "${GATE}"; deploy_window_gate "${cls}" ${args}`;
  try {
    return { rc: 0, out: execFileSync("bash", ["-c", script], { encoding: "utf8" }).trim() };
  } catch (error: any) {
    return { rc: typeof error.status === "number" ? error.status : 1, out: String(error.stdout ?? "").trim() };
  }
}

function override(cls: string, why: string): { rc: number; out: string } {
  const script = `. "${GATE}"; deploy_override_gate "${cls}" "${why}"`;
  try {
    return { rc: 0, out: execFileSync("bash", ["-c", script], { encoding: "utf8" }).trim() };
  } catch (error: any) {
    return { rc: typeof error.status === "number" ? error.status : 1, out: String(error.stdout ?? "").trim() };
  }
}

function sanity(nextIso: string, nowIso: string): { rc: number; out: string } {
  const now = Math.floor(Date.parse(nowIso) / 1000);
  const script = `. "${GATE}"; deploy_boundary_sanity "${nextIso}" ${now}`;
  try {
    return { rc: 0, out: execFileSync("bash", ["-c", script], { encoding: "utf8" }).trim() };
  } catch (error: any) {
    return { rc: typeof error.status === "number" ? error.status : 1, out: String(error.stdout ?? "").trim() };
  }
}

describe("pre-edge class: the last quarter hour before a boundary", () => {
  it("allows a deploy inside the last quarter hour", () => {
    const r = gate("pre-edge", 781);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("window ok: pre-edge");
  });
  it("refuses a deploy that is not inside it", () => {
    const r = gate("pre-edge", 901);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSING");
  });
  // FLIPPED (reviewer F1, 22 Dec). This case used to assert that a 0 margin was the boundary instant and was ALLOWED.
  // The live endpoint saturates its countdown at 0 instead of going negative, so that assertion made a stopped clock
  // read as a perfect window. A zero margin is an unusable clock; only a strictly positive one is a real boundary.
  it("refuses a zero margin and a negative one, and allows a 1 s margin", () => {
    expect(gate("pre-edge", 0).rc).toBe(1);
    expect(gate("pre-edge", 0).out).toContain("strictly greater than zero");
    expect(gate("pre-edge", -1).rc).toBe(1);
    expect(gate("pre-edge", 1).rc).toBe(0);
  });
});

describe("mid-epoch class: at least 30 minutes clear of both edges", () => {
  it("allows the 5d049a0 case that used to need an override: 5226 s to the boundary", () => {
    const r = gate("mid-epoch", 5226);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("window ok: mid-epoch");
  });
  it("REFUSES a mid-epoch deploy ten minutes from an edge", () => {
    // 600 s to the boundary: the far side is clear (10200 s elapsed), the near side is not. This is the case that
    // makes the class real rather than decorative.
    const r = gate("mid-epoch", 600);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSING");
  });
  it("REFUSES a mid-epoch deploy ten minutes AFTER an edge", () => {
    const r = gate("mid-epoch", 10800 - 600);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSING");
  });
  it("allows exactly 1800 s clear on both sides and refuses 1799", () => {
    expect(gate("mid-epoch", 1800, 3600).rc).toBe(0);
    expect(gate("mid-epoch", 1799, 3600).rc).toBe(1);
  });
});

describe("the class has to be one this gate knows", () => {
  it("refuses an unknown class rather than falling through to allow", () => {
    const r = gate("whenever", 10);
    expect(r.rc).toBe(2);
    expect(r.out).toContain("not one this gate knows");
  });
  it("refuses an empty class", () => {
    expect(gate("", 10).rc).toBe(2);
  });
});

describe("an override must name the class it claims and why the gate disagreed", () => {
  it("refuses a bare override", () => {
    const r = override("", "");
    expect(r.rc).toBe(1);
    expect(r.out).toContain("must name the class it claims");
  });
  it("refuses a class it does not know", () => {
    expect(override("outside-window", "because I said so").rc).toBe(1);
  });
  it("records the claimed class and the reason when both are given", () => {
    const r = override("mid-epoch", "a sentence change with no scoring row, 40 min clear");
    expect(r.rc).toBe(0);
    expect(r.out).toContain("Declared class: mid-epoch");
    expect(r.out).toContain("Operator's reason: a sentence change");
  });
});

// 2026-12-22, the live defect: the epoch endpoint saturated its countdown at 0 while next_epoch_at stayed at
// 2026-12-22T07:42:25Z, thirty-eight minutes in the past. The clamp is why these cases matter: a 0 reaches the class
// rule as "the boundary instant" and the pre-edge class ALLOWS it, so the class rule alone cannot tell a stuck clock
// from a perfect window. The first case below is the live value, fed as it was served.
describe("a boundary in the past is an error, not a margin", () => {
  it("refuses the value the live clock actually served on 22 Dec: 07:42:25Z read at 08:20:10Z", () => {
    const r = sanity("2026-12-22T07:42:25Z", "2026-12-22T08:20:10Z");
    expect(r.rc).toBe(1);
    expect(r.out).toContain("is already 2265s in the past");
    expect(r.out).toContain("cannot be overridden");
  });
  it("allows a boundary that is genuinely ahead of the clock", () => {
    const r = sanity("2026-12-22T10:42:25Z", "2026-12-22T10:30:00Z");
    expect(r.rc).toBe(0);
    expect(r.out).toContain("boundary ok");
    expect(r.out).toContain("745s ahead of now");
  });
  it("allows the boundary instant itself, which the pre-edge class already treats as in-window", () => {
    expect(sanity("2026-12-22T10:42:25Z", "2026-12-22T10:42:25Z").rc).toBe(0);
  });
  it("refuses a boundary it cannot read rather than letting it through", () => {
    const r = sanity("not-a-time", "2026-12-22T10:30:00Z");
    expect(r.rc).toBe(1);
    expect(r.out).toContain("not a time this gate can read");
  });
  it("refuses a missing boundary", () => {
    expect(sanity("", "2026-12-22T10:30:00Z").rc).toBe(1);
  });
  // With F1 in place the class rule refuses a clamped 0 on its own, so the sanity check is no longer the only thing
  // standing between a stopped clock and a green line - it is the thing that names WHY, and it still catches the case
  // the class rule cannot: a countdown that is positive and wrong, measured against a boundary that has already passed.
  it("shows the class rule now refuses the saturated clock, and the sanity check names the reason", () => {
    const r = gate("pre-edge", 0);
    expect(r.rc).toBe(1);
    expect(r.out).toContain("strictly greater than zero");
    const past = sanity("2026-12-22T07:42:25Z", "2026-12-22T08:20:10Z");
    expect(past.rc).toBe(1);
    expect(past.out).toContain("already 2265s in the past");
  });
});
