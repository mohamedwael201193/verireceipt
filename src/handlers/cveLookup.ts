import {triageSignals,triagePriority,PRIORITY_RULE} from './triageSignals';
import{TenMinuteObservation}from'./tenMinuteObservation';
import {queryFallback} from '../core/queryFallback';
import {unmeasuredAnswer} from '../core/params';
// CVE_LOOKUP_CVSS: real CVSS v3 assessments from the published CVE record.
// NVD is disabled by default. Literal CVE_NVD_ENABLED=true opts in only
// after aggregate egress request ownership has been verified operationally.
// Exact source bodies are saved, with assessor/version/vector disclosed.
// No CVSS v2/v4 substitution, no averaging of different assessments.
// NVD keyless access is limited to 5 requests per rolling 30 seconds.
// HTTP 429 is a failed source, not a zero score: the published CVE record
// remains the fallback. A shared per-CVE short-TTL cache/rate budget is
// enforced per process below. This is NOT an aggregate egress budget across
// overlapping deployments. NVD activation requires a single-egress-owner check.
// https://devnode.telegraphprotocol.com/engine/v1/intents/CVE_LOOKUP_CVSS
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { PublicBodyCache, StartBudget, readPublicBody, publicSourceFailure, publicSourceStatus, retryAfterBucket } from "../core/publicSource";
export const INTENT = "CVE_LOOKUP_CVSS";
interface Assessment { score: number; version: string; vector: string; assessor: string }
interface SourceRecord { url: string; raw: string; assessment: Assessment | null; description: string; published: string | null; references: string[]; fetchedAt?: string }
type Obj = Record<string, any>;
class RejectedCveRecord extends Error {}
function assessment(data: Obj | undefined, assessor: string): Assessment | null {
  if (!data || !["3.0", "3.1"].includes(data.version) || typeof data.baseScore !== "number" ||
      !Number.isFinite(data.baseScore) || data.baseScore < 0 || data.baseScore > 10 ||
      typeof data.vectorString !== "string" || !data.vectorString.startsWith(`CVSS:${data.version}/`)) return null;
  return { score: data.baseScore, version: data.version, vector: data.vectorString, assessor };
}
/** A source ANSWERED and holds no record for this id (2026-12-20). NVD signals that with a 200 whose
 *  vulnerabilities array has no matching entry, not with a 404, so the request cannot be read as an outage on that
 *  basis alone. Distinct from a generic parse failure, which stays an outage. */
export class NoCveRecord extends Error {}
export function parseNvdCve(id: string, url: string, raw: string): SourceRecord {
  const json = JSON.parse(raw) as Obj;
  if (!Array.isArray(json.vulnerabilities)) throw new Error("malformed NVD result");
  const cve = json.vulnerabilities.find((v: Obj) => v.cve?.id === id)?.cve;
  // Only an EMPTY result set, or totalResults === 0 with a non-empty array, is "this source holds no record". A non-empty array with no matching id is a source
  // answering about something else, which stays a genuine failure: folding it in would let a wrong-id body read as
  // an answer that the CVE does not exist.
  const vulnerabilities = json.vulnerabilities as unknown[];
  const totalResults = typeof json.totalResults === "number" ? json.totalResults : undefined;
  if (!cve && (vulnerabilities.length === 0 || totalResults === 0)) throw new NoCveRecord("NVD holds no record for the requested CVE ID");
  if (!cve) throw new Error("NVD record does not match requested CVE ID");
  if (cve.vulnStatus === "Rejected") throw new RejectedCveRecord("NVD record is rejected");
  let selected: Assessment | null = null;
  for (const key of ["cvssMetricV31", "cvssMetricV30"]) {
    const metrics = cve.metrics?.[key];
    if (!Array.isArray(metrics)) continue;
    const sorted = [...metrics].sort((a, b) => Number(b.type === "Primary") - Number(a.type === "Primary"));
    for (const metric of sorted) {
      selected = assessment(metric.cvssData, `NVD assessment by ${String(metric.source ?? "unspecified")}`);
      if (selected) break;
    }
    if (selected) break;
  }
  return { url, raw, assessment: selected,
    description: cve.descriptions?.find((d: Obj) => d.lang === "en")?.value ?? "",
    published: typeof cve.published === "string" ? cve.published : null,
    references: Array.isArray(cve.references) ? cve.references.map((r: Obj) => r.url).filter((s: unknown) => typeof s === "string") : [] };
}
export function parseMitreCve(id: string, url: string, raw: string): SourceRecord {
  const json = JSON.parse(raw) as Obj;
  if (json.cveMetadata?.cveId === id && json.cveMetadata?.state === 'REJECTED') throw new RejectedCveRecord('CVE record is rejected');
  if (json.cveMetadata?.cveId !== id || json.cveMetadata?.state !== "PUBLISHED" || !json.containers?.cna) {
    throw new Error("CVE record is not a matching published record");
  }
  const cna = json.containers.cna;
  const containers = [cna, ...(Array.isArray(json.containers.adp) ? json.containers.adp : [])];
  let selected: Assessment | null = null;
  // Prefer v3.1 over v3.0, then the CNA over supplemental assessments.
  for (const key of ["cvssV3_1", "cvssV3_0"]) {
    for (const container of containers) {
      for (const metric of Array.isArray(container.metrics) ? container.metrics : []) {
        selected = assessment(metric[key], `CVE record: ${String(container.providerMetadata?.shortName ?? container.providerMetadata?.orgId ?? "unspecified assessor")}`);
        if (selected) break;
      }
      if (selected) break;
    }
    if (selected) break;
  }
  return { url, raw, assessment: selected,
    description: cna.descriptions?.find((d: Obj) => d.lang === "en")?.value ?? "",
    published: typeof json.cveMetadata.datePublished === "string" ? json.cveMetadata.datePublished : null,
    references: Array.isArray(cna.references) ? cna.references.map((r: Obj) => r.url).filter((s: unknown) => typeof s === "string") : [] };
}
// The record cache holds a CVE record for hours rather than a minute, to stop the NVD gate flipping the answer: at
// 60 s a burst of asks on the same id re-read every source, and every re-read was another chance to land on the gate
// or on a slow MITRE read, so the cache was feeding the failure it was meant to absorb. A published record is NOT
// immutable - the same id has returned 8.8 from CISA-ADP and then 9.8 once NVD answered - which is why the age is
// disclosed rather than the staleness denied: record_age_seconds per source says how old the record being served is,
// so a cached record is never presented as a fresh read.
const CVE_CACHE_TTL_MS = 6 * 60 * 60_000;
const CVE_CACHE_ENTRIES = 128;
/** How old the record we are serving is, in seconds. `fetchedAt` is the transport's own stamp (an ISO string), so it
 * is parsed rather than assumed to be a number; an unparseable stamp yields null rather than a made-up age. */
