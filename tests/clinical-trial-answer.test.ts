import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/clinical-trial-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
import { answerClinicalTrial, deadlineYear, nctIdFromText, parseTrial, resolveTrial, trialQuestionKind, assertWellFormedTrialId, type TrialRecord } from "../src/handlers/clinicalTrial";
import { handleAcademicSearch } from "../src/handlers/academicSearch";

// Real ClinicalTrials.gov API v2 responses, captured 2026-12-07 for the same field set the handler asks for.
const recruiting = readFileSync(join(__dirname, "fixtures/clinical-trial/NCT06441331.json"), "utf8");
const recruiting2 = readFileSync(join(__dirname, "fixtures/clinical-trial/NCT07098988.json"), "utf8");
const notFoundBody = readFileSync(join(__dirname, "fixtures/clinical-trial/NCT99999999-not-found.json"), "utf8");
const NOW = new Date("2026-12-07T16:30:00Z");

function record(over: Partial<TrialRecord> = {}): TrialRecord {
  return {
    nct_id: "NCT00000000", title: "t", overall_status: "RECRUITING", phase: ["PHASE1"], study_type: "INTERVENTIONAL",
    enrollment_count: 10, enrollment_type: "ACTUAL", lead_sponsor: "s", conditions: null, interventions: null,
    primary_completion_date: "2028-06", completion_date: "2034-04", start_date: null, has_results: false,
    results_first_post_date: null, last_update_post_date: "2026-12-03", why_stopped: null, ...over,
  };
}

