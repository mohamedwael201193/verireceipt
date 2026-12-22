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
  it("allows the boundary instant itself and refuses a negative clock", () => {
    expect(gate("pre-edge", 0).rc).toBe(0);
    expect(gate("pre-edge", -1).rc).toBe(1);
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