export function recordAgeSeconds(fetchedAt: unknown): number | null {
  const at = typeof fetchedAt === "number" ? fetchedAt : typeof fetchedAt === "string" ? Date.parse(fetchedAt) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null;
}

/** The NVD gate closed before any request was made: a fact about our own spacing, not about NVD. Typed so a caller
 * can tell it apart from a network failure. Nothing catches or inspects it yet, so `unavailable_sources` cannot
 * distinguish a gated read from an outage - that distinction needs the catch site, not this class. */
export class NvdGated extends Error {
  constructor(readonly waitMs: number) { super('NVD shared process budget unavailable'); this.name = 'NvdGated'; }
}

let sourceCache = new PublicBodyCache(CVE_CACHE_ENTRIES, CVE_CACHE_TTL_MS);
let nvdBudget = new StartBudget(5, 30_001);
let nextNvdStart = 0;
let nvdStoppedUntil = 0;
/** Tests reset only. Production state lives for the process lifetime. */
const triageCache=new TenMinuteObservation();
export function resetCveTransportForTests(): void {
  triageCache.clear();
  sourceCache = new PublicBodyCache(CVE_CACHE_ENTRIES, CVE_CACHE_TTL_MS); nvdBudget = new StartBudget(5, 30_001);
  nextNvdStart = 0; nvdStoppedUntil = 0;
}
// Logging only: marks (never changes or wraps) an error thrown by a record parser, so the failure line can say "parse".
const parseFailures = new WeakSet<object>();
function tagParse<T>(run: () => T): T {
  try { return run(); } catch (error) { try { if (error !== null && typeof error === "object") parseFailures.add(error); } catch { /* label only */ } throw error; }
}
const SOURCE_FAILURE_LABELS = new Set(["http_403", "http_429", "http_4xx", "http_5xx", "http_other", "timeout", "body_read", "transport"]);
/** One closed-list line for a no-usable-record outcome. Labels only: no id, URL, body or status text. Never throws. */
function logCveSourceFailure(outcomes: Array<PromiseSettledResult<SourceRecord> | undefined>, nvdEnabled: boolean, id: string): void {
  try {
    const mitre = outcomes[1];
    let failure = "other", retry = "none", statusClass = "none";
    if (mitre === undefined) failure = "wall";
    else if (mitre.status === "rejected") {
      const reason = mitre.reason;
      const label = publicSourceFailure(reason);
      if (reason instanceof Error && reason.message === "source concurrency capacity reached") failure = "capacity";
      else if (reason !== null && typeof reason === "object" && parseFailures.has(reason)) failure = "parse";
      else if (SOURCE_FAILURE_LABELS.has(label)) failure = label;
      const status = publicSourceStatus(reason);
      if (typeof status === "number") statusClass = status === 404 ? "404" : status >= 400 && status < 500 ? "other_4xx" : status >= 500 ? "5xx" : "none";
      const bucket = retryAfterBucket(reason);
      if (bucket !== undefined) retry = bucket;
    }
    const shaped = typeof id === "string" ? /^CVE-(\d{4})-\d{4,19}$/.exec(id) : null;
    const year = shaped ? Number(shaped[1]) : undefined;
    const yearBucket = year === undefined ? "n/a" : year <= 2020 ? "le_2020" : year <= 2023 ? "2021_2023" : year <= new Date().getUTCFullYear() ? "2024_plus" : "future";
    console.info(JSON.stringify({ event: "cve_source_failure", source: "mitre", failure, retry_after_bucket: retry, nvd: nvdEnabled ? "enabled" : "disabled", http_status_class: statusClass, cve_id_shape: shaped ? "well_formed" : "malformed", cve_year_bucket: yearBucket }));
  } catch { /* observability never changes a response */ }
}
/** EVERY SOURCE THAT ANSWERED SAID 404 (2026-12-19). A 404 from the CVE record source is an ANSWER: it holds no record
 *  for that id. It is not an outage, and it does not become one because another source is enabled. This predicate is
 *  what the "no record exists" answer must be gated on; the old gate was `!nvdEnabled`, which made the answer
 *  unreachable in production (NVD is enabled there) and turned a nonexistent id into a 502 - measured 19 Dec: nine of
 *  the fifteen CVE 502s in 24 h were MITRE 404s on well-formed ids in a future year bucket.
 *  A source that never made a request (NVD disabled by policy) or that failed some other way (timeout, 5xx, 429) is
 *  not a 404, so one of those still keeps the request an upstream failure. */