describe("ACADEMIC_SEARCH_GENERAL: trial questions are answered from the registry", () => {
  it.each([
    ["Will NCT06441331 trial results show efficacy?", "NCT06441331"],
    ["Will CatalYm GmbH trial NCT07098988 complete recruitment?", "NCT07098988"],
    ["will nct05176483 recruit patients", "NCT05176483"],
    ["is malapterusus electricus scaleless?", null],
    ["hi", null],
  ])("reads %j as the trial id %j", (text, expected) => {
    expect(nctIdFromText(text)).toBe(expected);
  });

  it("refuses an NCT id that is not eight digits", () => {
    expect(() => assertWellFormedTrialId("will NCT6441 trial recruit?")).toThrow();
  });

  it.each([
    ["Will NCT06441331 trial results show efficacy?", "efficacy"],
    ["Will Pumitamig trial NCT07293351 show efficacy?", "efficacy"],
    ["Will Bristol-Myers Squibb trial NCT07100080 succeed?", "efficacy"],
    ["Will CatalYm GmbH trial NCT07098988 complete recruitment?", "recruitment"],
    ["Will GlaxoSmithKline's ibrexafungerp trial enroll pregnant subjects?", "recruitment"],
    ["Will Merck's GEJ trial NCT06445972 advance to Phase 2?", "timing_or_phase"],
    ["Will Genentech's DME trial NCT07425522 complete Phase 1?", "timing_or_phase"],
  ])("reads %j as a %s question", (text, kind) => {
    expect(trialQuestionKind(text)).toBe(kind);
  });

  it("reads the record's own fields and leaves absent ones null", () => {
    const r = parseTrial(recruiting);
    expect(r.nct_id).toBe("NCT06441331");
    expect(r.overall_status).toBe("RECRUITING");
    expect(r.lead_sponsor).toBe("ITM Solucin GmbH");
    expect(r.primary_completion_date).toBe("2028-06");
    expect(r.completion_date).toBe("2034-04");
    expect(r.last_update_post_date).toBe("2026-12-03");
    expect(Array.isArray(r.conditions)).toBe(true);
  });

  it("never resolves an efficacy question, whatever the status", () => {
    for (const status of ["RECRUITING", "COMPLETED", "TERMINATED"]) {
      const res = resolveTrial(record({ overall_status: status, has_results: true }), "efficacy", "will it show efficacy", NOW);
      expect(res.outcome).toBe("unresolved");
      expect(res.resolved_yes).toBeNull();
      expect(res.settled_by).toMatch(/not whether results showed efficacy/);
    }
  });

  it("settles recruitment only from a status that means recruitment closed or failed", () => {
    expect(resolveTrial(record({ overall_status: "COMPLETED" }), "recruitment", "complete recruitment", NOW).outcome).toBe("yes");
    expect(resolveTrial(record({ overall_status: "ACTIVE_NOT_RECRUITING" }), "recruitment", "recruit", NOW).outcome).toBe("yes");
    expect(resolveTrial(record({ overall_status: "TERMINATED" }), "recruitment", "recruit", NOW).outcome).toBe("no");
    const open = resolveTrial(record({ overall_status: "RECRUITING" }), "recruitment", "recruit", NOW);
    expect(open.outcome).toBe("unresolved");
    expect(open.settled_by).toContain("RECRUITING");
  });

  it("never resolves a deadline that has not passed, whatever the completion date says", () => {
    expect(deadlineYear("complete by 2027")).toBe(2027);
    expect(deadlineYear("complete Phase 1")).toBeNull();
    // A year that is part of the trial's name is not a deadline.
    expect(deadlineYear("Will Merck's 2023 GEJ trial advance to Phase 3?")).toBeNull();
    // The regression case: completion 2034-04 against "by 2026" on 2026-12-07 used to answer "no" and say the date had
    // passed. It has not passed, so nothing is settled.
    const late = resolveTrial(record({ completion_date: "2034-04" }), "timing_or_phase", "complete by 2026", NOW);
    expect(late.outcome).toBe("unresolved");
    expect(late.resolved_yes).toBeNull();
    expect(late.settled_by).not.toContain("has passed");
    expect(late.settled_by).toContain("has not arrived");
    const future = resolveTrial(record({ completion_date: "2034-04" }), "timing_or_phase", "complete by 2027", NOW);
    expect(future.outcome).toBe("unresolved");
    const early = resolveTrial(record({ overall_status: "COMPLETED", completion_date: "2026-05" }), "timing_or_phase", "complete by 2027", NOW);
    expect(early.outcome).toBe("yes");
    // A deadline that has genuinely passed is the only case that can resolve "no".
    const passed = resolveTrial(record({ overall_status: "TERMINATED", completion_date: "2025-03" }), "timing_or_phase", "complete by 2024", NOW);
    expect(passed.outcome).toBe("no");
    expect(passed.settled_by).toContain("has passed");
  });

  it("reads a day-precision completion date, which is what the registry usually returns", () => {
    const day = resolveTrial(record({ overall_status: "COMPLETED", completion_date: "2024-03-31" }), "timing_or_phase", "complete by 2025", NOW);
    expect(day.outcome).toBe("yes");
    const dayLate = resolveTrial(record({ completion_date: "2031-03-31" }), "timing_or_phase", "complete by 2030", NOW);
    expect(dayLate.outcome).toBe("unresolved");
    expect(dayLate.settled_by).toContain("2031-03-31");
  });

  it("settles a phase the record already shows from the phase field, not from dates", () => {
    const res = resolveTrial(record({ overall_status: "ACTIVE_NOT_RECRUITING", phase: ["PHASE3"], completion_date: "2034-04" }),
      "timing_or_phase", "Will Merck GEJ trial advance to Phase 3 by 2025?", NOW);
    expect(res.outcome).toBe("unresolved");
    expect(res.resolved_yes).toBeNull();
    expect(res.settled_by).toContain("PHASE3");
    expect(res.settled_by).not.toContain("has passed");
  });

  it("describes a status that is neither open nor failed in its own words", () => {
    for (const status of ["UNKNOWN", "WITHHELD", "NOT_YET_RECRUITING"]) {
      const res = resolveTrial(record({ overall_status: status }), "recruitment", "recruit", NOW);
      expect(res.outcome).toBe("unresolved");
      expect(res.settled_by).not.toContain("still open");
      expect(res.settled_by).toContain(status);
    }
    const suspended = resolveTrial(record({ overall_status: "SUSPENDED" }), "recruitment", "recruit", NOW);
    expect(suspended.outcome).toBe("unresolved");
    expect(suspended.resolved_yes).toBeNull();
    expect(suspended.settled_by).not.toContain("did not complete");
    expect(suspended.settled_by).toContain("paused");
  });

  it("answers with the record, naming the exact status beside the resolution", async () => {
    const out: any = await answerClinicalTrial("NCT06441331", "Will NCT06441331 trial results show efficacy?", async () => ({ url: "https://clinicaltrials.gov/api/v2/studies/NCT06441331", raw: recruiting, fetchedAt: "2026-12-07T00:00:00Z" }));
    expect(out.nct_id).toBe("NCT06441331");
    expect(out.overall_status).toBe("RECRUITING");
    expect(out.question_kind).toBe("efficacy");
    expect(out.outcome).toBe("unresolved");
    expect(out.registry_state).toBe("record_found");
    expect(String(out.answer)).toContain("RECRUITING");
    expect(String(out.answer)).toContain("not efficacy");
  });

  it("a 404 becomes an answer: the absence is the measurement", async () => {
    vi.stubGlobal("fetch", async () => new Response(notFoundBody, { status: 404 }));
    const out: any = await answerClinicalTrial("NCT99999999", "Will NCT99999999 trial recruit?");
    expect(out.registry_state).toBe("no_record_for_id");
    expect(out.outcome).toBe("unresolved");
    expect(out.resolved_yes).toBeNull();
    expect(out.nct_id).toBe("NCT99999999");
    expect(String(out.answer)).toContain("NCT99999999");
  });

  it("routes a trial-shaped question to the registry and never to the literature index", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(typeof input === "string" ? input : (input as { url: string }).url);
      calls.push(url);
      if (url.includes("clinicaltrials.gov")) return new Response(recruiting2, { status: 200 });
      return new Response(JSON.stringify({ results: [], meta: { count: 0 } }), { status: 200 });
    });
    const trial: any = await handleAcademicSearch({ query: "Will CatalYm GmbH trial NCT07098988 complete recruitment?" });
    expect(trial.nct_id).toBe("NCT07098988");
    expect(calls.some(u => u.includes("clinicaltrials.gov"))).toBe(true);
    expect(calls.every(u => !u.includes("crossref"))).toBe(true);
  });

  it("leaves a question that merely mentions an id on the literature path", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(typeof input === "string" ? input : (input as { url: string }).url);
      calls.push(url);
      return new Response(JSON.stringify({ message: { "total-results": 0, items: [] } }), { status: 200 });
    });
    // The literature call is what this asserts: if handleAcademicSearch throws before making it, the expectation fails.
    await handleAcademicSearch({ query: "How many papers cite NCT07098988?" }).catch(() => undefined);
    expect(calls.some(u => u.includes("crossref"))).toBe(true);
    expect(calls.every(u => !u.includes("clinicaltrials.gov"))).toBe(true);
  });

  it("does not turn a malformed id into a refusal before the literature path sees it", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(typeof input === "string" ? input : (input as { url: string }).url);
      calls.push(url);
      return new Response(JSON.stringify({ message: { "total-results": 0, items: [] } }), { status: 200 });
    });
    const out = await handleAcademicSearch({ query: "What does trial NCT6441 show?" }).catch((e) => e);
    expect(out).not.toMatchObject({ status: 400 });
    expect(calls.some(u => u.includes("crossref"))).toBe(true);
    expect(calls.every(u => !u.includes("clinicaltrials.gov"))).toBe(true);
  });
});
