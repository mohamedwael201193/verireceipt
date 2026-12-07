// ACADEMIC_SEARCH_GENERAL, the clinical-trial half.
//
// The drawn pool for this intent is trial questions: "Will NCT06441331 trial results show efficacy?",
// "Will CatalYm GmbH trial NCT07098988 complete recruitment?", "Will Merck's GEJ trial NCT06445972
// advance to Phase 2?". A literature index cannot answer those, so a question carrying an NCT id is
// answered from the trial registry itself and everything else keeps the literature path untouched.
//
// SOURCE: ClinicalTrials.gov API v2, https://clinicaltrials.gov/api/v2/studies/{NCTID}. Public JSON,
// no key, no account, no cost. Probed live 2026-12-07.
//
// What this can and cannot settle. The registry records status, dates, phase and whether results were
// posted. It does not record whether results showed efficacy, so an efficacy question is answered
// unresolved with the record that was read, never guessed into a yes or a no. A recruitment question
// is settled only by a status that means recruitment closed (yes) or that the trial was terminated,
// withdrawn or suspended (no). A timing question is settled only by a completion date already past
// the deadline named, or a completion before it. Anything else is unresolved with the date named.
import { badRequest, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { readPublicBody, publicSourceStatus } from "../core/publicSource";
import { saveReceipt } from "../core/storage";

export const INTENT = "ACADEMIC_SEARCH_GENERAL";
const REGISTRY = "https://clinicaltrials.gov/api/v2/studies";
const FIELDS = [
  "NCTId", "BriefTitle", "OfficialTitle", "OverallStatus", "Phase", "StudyType",
  "EnrollmentCount", "EnrollmentType", "LeadSponsorName", "Condition", "InterventionName",
  "PrimaryCompletionDate", "CompletionDate", "HasResults", "ResultsFirstPostDate",
  "LastUpdatePostDate", "StartDate", "WhyStopped",
].join(",");

export type TrialQuestionKind = "recruitment" | "timing_or_phase" | "efficacy";

/** The NCT id written in the text, or null. A malformed id (NCT and not eight digits) is not read. */
export function nctIdFromText(text: string | undefined): string | null {
  if (typeof text !== "string") return null;
  const m = text.match(/\bNCT\s*(\d{8})\b/i);
  return m ? `NCT${m[1]}` : null;
}

/** What the question asks of the record. Order matters: efficacy wording wins, then recruitment. */
export function trialQuestionKind(text: string): TrialQuestionKind {
  if (/\b(?:efficac\w*|effective|succeed\w*|success\w*|work(?:s|ed)?|approv\w*|show(?:s|ed)?\s+promise|meet\w*\s+its?\s+(?:endpoint|goal))\b/i.test(text)) return "efficacy";
  if (/\b(?:recruit\w*|enrol\w*|accru\w*|participants?|patients?|subjects?)\b/i.test(text) && !/\b(?:complete|completion|finish|end)\s+by\b/i.test(text)) return "recruitment";
  return "timing_or_phase";
}

export interface TrialRecord {
  nct_id: string;
  title: string | null;
  overall_status: string | null;
  phase: string[] | null;
  study_type: string | null;
  enrollment_count: number | null;
  enrollment_type: string | null;
  lead_sponsor: string | null;
  conditions: string[] | null;
  interventions: string[] | null;
  primary_completion_date: string | null;
  completion_date: string | null;
  start_date: string | null;
  has_results: boolean | null;
  results_first_post_date: string | null;
  last_update_post_date: string | null;
  why_stopped: string | null;
}

/** Read the registry body into the fields the answer carries. Every absent field stays null. */
export function parseTrial(body: string): TrialRecord {
  const root = JSON.parse(body) as Record<string, any>;
  const p = root.protocolSection ?? {};
  const id = p.identificationModule ?? {};
  const st = p.statusModule ?? {};
  const sp = p.sponsorCollaboratorsModule ?? {};
  const de = p.designModule ?? {};
  const ar = p.armsInterventionsModule ?? {};
  const cond = p.conditionsModule ?? {};
  const date = (v: any): string | null => (v?.date && typeof v.date === "string" ? v.date : null);
  const str = (v: any): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
  const list = (v: any, key: string): string[] | null => {
    if (!Array.isArray(v)) return null;
    const out = v.map((x: any) => (typeof x === "string" ? x : x?.[key])).filter((x: any) => typeof x === "string" && x !== "");
    return out.length ? out : null;
  };
  const nctId = str(id.nctId);
  if (!nctId) throw upstreamUnavailable("REGISTRY_MALFORMED", "the registry body carried no NCT id, so nothing was read from it");
  return {
    nct_id: nctId.toUpperCase(),
    title: str(id.briefTitle) ?? str(id.officialTitle),
    overall_status: str(st.overallStatus),
    phase: list(de.phases, ""),
    study_type: str(de.studyType),
    enrollment_count: typeof de.enrollmentInfo?.count === "number" ? de.enrollmentInfo.count : null,
    enrollment_type: str(de.enrollmentInfo?.type),
    lead_sponsor: str(sp.leadSponsor?.name),
    conditions: list(cond.conditions, ""),
    interventions: list(ar.interventions, "name"),
    primary_completion_date: date(st.primaryCompletionDateStruct),
    completion_date: date(st.completionDateStruct),
    start_date: date(st.startDateStruct),
    has_results: typeof st.hasResults === "boolean" ? st.hasResults : null,
    results_first_post_date: date(st.resultsFirstPostDateStruct),
    last_update_post_date: date(st.lastUpdatePostDateStruct),
    why_stopped: str(st.whyStopped),
  };
}

const RECRUITMENT_CLOSED = new Set(["COMPLETED", "ACTIVE_NOT_RECRUITING", "ENROLLING_BY_INVITATION"]);
const RECRUITMENT_FAILED = new Set(["TERMINATED", "WITHDRAWN"]);
/** Statuses that state something other than "open" or "failed": each is described in its own words and leaves the
 *  recruitment outcome unresolved, because the record does not settle it. */
const STATUS_MEANING: Record<string, string> = {
  RECRUITING: "recruitment is open",
  ENROLLING_BY_INVITATION: "recruitment is open by invitation",
  SUSPENDED: "recruitment is paused, which is not a failure and not a closure",
  NOT_YET_RECRUITING: "the trial has not started recruiting, so whether it will recruit is not settled",
  UNKNOWN: "the registry states nothing about recruitment",
  WITHHELD: "the registry states nothing about recruitment",
};

export interface TrialResolution {
  outcome: "yes" | "no" | "unresolved";
  resolved_yes: boolean | null;
  settled_by: string;
}

/** The year a question names as a deadline ("by 2027", "in 2026"), or null. A year with no deadline word is part of
 *  the trial's name ("Merck's 2023 GEJ trial"), not a deadline, so it is not read as one. */
export function deadlineYear(text: string): number | null {
  const m = text.match(/\b(?:by|before|in|during|until|through)\s+((?:20)\d{2})\b/i);
  if (!m) return null;
  const year = Number(m[1]);
  return year >= 2000 && year <= 2100 ? year : null;
}

/** A registry date at whatever precision it carries: YYYY, YYYY-MM or YYYY-MM-DD. */
export function parseRegistryDate(text: string | null): { year: number; month: number | null; day: number | null } | null {
  if (typeof text !== "string") return null;
  const m = text.trim().match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/);
  if (!m) return null;
  const year = Number(m[1]);
  if (year < 1900 || year > 2200) return null;
  return { year, month: m[2] ? Number(m[2]) : null, day: m[3] ? Number(m[3]) : null };
}