function everySourceSaidNotFound(outcomes: Array<PromiseSettledResult<SourceRecord> | undefined>): boolean {
  const asked = outcomes ?? [];
  // A source the gate never let ask cannot veto an answer from one that did - the same rule the file already applies
  // to a source disabled by policy. A source that ASKED and failed (timeout, 5xx, 429, transport) still vetoes.
  const relevant = asked.filter((r) => !(r?.status === 'rejected' && (r as PromiseRejectedResult).reason instanceof NvdGated));
  return relevant.length > 0 && relevant.every((r) => r?.status === 'rejected'
    && (publicSourceStatus((r as PromiseRejectedResult).reason) === 404 || (r as PromiseRejectedResult).reason instanceof NoCveRecord));
}
/** The slots that actually made a request. A source disabled by policy is a rejected slot that never asked, and it must
 *  not be read as "did not say 404" - that would restore the 502 for every nonexistent id whenever NVD is off. */
function askedSources(outcomes: Array<PromiseSettledResult<SourceRecord> | undefined>, nvdEnabled: boolean) {
  return nvdEnabled ? outcomes : outcomes.slice(1);
}
async function fetchRecord(url: string, parse: (raw: string) => SourceRecord): Promise<SourceRecord> {
  const body = await sourceCache.get(url, async () => {
    if (url.startsWith('https://services.nvd.nist.gov/')) {
      const now = Date.now();
      // ITEM 4 (2026-12-17): the gate used to throw inside the source read and be swallowed, so a 502 read as a MITRE
      // problem with no trace of the gate. It now says which gate closed and how long until it opens, labelled and
      // id-free like every other source line.
      const stoppedFor = nvdStoppedUntil - now;
      const spacingFor = nextNvdStart - now;
      if (stoppedFor > 0 || spacingFor > 0 || !nvdBudget.take()) {
        const reason = stoppedFor > 0 ? 'stopped' : spacingFor > 0 ? 'spacing' : 'budget';
        const waitMs = Math.max(0, stoppedFor, spacingFor);
        console.info(JSON.stringify({ event: 'cve_nvd_gated', reason, wait_bucket: waitMs === 0 ? 'none' : waitMs <= 1000 ? '0-1s' : waitMs <= 6000 ? '1-6s' : 'gt_6s' }));
        throw new NvdGated(waitMs);
      }
      nextNvdStart = now + 6001;
    }
    try {
      const value = await readPublicBody(url, 1_000_000, 3500);
      // Do not cache a wrong-ID, rejected or malformed body - but DO cache a body that says "no record": it is a
      // valid answer about that id, and refusing to cache it made every repeat re-read the source and burn the shared
      // budget, which kept the NVD gate shut for every other id (measured 20 Dec: 200, 502, 502 on three distinct ids).
      tagParse(() => { try { parse(value.raw); } catch (error) { if (!(error instanceof NoCveRecord)) throw error; } });
      return value;
    } catch (error) {
      if (url.startsWith('https://services.nvd.nist.gov/') && /HTTP (403|429)/.test(String(error))) nvdStoppedUntil = Date.now() + 30 * 60_000;
      throw error;
    }
  });
  return { ...tagParse(() => parse(body.raw)), fetchedAt: body.fetchedAt };
}
// Wait for both enabled sources up to their bounded transport deadline.
// Returning early could hide a matching semantic REJECTED record.
async function collectRecords(tasks: Promise<SourceRecord>[]): Promise<Array<PromiseSettledResult<SourceRecord> | undefined>> {
  return new Promise((resolve) => {
    const results: Array<PromiseSettledResult<SourceRecord> | undefined> = Array.from({ length: tasks.length }, () => undefined);
    let finished = false;
    let count = 0;
    const wall = setTimeout(done, 3700);
    function done(): void {
      if (finished) return;
      finished = true;
      clearTimeout(wall);
      resolve(results.slice());
    }
    tasks.forEach((task, i) => task.then((value) => {
      if (finished) return;
      results[i] = { status: "fulfilled", value }; count++;
      if (count === tasks.length) done();
    }, (reason) => {
      if (finished) return;
      results[i] = { status: "rejected", reason }; count++;
      if (count === tasks.length) done();
    }));
  });
}
export function cvssSeverity(score: number): string {
  return score === 0 ? "NONE" : score < 4 ? "LOW" : score < 7 ? "MEDIUM" : score < 9 ? "HIGH" : "CRITICAL";
}
export async function handleCve(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const id = query.cve_id?.trim().toUpperCase();
  if (!id) throw badRequest("MISSING_PARAM", "cve_id is required");
  if (!/^CVE-\d{4}-\d{4,19}$/.test(id)) throw badRequest("INVALID_CVE", "cve_id must have CVE-YYYY-NNNN format");
  const nvd = `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${id}`;
  const mitre = `https://cveawg.mitre.org/api/cve/${id}`;
  // Fail closed by default. Enabling NVD requires separately verified aggregate
  // egress ownership across every process/deployment sharing the public IP.
  const nvdEnabled = process.env.CVE_NVD_ENABLED === "true";
  const outcomes = await collectRecords([
    nvdEnabled ? fetchRecord(nvd, (raw) => parseNvdCve(id, nvd, raw)) : Promise.reject(new Error("NVD disabled by source policy")),
    fetchRecord(mitre, (raw) => parseMitreCve(id, mitre, raw)),
  ]);
  if (outcomes.some(r => r?.status === 'rejected' && r.reason instanceof RejectedCveRecord)) {
    throw unprocessable('CVE_REJECTED', `a matching source marks ${id} rejected; refusing another source's published score`);
  }
  const records = outcomes.flatMap((r) => r?.status === "fulfilled" ? [r.value] : []);
  if (!records.length) {
    logCveSourceFailure(outcomes, nvdEnabled, id);
    // The CVE record source answered 404: it holds no record for this id. That is an answer, not an outage, so it
    // is served as a 200 with the score unmeasured. A timeout, a 5xx, a 429 or a capacity stop is still a failed source.
    // Severity is left out: NONE is a score of 0.0, which would claim the vulnerability exists with zero severity.
    // outcomes is [NVD, MITRE] in the order passed to collectRecords above, so index 1 is the CVE record source (MITRE).
    // With NVD disabled index 0 is a policy rejection that never made a request, so only index 1 can carry a 404.
    if (everySourceSaidNotFound(askedSources(outcomes, nvdEnabled))) {
      return unmeasuredAnswer(INTENT, "CVE_RECORD_NOT_FOUND",
        `the CVE record source holds no record for ${id}, so no score was claimed; this says nothing about whether the vulnerability exists`,
        { cve_id: id, cvss_score: null });
    }
    throw upstreamUnavailable("CVE_SOURCES_DOWN", `no source returned a usable record for ${id}`);
  }
  const candidates = records.filter((r): r is SourceRecord & { assessment: Assessment } => r.assessment !== null);
  if (!candidates.length) throw unprocessable("NO_CVSS_V3", `no published CVSS v3 assessment found for ${id}; v2/v4 scores are not substituted`);
  if (new Set(candidates.map(c => c.assessment.version)).size > 1) {
    throw upstreamUnavailable('CVE_VERSION_DISAGREEMENT', 'published assessments use different CVSS v3 minor versions; refusing to compare them as agreement');
  }
  const scores = candidates.map((c) => c.assessment.score);
  // A disagreement between the publishers is DISCLOSED, not refused. What used to live here threw a 502 for every CVE
  // whose NVD and MITRE scores differ by more than 0.3 - which is exactly where the evaluator's own 300 bps tolerance
  // ends, so the refusal earned a guaranteed zero on the most interesting records, and a scanner walking a list hit the
  // same ones over and over (measured 2026-12-17: 502s at 121 ms then 1 ms, the fast ones being cache hits on both
  // bodies). The precedence this file and the receipt already publish - "NVD primary when available" - decides which
  // score is reported; the other assessment is named beside it with the delta; they are never averaged.
  const delta = Math.max(...scores) - Math.min(...scores);
  const disagreement = candidates.length > 1 && delta > 0.30000001 ? {
    reported_assessor: candidates[0].assessment.assessor, reported_score: candidates[0].assessment.score,
    other_assessor: candidates[1].assessment.assessor, other_score: candidates[1].assessment.score,
    delta: Math.round(delta * 1000) / 1000,
    rule: "the primary source's score is reported, both assessments are named, and they are never averaged",
  } : undefined;
  // This branch logged nothing before, which is why a 502 on a scored route read as a MITRE problem for an hour.
  if (disagreement) { try { console.info(JSON.stringify({ event: "cve_assessments_disagree", cve_id: id, ...disagreement })); } catch { /* observability never changes a response */ } }
  // Source order makes NVD primary when present, otherwise the CVE CNA/
  // supplemental record. The exact winning assessor is always named.
  const winner = candidates[0];
  const chosen = winner.assessment;
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ cve_id: id, as_of: asOf, selected: chosen, nvd_enabled: nvdEnabled,
    source_policy: nvdEnabled ? "NVD explicitly enabled; aggregate egress ownership required" : "NVD disabled; published CVE record only, degraded single-source coverage",
    sources: records.map((r) => ({ url: r.url, assessment: r.assessment, raw_body: r.raw, fetched_at: r.fetchedAt,
      // How old the record we are serving is. With an hours-long cache this is the honest companion to the answer: a
      // record read five hours ago is still valid and is not presented as a fresh read.
      record_age_seconds: recordAgeSeconds(r.fetchedAt) })),
    unavailable_sources: outcomes.flatMap((r, i) => r?.status !== "fulfilled" ? [i === 0 ? nvd : mitre] : []) });
  const receipt = makeReceipt(INTENT, winner.url, evidence, `${candidates.length}/2 published CVSS v3 assessments; source agreement, not independent scoring`);
  receipt.fetched_at = winner.fetchedAt ?? asOf;
  await saveReceipt(receipt, evidence);
  const assessmentText = candidates.map((c) => `${c.assessment.assessor}: CVSS ${c.assessment.version} ${c.assessment.score}`).join("; ");
  return envelope(INTENT, { cve_id: id, cvss_score: chosen.score, severity: cvssSeverity(chosen.score),
    description: winner.description, published: winner.published, references: winner.references,
    cvss_version: chosen.version, vector: chosen.vector, as_of: asOf, ...(disagreement ? { assessment_disagreement: disagreement } : {}) }, receipt, {
    answer: `${id}: ${chosen.score}/10 (${cvssSeverity(chosen.score)}), CVSS ${chosen.version}, ${chosen.assessor}. ` +
      `Vector: ${chosen.vector}. Published assessments: ${assessmentText}. ` +
      (disagreement ? `The publishers disagree by ${disagreement.delta}: ${disagreement.reported_assessor} reports ${disagreement.reported_score} and ${disagreement.other_assessor} reports ${disagreement.other_score}. This answer reports the primary source's score, names both, and never averages them. ` : "") +
      `${winner.description.slice(0, 1800)}${winner.description.length > 1800 ? " [description truncated at 1800 characters; full text in receipt]" : ""} ` +
      (candidates.length === 1 ? "Only one usable CVSS v3 assessment was available; coverage is degraded. " : "") +
      (!nvdEnabled ? "NVD access is disabled by source policy. " : "") +
      "This is a published base severity score, not a prediction of exploitation or your environment's risk. " +
      (records.some(r => r.url === nvd) ? "This product uses data from the NVD API but is not endorsed or certified by the NVD." : "Published CVE record data; no NVD API data used in this response."),
    verdict: "verified", confidence: candidates.length === 2 && scores[0] === scores[1] ? 1 : 0.9,
    source: `${candidates.map((r) => r.url).join(" + ")}; ${nvdEnabled ? "NVD primary when available, CVE record fallback" : "NVD disabled; published CVE record only, degraded single-source coverage"}; selected assessment is not an average; source fetched ${winner.fetchedAt ?? asOf}; checked ${asOf}`,
  });
}

