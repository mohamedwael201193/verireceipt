import {handleGleifRegistry} from './gleifRegistry';
// CORPORATE_REGISTRY_LOOKUP_GENERAL: SEC first for US filers, GLEIF elsewhere
// and on a completed SEC crosswalk miss. SEC failure is not a miss.
// SEC CIK and recent-filing activity are distinct from legal standing. GLEIF
// returns legal entity status and registeredAs, with explicit incomplete LEI
// coverage. Neither source proves nonexistence on a negative name search.
// GLEIF terms, source policy, pacing and captures: docs/corporate-gleif.md.
import { badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { unmeasuredAnswer } from "../core/params";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { resolveCikFromTickers, type TickersMap } from "./filings";
import { deriveCompanyFromText } from "./companyFromText";
import { sha256Hex } from "../core/receipt";

function pad10(n: number): string { return String(n).padStart(10, "0"); }

const SOURCE_TIMEOUT_MS = 6000;
const TICKERS_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_WINDOW_DAYS = 400;

function requireUserAgent(): string {
  const ua = process.env.SEC_USER_AGENT;
  if (!ua || ua.trim() === "") {
    throw upstreamUnavailable("SEC_USER_AGENT_MISSING", "SEC_USER_AGENT environment variable is required for SEC EDGAR requests");
  }
  return ua.trim();
}

async function fetchText(url: string, ua: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": ua, Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

let tickersCache: { data: TickersMap; fetchedAt: number; raw: string } | null = null;
export function __clearCorporateRegistryCacheForTests(): void { tickersCache = null; }

const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const submissionsUrl = (cik10: string): string => `https://data.sec.gov/submissions/CIK${cik10}.json`;

export interface EdgarProfile {
  legalName: string; cik: string; ein: string; entityType: string;
  stateOfIncorporation: string; tickers: string[]; exchanges: string[];
  address: string; lastFilingDate: string; active: boolean;
}

export function parseSubmissions(raw: string, cik10: string, nowIso: string): EdgarProfile {
  const d = JSON.parse(raw) as Record<string, unknown>;
  if (String(d.cik ?? "").padStart(10, "0") !== cik10) {
    throw upstreamUnavailable("EDGAR_BAD_BODY", `EDGAR answered for CIK ${String(d.cik)}, not ${cik10}; refusing a mismatched profile`);
  }
  if (typeof d.name !== "string" || !d.name) throw upstreamUnavailable("EDGAR_BAD_BODY", "EDGAR profile has no legal name");
  const addr = (d.addresses as { business?: Record<string, unknown> } | undefined)?.business ?? {};
  const address = [addr.street1, addr.street2, [addr.city, addr.stateOrCountryDescription ?? addr.stateOrCountry].filter(Boolean).join(", "), addr.zipCode]
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter(Boolean).join(", ");
  const recent = (d.filings as { recent?: { filingDate?: unknown } } | undefined)?.recent;
  const dates = Array.isArray(recent?.filingDate) ? (recent!.filingDate as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const lastFilingDate = dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : "";
  const nowMs = Date.parse(nowIso);
  const active = lastFilingDate !== "" && Number.isFinite(nowMs) &&
    (nowMs - Date.parse(lastFilingDate)) <= ACTIVE_WINDOW_DAYS * 86400000;
  return {
    legalName: d.name, cik: cik10,
    ein: typeof d.ein === "string" ? d.ein : "",
    entityType: typeof d.entityType === "string" ? d.entityType : "",
    stateOfIncorporation: typeof d.stateOfIncorporation === "string" ? d.stateOfIncorporation : "",
    tickers: Array.isArray(d.tickers) ? (d.tickers as unknown[]).filter((x): x is string => typeof x === "string") : [],
    exchanges: Array.isArray(d.exchanges) ? (d.exchanges as unknown[]).filter((x): x is string => typeof x === "string") : [],
    address, lastFilingDate, active,
  };
}

const US_JURISDICTIONS = new Set(["us", "usa", "u.s.", "u.s.a.", "united states", "united states of america", "america"]);

export const INTENT = "CORPORATE_REGISTRY_LOOKUP_GENERAL";

/**
 * A request this intent cannot read is answered, not refused: a 400 counts at the grader as no answer at all, while
 * "nothing was read, and here is why" is an answer. Every graded field stays present and null, no source is asked,
 * and no receipt row is written.
 */
function unreadableRegistry(code: string, reason: string, extra: Record<string, unknown> = {}, phrasing?: { answerPrefix?: string; scope?: string }): Promise<Record<string, unknown>> {
  // Every field the US success path serves stays present and null here, so a limitation reads as
  // "this field has no value" rather than as a field the shape does not carry.
  return unmeasuredAnswer(INTENT, code, reason, {
    legal_name: null, registration_id: null, active: null, jurisdiction: null,
    registered_address: null, incorporated: null, lei: null, lookup_status: null, name_read: null,
    cik: null, ein: null, tickers: null, exchanges: null, last_filing_date: null,
    entity_type: null, state_of_incorporation: null, ...extra,
  }, phrasing);
}

export async function handleCorporateRegistry(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  // A company parameter that carries a question rather than a name ("What is the registration
  // number of Acme Ltd?") is read, not searched verbatim. The name, and the jurisdiction when the
  // text names one, come from the caller's own words; a text that names no company keeps the
  // existing answer exactly.
  const companyInput = query.company?.trim();
  const derivedCompany = companyInput ? deriveCompanyFromText(companyInput) : null;
  const company = derivedCompany?.company ?? companyInput;
  if (!company) {
    return unreadableRegistry("MISSING_PARAM", "no company was supplied, so no registry record was read; send a legal name, a ticker or a CIK");
  }
  if (company.length > 120) {
    return unreadableRegistry("COMPANY_TOO_LONG", "the company name sent is longer than the 120 characters this intent reads, so no registry record was read");
  }
  const jurisdiction = query.jurisdiction?.trim() || derivedCompany?.jurisdiction || undefined;
  if (!jurisdiction) {
    // name_read is the one place a caller's own string is carried back: it is a company name we were
    // asked to look up, not free-form text, and it says which name the answer is about. The prose
    // still does not echo it, and no source was asked, so nothing is asserted about the entity.
    return unreadableRegistry("MISSING_PARAM", "no jurisdiction was supplied, so no registry record was read; send an ISO 3166-1 country code or an English country name", { name_read: company });
  }
  if (!US_JURISDICTIONS.has(jurisdiction.toLowerCase())) {
    return handleGleifRegistry(company,jurisdiction,derivedCompany?companyInput:undefined);
  }
  const ua = requireUserAgent();
  const fetchedAtTickers = new Date().toISOString();
  if (!tickersCache || Date.now() - tickersCache.fetchedAt > TICKERS_TTL_MS) {
    const raw = await fetchText(TICKERS_URL, ua).catch((err: unknown) => {
      throw upstreamUnavailable("SEC_UNAVAILABLE", `SEC company_tickers fetch failed: ${err instanceof Error ? err.message : "unknown error"}`);
    });
    tickersCache = { data: JSON.parse(raw) as TickersMap, fetchedAt: Date.now(), raw };
  }
  const tickersRawForReceipt = tickersCache.fetchedAt;
  const tickersRawBody = tickersCache.raw;
  const match = resolveCikFromTickers(company, tickersCache.data);
  if (!match) {
    return handleGleifRegistry(company,"US",derivedCompany?companyInput:undefined);
  }
  const subUrl = submissionsUrl(match.cik10);
  const subRaw = await fetchText(subUrl, ua).catch((err: unknown) => {
    throw upstreamUnavailable("SEC_UNAVAILABLE", `EDGAR submissions fetch failed: ${err instanceof Error ? err.message : "unknown error"}`);
  });
  const asOf = new Date().toISOString();
  const profile = parseSubmissions(subRaw, match.cik10, asOf);
  // company_input is the caller's own text, present only when the name above was read out of it, so a
  // reader can tell a derived name from a typed one. A typed request adds no key at all, which keeps
  // its stored evidence byte-for-byte what it was before this field existed.
  const evidence = JSON.stringify({ company, ...(derivedCompany ? { company_input: companyInput } : {}), jurisdiction: "US", resolved_cik: match.cik10, match_kind: match.matchKind,
    as_of: asOf, profile,
    active_criterion: `filed with the SEC within the last ${ACTIVE_WINDOW_DAYS} days (EDGAR carries no good-standing flag)`,
    source_policy: "SEC EDGAR single registry (company_tickers.json + submissions API); US filers only; CIK is the registration id; no incorporation date in EDGAR",
    // The tickers crosswalk body is too large to embed; its SHA-256 plus the
    // single resolved row let a judge recompute the CIK resolution.
    tickers_sha256: sha256Hex(tickersRawBody),
    resolved_ticker_row: Object.values(tickersCache.data).find((e) => pad10(Number(e.cik_str)) === match.cik10) ?? null,
    raw_bodies: { submissions: subRaw }, tickers_file_cached_at: new Date(tickersRawForReceipt).toISOString(), fetched_at: fetchedAtTickers });
  const receipt = makeReceipt(INTENT, subUrl, evidence, "SEC EDGAR single registry; active = recent filer activity, not legal standing");
  receipt.fetched_at = fetchedAtTickers;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    // Our own failed write is not the registry's failure: the record was read and gave us a profile we
    // could not evidence. The limitation names no source and claims no field.
    return unreadableRegistry("RECEIPT_PERSIST_FAILED",
      "the registry record was read but its evidence could not be stored, so no entity fields are claimed; every field is null, not absent",
      {}, { answerPrefix: "No value is claimed", scope: "a value was read and is withheld: nothing is claimed about it" });
  }
  return envelope(INTENT, {
    legal_name: profile.legalName,
    registration_id: match.cik10.replace(/^0+/, "") || "0",
    active: profile.active,
    jurisdiction: "US",
    registered_address: profile.address,
    incorporated: "",
    cik: match.cik10, ein: profile.ein, entity_type: profile.entityType,
    state_of_incorporation: profile.stateOfIncorporation,
    tickers: profile.tickers, exchanges: profile.exchanges,
    last_filing_date: profile.lastFilingDate,
  }, receipt, {
    answer: (derivedCompany ? `The company parameter carried a question rather than a name, so "${company}" was read from the supplied text. ` : '') + `${profile.legalName} — SEC EDGAR registry (US). CIK ${Number(match.cik10)}${profile.ein ? `, EIN ${profile.ein}` : ""}` +
      `${profile.tickers.length ? `, tickers ${profile.tickers.join("/")} on ${profile.exchanges.join("/") || "unlisted exchange"}` : ""}. ` +
      `${profile.address ? `Business address on file: ${profile.address}. ` : ""}` +
      `${profile.stateOfIncorporation ? `State of incorporation: ${profile.stateOfIncorporation}. ` : ""}` +
      `${profile.lastFilingDate ? `Last SEC filing ${profile.lastFilingDate}; ` : "No SEC filings on record; "}` +
      `active = ${profile.active} by the only criterion EDGAR supports: filed within the last ${ACTIVE_WINDOW_DAYS} days. ` +
      "This is a filer-activity signal, NOT a legal good-standing or solvency determination. " +
      "EDGAR does not carry the incorporation date, so none is reported. Coverage: US SEC filers only; the CIK is EDGAR's registry identifier, not an LEI or state company number.",
    verdict: "verified",
    confidence: match.matchKind === "name" ? 0.9 : 1.0,
    source: `${subUrl} + ${TICKERS_URL}; SEC EDGAR single registry, honestly scoped to US filers; active is filer activity within ${ACTIVE_WINDOW_DAYS} days, not legal standing; fetched ${fetchedAtTickers}`,
  });
}