/** The end of a registry date, as milliseconds: an unknown month or day is read as the last possible one, so a date is
 *  never treated as earlier than it is. */
function dateEndMs(d: { year: number; month: number | null; day: number | null }): number {
  const month = d.month ?? 12;
  const day = d.day ?? new Date(Date.UTC(d.year, month, 0)).getUTCDate();
  return Date.UTC(d.year, month - 1, day, 23, 59, 59);
}

/** The phase number a question asks about ("Phase 3", "phase III"), or null. */
export function askedPhase(text: string): string | null {
  const m = text.match(/\bphase\s*([1-4]|i{1,3}|iv)\b/i);
  if (!m) return null;
  const raw = m[1].toUpperCase();
  const roman: Record<string, string> = { I: "1", II: "2", III: "3", IV: "4" };
  return `PHASE${roman[raw] ?? raw}`;
}

/**
 * What the record settles, and nothing more. `now` is passed in so the answer is a function of the
 * record and the clock the caller can see, not of when the process happened to run.
 */
export function resolveTrial(record: TrialRecord, kind: TrialQuestionKind, question: string, now: Date): TrialResolution {
  const status = (record.overall_status ?? "").toUpperCase();
  if (!status) return { outcome: "unresolved", resolved_yes: null, settled_by: "the registry record carries no overall status" };

  if (kind === "efficacy") {
    return {
      outcome: "unresolved", resolved_yes: null,
      settled_by: `the registry records status, dates and phase, not whether results showed efficacy; this record is ${status}${record.has_results === true ? " and has posted results" : record.has_results === false ? " and has posted no results" : ""}`,
    };
  }

  if (kind === "recruitment") {
    if (RECRUITMENT_CLOSED.has(status)) return { outcome: "yes", resolved_yes: true, settled_by: `the registry status is ${status}, which means recruitment has closed` };
    if (RECRUITMENT_FAILED.has(status)) return { outcome: "no", resolved_yes: false, settled_by: `the registry status is ${status}${record.why_stopped ? ` (${record.why_stopped})` : ""}, so recruitment did not complete` };
    // Every other status is described in its own words: a withheld or not-yet-open status is not "still open".
    const meaning = STATUS_MEANING[status] ?? "the registry does not say whether recruitment is open";
    return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry status is ${status}: ${meaning}${record.primary_completion_date ? `; primary completion is expected ${record.primary_completion_date}` : ""}` };
  }

  // timing_or_phase: a phase the record already shows is settled by the phase field, never by a date.
  const asked = askedPhase(question);
  if (asked && Array.isArray(record.phase) && record.phase.some(p => String(p).toUpperCase() === asked)) {
    const yearNamed = deadlineYear(question);
    return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry records phase ${record.phase.join(", ")} for this trial, so the phase the question asks about is the recorded phase${yearNamed !== null ? `; that field does not settle the ${yearNamed} deadline` : ""}` };
  }
  // A deadline is settled only against a date the record states and only once that date has actually arrived.
  const year = deadlineYear(question);
  const done = record.completion_date ?? record.primary_completion_date;
  const doneDate = parseRegistryDate(done);
  if (year !== null && doneDate) {
    const deadlineEnd = Date.UTC(year, 11, 31, 23, 59, 59);
    const doneEnd = dateEndMs(doneDate);
    if (RECRUITMENT_CLOSED.has(status) && doneEnd <= deadlineEnd) return { outcome: "yes", resolved_yes: true, settled_by: `the registry records ${status} with ${done} as the completion date, at or before ${year}` };
    if (doneEnd > deadlineEnd && doneEnd < now.getTime()) return { outcome: "no", resolved_yes: false, settled_by: `the registry records ${done} as the completion date, after ${year}, and that date has passed` };
    if (doneEnd > deadlineEnd) return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry records ${done} as the completion date, which is after ${year} and has not arrived, so ${year} cannot be settled yet` };
    return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry records ${status} with ${done} as the completion date, so ${year} cannot be settled yet` };
  }
  if (RECRUITMENT_CLOSED.has(status)) return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry records ${status}${done ? ` with ${done} as the completion date` : ""}; no deadline was named in the question` };
  return { outcome: "unresolved", resolved_yes: null, settled_by: `the registry records ${status}${done ? ` with ${done} expected` : ""}` };
}

/** Fields a caller reads for a trial answer; every one stays present and null when unread. */
const EMPTY_TRIAL = {
  nct_id: null, title: null, overall_status: null, phase: null, study_type: null,
  enrollment_count: null, enrollment_type: null, lead_sponsor: null, conditions: null, interventions: null,
  primary_completion_date: null, completion_date: null, start_date: null, has_results: null,
  results_first_post_date: null, last_update_post_date: null, why_stopped: null,
  question_kind: null, outcome: null, resolved_yes: null,
};

/** The registry answer for one NCT id. A 404 is a measured absence, not a refusal. */
export async function answerClinicalTrial(nctId: string, question: string, fetchBody = (url: string) => readPublicBody(url, 128_000, 6000)): Promise<Record<string, unknown>> {
  const url = `${REGISTRY}/${nctId}?fields=${FIELDS}`;
  const fetchedAt = new Date().toISOString();
  let status = 0;
  let body = "";
  try {
    const read = await fetchBody(url) as { raw: string; status?: number };
    body = read.raw;
    status = typeof read.status === "number" ? read.status : 200;
  } catch (error) {
    // A 404 is the registry saying it holds no such id: that absence is the measurement and becomes an
    // answer. Any other failure is a source we could not read, and is refused rather than answered.
    if (publicSourceStatus(error) === 404) status = 404;
    else throw upstreamUnavailable("REGISTRY_UNREACHABLE", "the trial registry could not be read, so nothing is claimed about this trial");
  }
  const kind = trialQuestionKind(question);
  if (status === 404) {
    const answer = `The trial registry has no record for ${nctId}, so nothing is claimed about it: no status, no date, no outcome. The question is unresolved rather than yes or no.`;
    const receipt = makeReceipt(INTENT, url, JSON.stringify({ nct_id: nctId, question, status: 404, fetched_at: fetchedAt }), "ClinicalTrials.gov API v2; id not found");
    receipt.fetched_at = fetchedAt;
    try { await saveReceipt(receipt, JSON.stringify({ nct_id: nctId, question, status: 404, fetched_at: fetchedAt })); } catch { /* evidence failure never invents a value */ }
    return envelope(INTENT, { ...EMPTY_TRIAL, nct_id: nctId, question_kind: kind, outcome: "unresolved", resolved_yes: null, registry_state: "no_record_for_id" }, receipt, {
      answer, verdict: "unverified", confidence: 0.9,
      source: `${url}; ClinicalTrials.gov API v2 returned 404 for this id; fetched ${fetchedAt}`,
    });
  }
  const record = parseTrial(body);
  const resolution = resolveTrial(record, kind, question, new Date(fetchedAt));
  const answer = `${record.nct_id} - ${record.title ?? "title not stated in the registry"}: registry status ${record.overall_status ?? "not stated"}` +
    `${record.phase?.length ? `, phase ${record.phase.join(", ")}` : ""}` +
    `${record.lead_sponsor ? `, sponsor ${record.lead_sponsor}` : ""}` +
    `${record.enrollment_count !== null ? `, ${record.enrollment_count} participants ${record.enrollment_type ? `(${record.enrollment_type.toLowerCase()})` : ""}` : ""}` +
    `${record.completion_date ? `, completion date ${record.completion_date}` : ""}` +
    `${record.has_results === true ? `, results posted${record.results_first_post_date ? ` ${record.results_first_post_date}` : ""}` : record.has_results === false ? ", no results posted" : ""}` +
    `. ${resolution.outcome === "yes" ? "Resolved yes" : resolution.outcome === "no" ? "Resolved no" : "Unresolved"}: ${resolution.settled_by}. ` +
    `Registry last updated ${record.last_update_post_date ?? "not stated"}. Read from ClinicalTrials.gov, which records status and dates, not efficacy.`;
  const evidence = JSON.stringify({ nct_id: nctId, question, question_kind: kind, record, resolution, fetched_at: fetchedAt, raw_body: body });
  const receipt = makeReceipt(INTENT, url, evidence, "ClinicalTrials.gov API v2; registry record only");
  receipt.fetched_at = fetchedAt;
  try { await saveReceipt(receipt, evidence); } catch { /* the reading still stands; only the evidence copy is missing */ }
  return envelope(INTENT, {
    ...EMPTY_TRIAL, ...record, question_kind: kind, outcome: resolution.outcome,
    resolved_yes: resolution.resolved_yes, registry_state: "record_found",
  }, receipt, {
    answer, verdict: resolution.outcome === "unresolved" ? "unverified" : "verified", confidence: 0.9,
    source: `${url}; ClinicalTrials.gov API v2 registry record; fetched ${fetchedAt}`,
  });
}

/** Trial vocabulary. A question that merely mentions an id ("How many papers cite NCT07098988?") is a literature
 *  question, so the registry is used only when the text also asks something a registry record can answer. */
const TRIAL_SHAPE = /\b(?:trials?|stud(?:y|ies)|recruit\w*|enrol\w*|accru\w*|phase\s*(?:[1-4]|i{1,3}|iv)\b|complet\w*|efficac\w*|endpoints?|participants?|patients?|subjects?|advance\w*|results?|status|sponsor\w*)\b/i;

/** True when the text names an NCT id AND asks something trial-shaped. A malformed id is not an id: it never routes
 *  here, so the literature path still sees the question. */
export function isTrialQuestion(text: string | undefined): boolean {
  return nctIdFromText(text) !== null && TRIAL_SHAPE.test(String(text ?? ""));
}

/** A caller error, not a measurement: an id written as NCT plus anything but eight digits. */
export function assertWellFormedTrialId(text: string): void {
  if (/\bNCT\s*\d{1,7}\b/i.test(text) && nctIdFromText(text) === null) {
    throw badRequest("BAD_PARAM", "an NCT id is NCT followed by eight digits");
  }
}