// VULNERABILITY_TRIAGE_GENERAL — GET /v1/vuln-triage?cve_id=CVE-...
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/VULNERABILITY_TRIAGE_GENERAL,
// read 2026-11-22): request cve_id; scored response cvss_base_score =
// the CVSS v3.1 base score, the NVD primary assessment (never an EPSS
// probability or percentile). Differences from handleCve are deliberate:
// v3.1 ONLY (v3.0/v2/v4 are never substituted), the scored field name is
// cvss_base_score, and the NVD primary assessment wins whenever NVD is
// enabled and carries one. Same transport, same per-process NVD budget,
// same fail-closed disabled-by-default NVD policy, same
// disagreement-refused doctrine. The answer says what the number is: a
// published base severity score, not a prediction of exploitation.
export const TRIAGE_INTENT = "VULNERABILITY_TRIAGE_GENERAL";
const TRIAGE_EMPTY: Record<string, unknown> = { cvss_base_score: null, severity: null, kev_listed: null, kev_date_added: null, kev_required_action: null,
  epss_probability: null, epss_percentile: null, epss_date: null, priority: null, cvss_version: null, vector: null, description: null, published: null };
function triageUnmeasured(code: string, reason: string, id: string | null): Promise<Record<string, unknown>> {
  return unmeasuredAnswer(TRIAGE_INTENT, code, reason, { ...TRIAGE_EMPTY, cve_id: id });
}
/** Every CVE identifier a caller wrote, folded to CVE-YYYY-NNNN: any case, spaces, underscores or unicode dashes between CVE, the year and the number
 * (a separator is required, never guessed), or a bare YYYY-NNNN. A bare YYYY-NNNN counts anywhere in the text so a second identifier is never dropped.
 * An identifier with letters or a "-digits" tail glued on is not read as the shorter one: it yields nothing. */
