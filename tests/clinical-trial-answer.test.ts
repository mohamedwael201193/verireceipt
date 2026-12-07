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

  it("settles a named deadline only against the record's own dates", () => {
    expect(deadlineYear("complete by 2027")).toBe(2027);
    expect(deadlineYear("complete Phase 1")).toBeNull();
    const late = resolveTrial(record({ completion_date: "2034-04" }), "timing_or_phase", "complete by 2026", NOW);
    expect(late.outcome).toBe("no");
    const future = resolveTrial(record({ completion_date: "2034-04" }), "timing_or_phase", "complete by 2027", NOW);
    expect(future.outcome).toBe("unresolved");
    const early = resolveTrial(record({ overall_status: "COMPLETED", completion_date: "2026-05" }), "timing_or_phase", "complete by 2027", NOW);
    expect(early.outcome).toBe("yes");
  });

  it("answers with the record, naming the exact status beside the resolution", async () => {
    const out: any = await answerClinicalTrial("NCT06441331", "Will NCT06441331 trial results show efficacy?", async () => ({ raw: recruiting }));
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

  it("routes an NCT question to the registry and leaves a literature question on the literature path", async () => {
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
    calls.length = 0;
    try { await handleAcademicSearch({ query: "is malapterusus electricus scaleless?" }); } catch { /* the literature path may refuse an empty index; the routing is what is under test */ }
    expect(calls.every(u => !u.includes("clinicaltrials.gov"))).toBe(true);
  });
});