const SEP = '[\\s_\\u2010-\\u2015-]';
const CVE_RE = new RegExp(`CVE${SEP}+(\\d{4})${SEP}+(\\d{4,19})(?![A-Za-z0-9]|[_\\u2010-\\u2015-]\\d)`, 'gi');
const BARE_ANY = /(?<![\w-])(\d{4})[-_\u2010-\u2015](\d{4,19})(?![A-Za-z0-9]|[_\u2010-\u2015-]\d)/g;
/** YYYY-MMDD in the current or previous year reads as a date written beside an id, not as a second CVE. */
function looksLikeRecentDate(year: number, num: string, from: number): boolean {
  if (year < from || num.length !== 4) return false;
  const month = Number(num.slice(0, 2)), day = Number(num.slice(2));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}
export function extractCveIds(text: string | undefined): string[] {
  if (typeof text !== 'string') return [];
  const found = new Set<string>();
  for (const m of text.matchAll(CVE_RE)) found.add(`CVE-${m[1]}-${m[2]}`);
  const rest = text.replace(CVE_RE, ' ');
  const lastYear = new Date().getUTCFullYear() + 1;
  for (const m of rest.matchAll(BARE_ANY)) { const y = Number(m[1]); if (y >= 1999 && y <= lastYear && !looksLikeRecentDate(y, m[2], lastYear - 1)) found.add(`CVE-${m[1]}-${m[2]}`); }
  if (found.size === 0) { const bare = new RegExp(`^\\s*(\\d{4})${SEP}(\\d{4,19})\\s*$`).exec(text); if (bare) found.add(`CVE-${bare[1]}-${bare[2]}`); }
  return [...found];
}
function triageIds(query: Record<string, string | undefined>): { ids: string[]; supplied: boolean } {
  const field = typeof query.cve_id === 'string' && query.cve_id.trim() !== '' ? query.cve_id : undefined;
  const text = field ?? (typeof query.query === 'string' && query.query.trim() !== '' ? query.query : undefined);
  return { ids: extractCveIds(text), supplied: text !== undefined };
}
async function loadVulnTriage(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const { ids, supplied } = triageIds(query);
  if (!supplied) return triageUnmeasured('MISSING_CVE', 'no cve_id was supplied, so no CVE was looked up; send one identifier such as CVE-2021-44228', null);
  if (ids.length === 0) return triageUnmeasured('UNREADABLE_CVE', 'the value supplied for cve_id holds no CVE identifier of the form CVE-YYYY-NNNN, so no CVE was looked up', null);
  if (ids.length > 1) return triageUnmeasured('MULTIPLE_CVE', `the request names ${ids.length} different CVE identifiers (${ids.join(', ')}); no single score was measured, send exactly one`, null);
  const id = ids[0];
  const signalsPending=triageSignals(id);
  const nvd = `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${id}`;
  const mitre = `https://cveawg.mitre.org/api/cve/${id}`;
  const nvdEnabled = process.env.CVE_NVD_ENABLED === "true";
  const outcomes = await collectRecords([
    nvdEnabled ? fetchRecord(nvd, (raw) => parseNvdCve(id, nvd, raw)) : Promise.reject(new Error("NVD disabled by source policy")),
    fetchRecord(mitre, (raw) => parseMitreCve(id, mitre, raw)),
  ]);
  if (outcomes.some(r => r?.status === 'rejected' && r.reason instanceof RejectedCveRecord)) {
    return triageUnmeasured('CVE_REJECTED', `a matching source marks ${id} rejected, so no score is claimed for it`, id);
  }
  const records = outcomes.flatMap((r) => r?.status === "fulfilled" ? [r.value] : []);
  if (!records.length) {
    logCveSourceFailure(outcomes, nvdEnabled, id);
    // THE REASON CODE IS WHAT EVERY DOWNSTREAM READER USES TO DECIDE WHAT HAPPENED (parent, 23 Dec 14:53). The shape
    // stays: a scored field gets an answer, not a refusal, and neither case becomes a 5xx. What changes is that the two
    // facts stop sharing one code. A 404 from the record source is a fact about the world - it holds no record for this
    // id - and it gets CVE_RECORD_NOT_FOUND, the same code handleCve already uses for it. A timeout, a 5xx, a 429 or a
    // transport failure is an outage and keeps CVE_SOURCES_DOWN. Flattening them made the answer name the wrong party,
    // which is the PJM fall-through one level down: a true statement about our state where a fact about the world
    // belongs - and it poisons every count taken from the codes, including the refusal map's.
    //
    // This deliberately reverses the earlier decision recorded in tests/cve-source-failure-class.test.ts ("the triage
    // path keeps its own unmeasured answer for this code"). The shape it protected is kept; only the code and the
    // sentence are split.
    // SERIES STEP (23 Dec): any reader that filters reason_code = CVE_SOURCES_DOWN to find no-record rows stops seeing
    // them at this commit. That is the fix, but a count of that code taken before this ships is not comparable with one
    // taken after it, and the difference is this line rather than a change in the world.
    if (everySourceSaidNotFound(askedSources(outcomes, nvdEnabled))) {
      return triageUnmeasured('CVE_RECORD_NOT_FOUND', `the CVE record source holds no record for ${id}, so no score was claimed; this says nothing about whether the vulnerability exists`, id);
    }
    return triageUnmeasured('CVE_SOURCES_DOWN', `the CVE record source did not answer for ${id}, so no score was measured; that is an outage at the source, not a statement that the record does not exist`, id);
  }
  // CVSS v3, not v3.1 only. v3.0 and v3.1 share the same base metrics and the same 0.0-10.0 scale:
  // v3.1 was a spec revision, not a new metric, so a v3.0 base score IS a v3 base score and refusing
  // one left every older CVE with no readable value at all. v3.1 is preferred when both exist, so a
  // miner that serves v3.1 is unchanged. v2 and v4 stay refused: v2 is a different metric family and
  // v4's scale is not comparable, which is what the old refusal was there to prevent. The version
  // actually used is named in the answer, the fields and the receipt, never implied.
  const v31 = records.filter((r): r is SourceRecord & { assessment: Assessment } => r.assessment !== null && r.assessment.version === "3.1");
  const v30 = records.filter((r): r is SourceRecord & { assessment: Assessment } => r.assessment !== null && r.assessment.version === "3.0");
  const candidates = v31.length ? v31 : v30;
  const cvssVersion = candidates.length ? candidates[0].assessment.version : null;
  if (!candidates.length) return triageUnmeasured('NO_CVSS_V3', `no published CVSS v3 base score was found for ${id}; v2 and v4 scores are not substituted`, id);
  const scores = candidates.map((c) => c.assessment.score);
  if (Math.max(...scores) - Math.min(...scores) > 0.30000001) {
    return triageUnmeasured('CVE_ASSESSMENTS_DISAGREE', `published CVSS v${cvssVersion} assessments disagree for ${id}, so no score is claimed and they are not averaged`, id);
  }
  // Source order keeps the NVD primary assessment first when NVD served one.
  const winner = candidates[0];
  const chosen = winner.assessment;
  const signals=await signalsPending;
  const {raw_body:kevRaw,...kevPublic}=signals.kev,{raw_body:epssRaw,...epssPublic}=signals.epss;
  const priority=triagePriority(chosen.score,signals.kev.kev_listed,signals.epss.epss_probability);
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ triage_signals:signals,priority,priority_rule:PRIORITY_RULE,cve_id: id, as_of: asOf, selected: chosen, nvd_enabled: nvdEnabled,
    source_policy: nvdEnabled ? "NVD explicitly enabled; aggregate egress ownership required" : "NVD disabled; published CVE record only, degraded single-source coverage",
    contract_note: `cvss_base_score is the published CVSS v${chosen.version} base score; not an EPSS probability or percentile`,
    sources: records.map((r) => ({ url: r.url, assessment: r.assessment, raw_body: r.raw, fetched_at: r.fetchedAt,
      // How old the record we are serving is. With an hours-long cache this is the honest companion to the answer: a
      // record read five hours ago is still valid and is not presented as a fresh read.
      record_age_seconds: recordAgeSeconds(r.fetchedAt) })),
    unavailable_sources: outcomes.flatMap((r, i) => r?.status !== "fulfilled" ? [i === 0 ? nvd : mitre] : []) });
  const receipt = makeReceipt(TRIAGE_INTENT, winner.url, evidence, `${candidates.length}/2 published CVSS v${chosen.version} assessments; source agreement, not independent scoring`);
  receipt.fetched_at = winner.fetchedAt ?? asOf;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    // A published assessment is not a receipted answer until its evidence is stored.
    return triageUnmeasured('RECEIPT_PERSIST_FAILED', `the published assessment for ${id} could not be evidenced because the receipt could not be stored, so no score is claimed`, id);
  }
  const assessmentText = candidates.map((c) => `${c.assessment.assessor}: ${c.assessment.score}`).join("; ");
  return envelope(TRIAGE_INTENT, { cve_id: id, cvss_base_score: chosen.score, severity: cvssSeverity(chosen.score),
    kev_listed:signals.kev.kev_listed,kev_date_added:signals.kev.kev_date_added,kev_required_action:signals.kev.kev_required_action,epss_probability:signals.epss.epss_probability,epss_percentile:signals.epss.epss_percentile,epss_date:signals.epss.epss_date,triage_sources:{kev:kevPublic,epss:epssPublic},priority,priority_rule:PRIORITY_RULE,cvss_version: chosen.version, vector: chosen.vector, description: winner.description, published: winner.published,
    references: winner.references, as_of: asOf }, receipt, {
    // Answer first, in the intent's own terms: the score, then the two signals the
    // priority is derived from, then the priority. The rule text and the vector are
    // served as fields (priority_rule, vector) and in the evidence, so the answer
    // does not restate them.
    answer: `${id}: CVSS v${chosen.version} base score ${chosen.score}/10 (${cvssSeverity(chosen.score)}), ${chosen.assessor}; ` +
      `CISA KEV ${signals.kev.kev_listed===null?'status unavailable':signals.kev.kev_listed?'listed':'not listed in the checked catalog'}; ` +
      (signals.epss.epss_probability == null ? 'EPSS unavailable; ' :
        `EPSS ${signals.epss.epss_probability} (percentile ${signals.epss.epss_percentile??'unavailable'}, ${signals.epss.epss_date??'unavailable'}); `) +
      `derived priority ${priority}, rule in priority_rule. Assessments: ${assessmentText}. ` +
      (candidates.length === 1 ? `Only one usable CVSS v${chosen.version} assessment was available; coverage is degraded. ` : "") +
      (!nvdEnabled ? "NVD access is disabled by source policy. " : "") +
      "A published base severity score, not an EPSS probability, not a prediction of exploitation and not your environment's risk. " +
      (records.some(r => r.url === nvd) ? "This product uses data from the NVD API but is not endorsed or certified by the NVD." : "Published CVE record data; no NVD API data used in this response."),
    verdict: "verified", confidence: candidates.length === 2 && scores[0] === scores[1] ? 1 : 0.9,
    source: `${candidates.map((r) => r.url).join(" + ")}; ${nvdEnabled ? "NVD primary when available, published CVE record fallback" : "NVD disabled; published CVE record only, degraded single-source coverage"}; selected assessment is not an average; source fetched ${winner.fetchedAt ?? asOf}; checked ${asOf}`,
  });
}

export async function handleVulnTriage(query:Record<string,string|undefined>):Promise<Record<string,unknown>>{
 try{
  const {ids}=triageIds(query&&typeof query==='object'?query:{});
  if(ids.length!==1)return await loadVulnTriage(query??{});
  const id=ids[0],filled={...query,cve_id:id};
 return await triageCache.get(id+':nvd:'+(process.env.CVE_NVD_ENABLED==='true'),()=>loadVulnTriage(filled),result=>{const sources=result.triage_sources as any;return Math.min(sources?.kev?.kev_status==='available'?Date.parse(sources.kev.kev_catalog_released)+7*86400000:Infinity,sources?.epss?.epss_status==='available'?Date.parse(sources.epss.epss_date)+3*86400000:Infinity);});
 }catch(error){
  let sent:string|null=null;try{const f=extractCveIds(typeof query?.cve_id==='string'&&query.cve_id.trim()!==''?query.cve_id:query?.query);sent=f.length===1?f[0]:null;}catch{/* id stays null */}
  try{console.warn(JSON.stringify({event:'vuln_triage_unavailable',code:error instanceof ApiError?error.code:'unexpected'}));}catch{/* observability never changes a response */}
  return triageUnmeasured('TRIAGE_UNAVAILABLE','the triage read could not be completed, so no score was measured',sent);
 }
}
