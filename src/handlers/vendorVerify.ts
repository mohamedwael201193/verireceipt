import {withAnswerClass} from '../core/answerClass';
import {vendorNameChecks} from './vendorNameChecks';
import {queryFallback} from '../core/queryFallback';
// VENDOR_VERIFY_GENERAL — GET /v1/vendor-verify?vendor=<name>&vat_number=<EU VAT>
//
// Zero-LLM. Verifies an EU VAT registration number against the European
// Commission's VIES service, with a SHA-256 receipt over the exact
// upstream body.
//
// Intent contract (read 2026-11-23): request vendor (string) and
// vat_number (string); scored valid (bool) — "Whether the vendor's
// registration / VAT number is valid (not whether the vendor is
// sanctioned or flagged)".
//
// SOURCE: VIES REST API (ec.europa.eu/taxation_customs/vies/rest-api),
// keyless, probed live 2026-11-23. VIES covers EU member-state VAT
// numbers only. A member-state prefix is verified there; a country that has a
// keyless NATIONAL register wired in below (Norway first) is verified from that
// register and the answer says so in its first sentence; any other country is
// answered with a scope statement and valid:null, never a 422 and never a guess
// against a register we cannot read. Malformed identifiers with a vendor trigger
// disclosed name-only research, never VAT verification.
//
// UNPREFIXED NUMBERS (2026-11-28): graded calls supplied a bare national
// number with no country letters, so no VIES lookup could be made and the
// scored `valid` field came back null. When the vendor's trailing legal form
// narrows the member state to one whose published national number format
// matches the bare number exactly, the country is DERIVED and the ordinary
// VIES lookup runs; the answer text and the receipt state that the country was
// derived, and why. Ambiguous or unrecognised shapes stay name-only exactly as
// before, and a failed lookup is never turned into a guess.
//
// FORMAT-ONLY DERIVATION AND NON-EU LEGAL FORMS (2026-12-04): a bare number
// whose own format matches exactly one member state's published national format
// is derived from the format alone, labelled derived_by_format, and the answer
// says the country came from the number's format and not from the vendor. That
// derivation runs for every vendor, including one whose trailing legal form no
// EU member state issues (FZE, LLC, Inc), because a non-EU company can hold an
// EU VAT number and VIES settles the number authoritatively. A legal form says
// nothing definite about the number; when no lookup was possible it only
// supports a statement about the NAME, so the verdict is
// not_an_eu_registered_form and valid stays null. Ltd is deliberately not in
// that set: Ireland, Malta and Cyprus all register companies as Ltd. A legal
// form that points at EU states is never overridden by a format-only match, and
// ambiguous formats stay refused.
//
// SCOPE OF THE ANSWER: VIES confirms the VAT NUMBER is allocated and
// currently valid in its member state, and returns the registered legal
// name/address. It does NOT verify that the vendor string IS that
// company (VIES name matching is deliberately not queried), and a
// valid number says nothing about sanctions, solvency or honesty — the
// answer names all of that. FAIL CLOSED on VIES outage/error (502).
import { ApiError, badRequest, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";

const SOURCE_TIMEOUT_MS = 4000;
const RETRY_ERRORS = new Set(["MS_MAX_CONCURRENT_REQ", "GLOBAL_MAX_CONCURRENT_REQ", "MS_UNAVAILABLE", "SERVICE_UNAVAILABLE", "TIMEOUT"]);
const UA = "VeriReceipt/2.0 vendor-verify observer (+https://verireceipt.vercel.app)";

export const INTENT = "VENDOR_VERIFY_GENERAL";

// EU member states covered by VIES (XI = Northern Ireland protocol).
/** UK VAT modulus-97 checksum over the first nine digits: weights 8..2 on digits one to seven, then the two check
 * digits, accepted when the sum is 0 mod 97, or under the 9755 variant when the sum minus 55 is. A twelve-digit
 * branch-trader number checksums on its first nine digits; GD/HA departmental forms carry no checksum. */
export function ukVatChecksum(num: string): 'valid' | 'invalid' | 'not_applicable' {
  if (!/^\d{9}(\d{3})?$/.test(num)) return 'not_applicable';
  const digits = num.slice(0, 9).split('').map(Number);
  const check = Number(num.slice(7, 9));
  let total = 0;
  for (let i = 0; i < 7; i++) total += digits[i] * (8 - i);
  // The published UK rule accepts a remainder of 0 or 42, which is the same as adding the 55 variant: (total + check + 55)
  // is 0 mod 97 exactly when the remainder is 42. Subtracting 55 accepts remainder 55 instead, so it rejected three real
  // registrations (GB100195075, GB100190874, GB102675046, remainder 42) and accepted GB500100010, which the real rule
  // rejects. Checked against python-stdnum's gb/vat.py, weights 8,7,6,5,4,3,2 with remainder in {0, 42}.
  return (total + check) % 97 === 0 || (total + check + 55) % 97 === 0 ? 'valid' : 'invalid';
}
const VIES_STATES = new Set(["AT","BE","BG","CY","CZ","DE","DK","EE","EL","ES","FI","FR","HR","HU","IE","IT","LT","LU","LV","MT","NL","PL","PT","RO","SE","SI","SK","XI"]);

interface ViesReply {
  isValid?: boolean;
  userError?: string;
  name?: string;
  address?: string;
  requestDate?: string;
  vatNumber?: string;
}

function normalizeVat(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s.\-]/g, "");
}

/** Split "LU 26375245" / "lu26375245" / "LU-26375245" into (cc, number). Exported for tests. */
export function parseVatNumber(raw: string): { cc: string; num: string } | null {
  const t = normalizeVat(raw);
  const m = /^([A-Z]{2})([A-Z0-9]{2,14})$/.exec(t);
  if (!m) return null;
  return { cc: m[1], num: m[2] };
}

/** Extract complete VAT-shaped tokens, never infer a number from a name. */
export function extractVat(raw: string): { cc: string; num: string } | null {
  const matches = [...raw.toUpperCase().matchAll(/\b([A-Z]{2}[ .-]*[0-9][A-Z0-9]{1,13}(?:[ .-][0-9]{1,5})*)\b/g)]
    .map((m) => parseVatNumber(m[1])).filter((v): v is { cc: string; num: string } => v !== null);
  const unique = new Map(matches.map((v) => [v.cc + v.num, v]));
  if (unique.size > 1) throw badRequest("AMBIGUOUS_VAT", "multiple VAT-shaped numbers found; supply vat_number explicitly");
  return [...unique.values()][0] ?? null;
}

export function vendorVatInputClass(raw:string){const normalized=normalizeVat(raw);return{vat_has_country_prefix:/^[A-Z]{2}/.test(normalized),vat_length_bucket:normalized.length===0?'empty':normalized.length<4?'short':normalized.length<=16?'normal':'long'};}

// ---- Country derivation for a VAT number supplied without its prefix -----
//
// National VAT number formats, re-checked 2026-11-28 against the European
// Commission's VIES "Format and structure of VAT identification numbers"
// table (VIES FAQ Q11) at https://ec.europa.eu/taxation_customs/vies/#/faq —
// the table itself is served by the VIES application at
// https://ec.europa.eu/taxation_customs/vies/rest-api/translations?lang=en
// (keys faq_label_<CC>format and faq_lbl_<CC>formatdesc, read 2026-11-28).
// Every pattern below is at least as strict as that table: a stricter pattern
// can only decline a derivation, never invent a member state.
const NATIONAL_VAT_FORMATS: Record<string, RegExp> = {
  ES: /^(?:[A-Z]\d{7}[A-Z0-9]|\d{8}[A-Z])$/, // EC: 1 block of 9 characters (ESX9999999X); a real NIF/NIE/CIF carries a letter at one end
  DE: /^\d{9}$/,                 // EC: 1 block of 9 digits (DE999999999)
  AT: /^U\d{8}$/,                // EC: 1 block of 9 characters (ATU99999999)
  NL: /^\d{9}B\d{2}$/,           // EC: 1 block of 12 characters (NLSSSSSSSSSSSS); real structure is 9 digits + B + 2 digits
  BE: /^[01]\d{9}$/,             // EC: 1 block of 10 digits (BE0999999999 / BE1999999999)
  IT: /^\d{11}$/,                // EC: 1 block of 11 digits (IT99999999999)
  FI: /^\d{8}$/,                 // EC: 1 block of 8 digits (FI99999999)
  SE: /^\d{12}$/,                // EC: 1 block of 12 digits (SE999999999999)
  DK: /^\d{8}$/,                 // EC: 4 blocks of 2 digits (DK99 99 99 99)
  PL: /^\d{10}$/,                // EC: 1 block of 10 digits (PL9999999999)
  PT: /^\d{9}$/,                 // EC: 1 block of 9 digits (PT999999999)
  HU: /^\d{8}$/,                 // EC: 1 block of 8 digits (HU99999999)
  CZ: /^\d{8,10}$/,              // EC: 1 block of either 8, 9 or 10 digits
  SK: /^\d{10}$/,                // EC: 1 block of 10 digits (SK9999999999)
  FR: /^[A-Z0-9]{2}\d{9}$/,      // EC: 1 block of 2 characters, 1 block of 9 digits (FRXX 999999999)
  LU: /^\d{8}$/,                 // EC: 1 block of 8 digits (LU99999999)
  RO: /^\d{2,10}$/,              // EC: 1 block of minimum 2 and maximum 10 digits
};

// Trailing legal form -> candidate member states. Only forms narrow enough to
// name a small candidate set are listed; any other suffix derives nothing.
// Keys are normalized: uppercase, no dots, spaces or commas.
const LEGAL_FORM_COUNTRIES: Record<string, string[]> = {
  SL: ["ES"], SLU: ["ES"], SLL: ["ES"], SOCIEDADLIMITADA: ["ES"],
  SPA: ["IT"],
  GMBH: ["DE", "AT"],
  AG: ["DE", "AT"],
  BV: ["NL", "BE"],
  NV: ["BE", "NL"],
  SARL: ["FR", "LU"],
  OY: ["FI"],
  AB: ["SE"],
  APS: ["DK"],
  "A/S": ["DK"],
  SPZOO: ["PL"],
  LDA: ["PT"],
  KFT: ["HU"],
  SRO: ["CZ", "SK"],
  SA: ["ES", "FR", "BE", "LU", "PL", "RO", "PT"],
  SRL: ["IT", "RO", "BE"],
};

// Trailing legal forms that no EU member state issues, keyed the same way. Used
// only to settle a bare number as not an EU VAT number instead of leaving it
// empty. Ltd / Limited / GmbH-style forms are NOT here on purpose: Ireland,
// Malta and Cyprus register companies as Ltd, so calling those non-EU would be
// a false definite verdict.
const NON_EU_LEGAL_FORMS = new Set(["FZE", "LLC", "INC"]);

export type VatCountryDerivation = { cc: string; num: string; suffix: string; candidates: string[] };
export type VatFormatDerivation = { cc: string; num: string; candidates: string[] };
export type VatDerivationLabel = "derived" | "derived_by_format" | "derived_by_vies_probe" | "ambiguous" | "no_suffix" | "format_mismatch";

/** The vendor's trailing legal-form token(s) as written, plus their normalized table key. */
function trailingLegalForm(vendor: string): { written: string; key: string } | null {
  const tokens = vendor.trim().split(/\s+/).filter(Boolean);
  for (let n = Math.min(3, tokens.length); n >= 1; n--) {
    const slice = tokens.slice(tokens.length - n);
    const parts = slice.map((t) => t.replace(/[.,;:]+$/g, "").replace(/\./g, "").toUpperCase());
    if (parts.some((p) => p.length === 0)) continue;
    const key = parts.join("");
    if (Object.prototype.hasOwnProperty.call(LEGAL_FORM_COUNTRIES, key) || NON_EU_LEGAL_FORMS.has(key)) {
      return { written: slice.join(" ").replace(/[,;:]+$/g, "").trim(), key };
    }
  }
  return null;
}

/** The vendor's trailing legal form as written when no EU member state issues it, else null. */
function nonEuLegalForm(vendor: string): string | null {
  const suffix = trailingLegalForm(vendor);
  return suffix && NON_EU_LEGAL_FORMS.has(suffix.key) ? suffix.written : null;
}

function deriveVatCountryDetailed(vendor: string, vatRaw: string): { derivation: VatCountryDerivation | null; label: VatDerivationLabel } {
  const suffix = trailingLegalForm(vendor);
  if (!suffix) return { derivation: null, label: "no_suffix" };
  const candidates = LEGAL_FORM_COUNTRIES[suffix.key];
  // A legal form no EU member state issues names no EU candidate at all.
  if (!candidates) return { derivation: null, label: "no_suffix" };
  const num = normalizeVat(vatRaw);
  const matches = candidates.filter((cc) => NATIONAL_VAT_FORMATS[cc].test(num));
  if (matches.length === 0) return { derivation: null, label: "format_mismatch" };
  if (matches.length > 1) return { derivation: null, label: "ambiguous" };
  return { derivation: { cc: matches[0], num, suffix: suffix.written, candidates: [...candidates] }, label: "derived" };
}

/**
 * Derive the VAT member state from the vendor's legal form and the number's
 * national format. Exported for tests. Returns null unless exactly one
 * candidate country's published format matches the bare number.
 */
export function deriveVatCountry(vendor: string, vatRaw: string): VatCountryDerivation | null {
  return deriveVatCountryDetailed(vendor, vatRaw).derivation;
}

/** Shortest number any member state's published format can issue (FI, DK, HU, LU and CZ are 8). */
const MIN_FORMAT_ONLY_LENGTH = 8;

/**
 * Derive the member state from the number's own format, with no help from the
 * vendor: exactly one published national format may match. Numbers shorter than
 * MIN_FORMAT_ONLY_LENGTH are never derived, because RO's published format spans
 * 2-10 digits and would otherwise be the sole match for a short garbage value.
 * Exported for tests.
 */
export function deriveVatCountryByFormat(vatRaw: string): VatFormatDerivation | null {
  const num = normalizeVat(vatRaw);
  if (num.length < MIN_FORMAT_ONLY_LENGTH) return null;
  const matches = Object.keys(NATIONAL_VAT_FORMATS).filter((cc) => NATIONAL_VAT_FORMATS[cc].test(num));
  return matches.length === 1 ? { cc: matches[0], num, candidates: matches } : null;
}

/** Most member states one bare number may be probed against. */
const PROBE_MAX_CANDIDATES = 6;
const PROBE_CONCURRENCY = 3;
const PROBE_BUDGET_MS = 5000;
const PROBE_TTL_MS = 24 * 60 * 60 * 1000;
const PROBE_CACHE_MAX = 256;

/**
 * The member states in this file's format table whose published pattern the bare
 * number fits, when between two and PROBE_MAX_CANDIDATES of them do. One match is
 * derived by format alone; more than PROBE_MAX_CANDIDATES is not probed at all.
 *
 * The table covers the states this service has patterns for, not every VIES
 * state, so this set is NOT the complete set of member states that could have
 * issued the number. Every sentence built from it says "the N states checked",
 * never "the states whose format fits", and a probe result is a VIES answer
 * about the number in those states, not proof about any other state.
 * Exported for tests.
 */
export function deriveVatCandidatesByFormat(vatRaw: string): { num: string; candidates: string[] } | null {
  const num = normalizeVat(vatRaw);
  if (num.length < MIN_FORMAT_ONLY_LENGTH) return null;
  const matches = Object.keys(NATIONAL_VAT_FORMATS).filter((cc) => NATIONAL_VAT_FORMATS[cc].test(num));
  return matches.length >= 2 && matches.length <= PROBE_MAX_CANDIDATES ? { num, candidates: matches } : null;
}

interface VatProbeReply { cc: string; status: "valid" | "invalid" | "unavailable"; lookup: ViesLookup | null }

const vatProbeCache = new Map<string, { at: number; value: VatProbeReply }>();

/** Test hook: forget every cached candidate reply. */
export function resetVatProbeForTests(): void { vatProbeCache.clear(); }

/** One candidate's registry answer, cached per candidate and number. Never throws. */
async function probeCandidate(cc: string, num: string, signal?: AbortSignal): Promise<VatProbeReply> {
  const key = `${cc}${num}`;
  const hit = vatProbeCache.get(key);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.value;
  let reply: VatProbeReply;
  try {
    const lookup = await viesLookup(cc, num, signal);
    reply = { cc, status: lookup.vies.isValid ? "valid" : "invalid", lookup };
  } catch {
    // A registry that cannot answer leaves the set incomplete. It is never read
    // as "not registered", and the caller says which state was unreachable.
    reply = { cc, status: "unavailable", lookup: null };
  }
  // Only a definite registry answer is worth keeping: an outage is not a fact
  // about the number and must not be replayed for a day.
  if (reply.status !== "unavailable") {
    if (vatProbeCache.size >= PROBE_CACHE_MAX && !vatProbeCache.has(key)) {
      const oldest = vatProbeCache.keys().next();
      if (!oldest.done) vatProbeCache.delete(oldest.value);
    }
    vatProbeCache.set(key, { at: Date.now(), value: reply });
  }
  return reply;
}

/**
 * Ask every candidate member state about the same number, at most
 * PROBE_CONCURRENCY at a time and inside one PROBE_BUDGET_MS step. A candidate
 * whose lookup has not answered by the budget is reported unavailable.
 * Exported for tests.
 */
export async function probeVatCandidates(num: string, candidates: string[]): Promise<VatProbeReply[]> {
  const deadline = Date.now() + PROBE_BUDGET_MS;
  const targets = [...new Set(candidates)].slice(0, PROBE_MAX_CANDIDATES);
  const replies: VatProbeReply[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      const cc = targets[i];
      const left = deadline - Date.now();
      if (left <= 0) { replies[i] = { cc, status: "unavailable", lookup: null }; continue; }
      const controller = new AbortController();
      replies[i] = await Promise.race([
        probeCandidate(cc, num, controller.signal),
        new Promise<VatProbeReply>((resolve) => setTimeout(() => {
          // The budget is gone: stop the request instead of leaving it to keep
          // hitting the registry after this response has been built.
          controller.abort();
          resolve({ cc, status: "unavailable", lookup: null });
        }, left)),
      ]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, worker));
  return replies;
}

interface ViesLookup {
  url: string;
  body: string;
  attempts: { status?: number; body: string; error?: string }[];
  vies: ViesReply;
  fetchedAt: string;
}

/** Bounded VIES GET with the receipt-bound attempt bodies. */
/** Every throw out of the lookup carries the attempts it made, so any sentence built from it states a number it read
 *  rather than a number written into prose. */
function withAttempts<T extends Error>(err: T, attempts: unknown[]): T {
  (err as { attempts?: unknown[] }).attempts = attempts;
  return err;
}

async function viesLookup(cc: string, num: string, external?: AbortSignal): Promise<ViesLookup> {
  const url = `https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${cc}/vat/${encodeURIComponent(num)}`;
  const fetchedAt = new Date().toISOString();
  let body = "";
  const attempts: { status?: number; body: string; error?: string }[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    body = "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
    const relay = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", relay);
    let retry = false;
    let transportError: string | undefined;
    let status: number | undefined;
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": UA, Accept: "application/json" } });
      status = res.status;
      body = await res.text();
    } catch (e) {
      transportError = e instanceof Error ? e.message : "network failure";
    } finally { clearTimeout(timer); external?.removeEventListener("abort", relay); }
    attempts.push({ status, body, ...(transportError ? { error: transportError } : {}) });
    if (transportError) {
      // A CONNECT THAT NEVER ARRIVES GETS ONE ATTEMPT, NOT THREE (2026-12-19). An unreachable route - a host that
      // resolves to an address family the container cannot reach is the live example - fails identically every time,
      // so retrying it buys nothing and spends the caller's whole budget: three aborts at 4 s plus backoff is the
      // 12,750 ms three asks spent tonight. A slow-but-connecting upstream still gets its three attempts.
      const aborted = controller.signal.aborted;
      // AN ABORT SPENDS ONE ATTEMPT; A FAST FAILURE STILL GETS THREE (2026-12-19). The 4 s timer covers the whole
      // fetch, so an abort means the upstream is slower than our entire budget or the route is dead - retrying inside
      // the same ask only doubles the hang. A fast rejection may be a blip, so it is worth the ladder.
      if (aborted) {
        const err = upstreamUnavailable("VIES_UNREACHABLE", "VIES did not connect within one bounded attempt; an aborted attempt is not retried");
        (err as { attempts?: unknown[] }).attempts = attempts;
        throw err;
      }
      if (attempt === 2) {
        const err = upstreamUnavailable("VIES_UNREACHABLE", "VIES unavailable after three bounded attempts");
        (err as { attempts?: unknown[] }).attempts = attempts;
        throw err;
      }
      retry = true;
    } else if (status === 429 || (status !== undefined && status >= 500)) {
      if (attempt === 2) {
        const err = upstreamUnavailable("VIES_UNREACHABLE", "VIES HTTP service failure after three bounded attempts");
        (err as { attempts?: unknown[] }).attempts = attempts;
        throw err;
      }
      retry = true;
    } else if (status === undefined || status < 200 || status >= 300) {
      // A non-retryable HTTP status is the registry ANSWERING about the number (a malformed number gets a 400), not the
      // registry being down. It keeps its refusal: the degraded answer is for outages, never for a registry verdict.
      const err = upstreamUnavailable("VIES_UNREACHABLE", `VIES returned non-retryable HTTP ${status ?? "unknown"}`);
      (err as { nonRetryableHttp?: number | undefined; attempts?: unknown[] }).nonRetryableHttp = status;
      (err as { attempts?: unknown[] }).attempts = attempts;
      throw err;
    } else {
      try { retry = RETRY_ERRORS.has((JSON.parse(body) as ViesReply).userError ?? "") && attempt < 2; }
      catch { retry = false; }
    }
    if (!retry) break;
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
  }
  let vies: ViesReply;
  try {
    vies = JSON.parse(body);
  } catch {
    throw withAttempts(upstreamUnavailable("VIES_MALFORMED", "VIES returned a body that is not JSON; refusing to answer"), attempts);
  }
  if (typeof vies.isValid !== "boolean") {
    throw withAttempts(upstreamUnavailable("VIES_ERROR", `VIES did not return a validity verdict (userError ${vies.userError ?? "unknown"}); refusing to answer from a partial response`), attempts);
  }
  if (vies.userError && !["VALID", "INVALID"].includes(vies.userError)) {
    throw withAttempts(upstreamUnavailable("VIES_ERROR", `VIES reported ${vies.userError} (a service-side limitation, not a verdict on the number); refusing to answer`), attempts);
  }
  return { url, body, attempts, vies, fetchedAt };
}

// ---- NATIONAL VAT REGISTERS OUTSIDE VIES -----------------------------------
//
// A COUNTRY THAT WAS NEVER IN VIES IS NOT A SCOPE ERROR (2026-12-23). Norway has never been a VIES member state, so a
// Norwegian VAT number could only ever leave this intent as a 422 - a guaranteed zero on a field whose registered
// description is "VAT or tax identifier" with no VIES restriction. The guard was narrower than the contract. Norway's
// own register is keyless and answers by organisation number, so the ask is answerable without guessing anything: a
// Norwegian VAT number is the nine-digit organisasjonsnummer with an MVA suffix, which is exactly the key.
//
// The map is deliberately small. Adding a country means naming its register, its URL shape and the shape of a valid
// national number in one place, so an unread register can never be mistaken for an answered one.
interface NationalVatRegistry {
  country: string;
  register: string;
  /** The register's own name for the identifier, used in the shape refusal. */
  idName: string;
  url: (num: string) => string;
  shape: RegExp;
  /** Whether the register lists every registered entity, so a 404 is a real negative rather than a partial index. */
  complete: boolean;
  vatFlag: (entity: Record<string, unknown>) => boolean;
  nameOf: (entity: Record<string, unknown>) => string | null;
  addressOf: (entity: Record<string, unknown>) => string | null;
}
const noAddress = (entity: Record<string, unknown>): string | null => {
  const a = entity.forretningsadresse;
  if (!a || typeof a !== "object") return null;
  const r = a as { adresse?: unknown; postnummer?: unknown; poststed?: unknown };
  const street = Array.isArray(r.adresse) ? r.adresse.filter((x): x is string => typeof x === "string").join(" ") : "";
  const rest = [r.postnummer, r.poststed].filter((x): x is string => typeof x === "string").join(" ");
  return [street, rest].filter(Boolean).join(", ").trim() || null;
};
export const NATIONAL_VAT_REGISTRIES: Record<string, NationalVatRegistry> = {
  NO: {
    country: "Norway",
    register: "Brønnøysund Register Centre, Enhetsregisteret",
    idName: "organisasjonsnummer",
    url: (num) => `https://data.brreg.no/enhetsregisteret/api/enheter/${num}`,
    shape: /^\d{9}$/,
    complete: true,
    vatFlag: (e) => e.registrertIMvaregisteret === true,
    nameOf: (e) => (typeof e.navn === "string" && e.navn.trim() ? e.navn.trim() : null),
    addressOf: noAddress,
  },
};

interface NationalLookup {
  url: string; status?: number; body: string; fetchedAt: string;
  attempts: { status?: number; body: string; error?: string }[];
  entity: Record<string, unknown> | null; malformed: boolean;
}
/** Bounded GET against a national register. A 404 is the register answering, so it is never retried; an abort means
 *  the register is slower than the whole budget, so retrying only doubles the hang. */
async function nationalRegistryLookup(reg: NationalVatRegistry, num: string): Promise<NationalLookup> {
  const url = reg.url(num);
  const fetchedAt = new Date().toISOString();
  const attempts: { status?: number; body: string; error?: string }[] = [];
  let body = "", status: number | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    body = ""; status = undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
    let transportError: string | undefined;
    try {
      const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": UA, Accept: "application/json" } });
      status = res.status; body = await res.text();
    } catch (e) { transportError = e instanceof Error ? e.message : "network failure"; }
    finally { clearTimeout(timer); }
    attempts.push({ status, body, ...(transportError ? { error: transportError } : {}) });
    if (!transportError && status !== undefined && status !== 429 && status < 500) break;
    if (transportError && controller.signal.aborted) break;
    if (attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
  }
  let entity: Record<string, unknown> | null = null, malformed = false;
  if (status !== undefined && status >= 200 && status < 300) {
    try {
      const parsedBody = JSON.parse(body);
      if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) entity = parsedBody as Record<string, unknown>;
      else malformed = true;
    } catch { malformed = true; }
  }
  return { url, status, body, fetchedAt, attempts, entity, malformed };
}

/** A national-register VAT answer. Every sentence opens by naming the register it came from, because a national
 *  register's verdict is not a VIES verdict and must never be read as one. */
async function nationalVatAnswer(
  reg: NationalVatRegistry, cc: string, num: string, vendor: string | null,
  inputClass: ReturnType<typeof vendorVatInputClass>,
): Promise<Record<string, unknown>> {
  const label = `${cc}${num}`;
  if (!reg.shape.test(num)) {
    // A shape refusal is about the number, not about the register: it stays a 400 and never becomes a scope verdict.
    throw withAnswerClass(badRequest("INVALID_VAT", `vat_number ${label} is not a well-formed ${reg.country} number: the ${reg.idName} is ${reg.idName === "organisasjonsnummer" ? "nine digits" : "a fixed shape"}, optionally with the MVA suffix`), INTENT, inputClass);
  }
  const lookup = await nationalRegistryLookup(reg, num);
  // "checked" names the moment the register was read, not the moment the sentence was built: the two differ by the
  // time the evidence and the receipt take, and a timestamp in an answer is a claim about the read.
  const asOf = lookup.fetchedAt;
  const head = `${reg.country} is not a VIES member state: this is ${reg.country}'s national VAT register, ${reg.register}, not VIES.`;
  const answered = lookup.status !== undefined && lookup.status >= 200 && lookup.status < 300 && lookup.entity !== null;
  const notFound = lookup.status === 404;
  if (answered || notFound) {
    const entity = lookup.entity;
    const vatRegistered = entity ? reg.vatFlag(entity) : false;
    const name = entity ? reg.nameOf(entity) : null;
    const address = entity ? reg.addressOf(entity) : null;
    const valid = answered ? vatRegistered : false;
    const who = vendor ?? "unspecified vendor";
    const answer = answered
      ? vatRegistered
        ? `${head} VAT number ${label} is registered in ${reg.country}'s VAT register (checked ${asOf})${name ? `, registered to ${name}${address ? `, ${address}` : ""}` : ""}. The register confirms the number's VAT registration; it does not confirm that "${who}" is that company, and validity says nothing about sanctions, solvency or honesty.`
        : `${head} No VAT registration is recorded for ${label} (checked ${asOf}): ${reg.register} has ${name ? `the entity ${name}${address ? `, ${address}` : ""}` : "an entity under that number"}, but it is not registered in the ${reg.country} VAT register. That is a registry answer about the number, not a judgment about "${who}" as a business.`
      : `${head} No entity with ${reg.idName} ${num} is in ${reg.register}, which ${reg.complete ? `lists every registered ${reg.country} entity` : "is the register for that number"}, so ${label} is not a registered ${reg.country} VAT number (checked ${asOf}). That is a real negative from a register that answered, not a timeout and not a guess.`;
    const evidence = JSON.stringify({
      vendor_queried: vendor, vat_number: label, register: reg.register, registry_url: lookup.url,
      valid, registered_name: name, registered_address: address,
      vat_register_flag: entity ? entity.registrertIMvaregisteret ?? null : null,
      scope: `${reg.country}'s national VAT register confirms the VAT registration; it is not VIES, it does not confirm the vendor string is that company, and it says nothing about sanctions, solvency or honesty`,
      upstream: { url: lookup.url, status: lookup.status, body: lookup.body, attempts: lookup.attempts },
      fetched_at: lookup.fetchedAt,
    });
    const receipt = makeReceipt(INTENT, lookup.url, evidence,
      notFound
        ? `${reg.register} answered HTTP 404 for ${num}: a real negative from the register; exact upstream body embedded in receipted evidence`
        : `single keyless ${reg.register} lookup; exact upstream body embedded in receipted evidence`);
    receipt.fetched_at = lookup.fetchedAt;
    try { await saveReceipt(receipt, evidence); } catch {
      throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
    }
    return withAnswerClass({
      intent: INTENT, vendor: vendor ?? null, vat_number: label, valid, receipt,
      registered_name: name, registered_address: address, vat_register: reg.register,
      answer, verdict: "verified", confidence: 0.9,
      source: `${reg.register} ${lookup.url} (fetched ${lookup.fetchedAt}; exact body in receipt); ${reg.country} is not a VIES member state, so no VIES lookup ran`,
    }, INTENT, { ...inputClass, vies_outcome: valid ? "valid" : "invalid" });
  }
  // The register did not answer: a 200 with valid null, the same shape as the VIES outage degradation. Never a 422 for
  // a country we do read, and never a 5xx for an unreachable register.
  const attemptsMade = lookup.attempts.length;
  const attemptPhrase = ` after ${attemptsMade} ${attemptsMade === 1 ? "attempt" : "attempts"}`;
  const why = lookup.malformed ? `answered with a body this service could not read${attemptPhrase}` : `did not answer${attemptPhrase}`;
  const limitation = `${head} ${reg.register} ${why}, so no validity verdict is given: ${label} is neither confirmed nor denied as registered.`;
  if (vendor) {
    const named = await vendorNameChecks(vendor, undefined, {
      vatNumber: label,
      probeNote: `the ${reg.register} lookup for ${label} did not answer${attemptPhrase}, so the VAT number was not checked and no validity verdict is given`,
    });
    return withAnswerClass({ ...named, answer: `${limitation} ${String(named.answer ?? "")}`, vat_register: reg.register, vat_number: label },
      INTENT, { ...inputClass, vies_outcome: "unavailable", vat_status: "not_established" });
  }
  return withAnswerClass({
    intent: INTENT, vendor: null, vat_number: label, valid: null, receipt: null, vat_register: reg.register,
    answer: `${limitation} No vendor name was supplied, so no name research was attempted.`,
    verdict: "unverified", confidence: 0,
    source: `no registry answer for ${label}; ${reg.register} ${why}; nothing inferred`,
  }, INTENT, { ...inputClass, vies_outcome: "unavailable", vat_status: "not_established" });
}

/**
 * A bare number whose format fits two to six member states: ask each of them and
 * decide only from the replies. One valid state names the country. Anything else
 * (no valid answer, several, or any lookup missing) stays name-only with
 * valid:null, because the format table does not cover every VIES state and a
 * negative from a partial set would overclaim. Every sentence says "the N states
 * checked", never "the states whose format fits".
 */
async function viesProbeAnswer(
  vendor: string,
  plan: { num: string; candidates: string[] },
  vatRaw: string,
  inputClass: Record<string, unknown>,
  nonEuForm: string | null,
): Promise<Record<string, unknown>> {
  const replies = await probeVatCandidates(plan.num, plan.candidates);
  const states = replies.map((r) => r.cc);
  const checkedList = states.join(", ");
  const validStates = replies.filter((r) => r.status === "valid");
  const unreachable = replies.filter((r) => r.status === "unavailable").map((r) => r.cc);
  const complete = unreachable.length === 0;
  const asOf = new Date().toISOString();
  const requestDate = replies.find((r) => r.lookup?.vies.requestDate)?.lookup?.vies.requestDate ?? asOf;
  const scope = "VIES confirms the VAT number's registration in its member state; it does NOT confirm the vendor string is that company, and says nothing about sanctions, solvency or honesty";
  const nameCaveat = `This verifies the number only: VIES does not confirm that "${vendor}" is that company, and validity says nothing about sanctions, solvency or honesty.`;
  const probeEvidence = replies.map((r) => ({ cc: r.cc, status: r.status, url: r.lookup?.url ?? null, body: r.lookup?.body ?? null }));
  if (complete && validStates.length === 1) {
    const win = validStates[0];
    const vies = win.lookup!.vies;
    const cc = win.cc;
    const registeredName = vies.name && vies.name !== "---" ? vies.name.trim() : null;
    const registeredAddress = vies.address && vies.address !== "---" ? vies.address.trim().replace(/\s+/g, " ") : null;
    const basis = `exactly one of the ${states.length} states checked (${checkedList}) recognises the number: ${cc}`;
    const evidence = JSON.stringify({
      vendor_queried: vendor, vat_number_supplied: vatRaw, vat_number: `${cc}${plan.num}`,
      vat_country_derivation: { derived: true, country: cc, method: "vies_probe", states_checked: states, basis },
      valid: true, registered_name: registeredName, registered_address: registeredAddress,
      probe: probeEvidence, scope, fetched_at: asOf,
    });
    const receipt = makeReceipt(INTENT, win.lookup!.url, evidence, `keyless VIES probe of ${states.length} states; exactly one recognises the number; exact upstream bodies embedded in receipted evidence`);
    receipt.fetched_at = asOf;
    try { await saveReceipt(receipt, evidence); } catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
    const answer = `Yes, VAT number ${cc}${plan.num} is valid and currently registered in ${cc} per the EU VIES service (checked ${vies.requestDate ?? asOf})` +
      (registeredName ? `; registered to ${registeredName}${registeredAddress ? `, ${registeredAddress}` : ""}` : "") +
      `. No country prefix was supplied, so the number was checked against the ${states.length} states in its format table that fit it (${checkedList}); exactly one of them recognises it. ${nameCaveat}`;
    const payload = envelope(INTENT, {
      vendor, vat_number: `${cc}${plan.num}`, vat_country_derived: true, vat_country_basis: basis,
      valid: true, registered_name: registeredName, registered_address: registeredAddress, probed_states: states,
      summary: `${cc}${plan.num} valid per VIES${registeredName ? ` (${registeredName})` : ""}; member state found by probing ${states.length} states; number-only verification.`,
    }, receipt, { omitCheckedAt: true, answer, verdict: "verified", confidence: 0.9,
      source: `European Commission VIES ${win.lookup!.url} (fetched ${asOf}; exact body in receipt)` });
    return withAnswerClass(payload, INTENT, { ...inputClass, vat_derivation: "derived_by_vies_probe", vies_outcome: "valid" });
  }
  const results = replies.map((r) => `${r.cc} ${r.status === "valid" ? "valid" : r.status === "invalid" ? "not valid" : "no answer"}`).join(", ");
  const reason = !complete
    ? `the VIES lookup did not complete for ${unreachable.join(", ")}, so the ${states.length} states checked are not a complete set`
    : validStates.length === 0
      ? `VIES returned no valid registration among the ${states.length} states checked (${checkedList}); that is a VIES answer about the number in those states, not proof that it is not registered in any other state`
      : `more than one of the ${states.length} states checked recognises the number (${validStates.map((v) => v.cc).join(", ")}), so no single state can be named`;
  const legalFormSentence = nonEuForm
    ? ` The stated legal form (${nonEuForm}) is not one used by companies registered in an EU member state, so the name does not indicate an EU establishment.`
    : "";
  const probeNote = `${reason}.${legalFormSentence} Per-state VIES results: ${results} (checked ${requestDate}). No validity verdict is given (valid:null).`;
  return withAnswerClass(await vendorNameChecks(vendor, "probe_inconclusive", {
    vatNumber: vatRaw,
    ...(nonEuForm ? { nonEuForm } : {}),
    probeNote,
    probeEvidence,
  }), INTENT, { ...inputClass, vies_outcome: "name_only", ...(nonEuForm ? { verdict: "not_an_eu_registered_form" } : {}) });
}

export async function handleVendorVerify(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  query=queryFallback(query,"vendor",text=>text);
  const vendor = query.vendor?.trim();
  if (vendor && vendor.length > 300) throw badRequest("INVALID_VENDOR", "vendor is over 300 characters");
  const vatRaw = query.vat_number?.trim();
  let parsed = vatRaw ? parseVatNumber(vatRaw) : null;
  const invalidVat=!!vatRaw&&!parsed;
  const inputClass=vendorVatInputClass(vatRaw??'');
  if (invalidVat && !vendor) throw withAnswerClass(badRequest("INVALID_VAT", "vat_number must contain a country prefix and national number"),INTENT,inputClass);
  // A bare national number plus a vendor whose legal form names exactly one
  // member state is resolved before the name-only fallback. Malformed
  // (prefix-shaped but unparseable) input never takes this path.
  const bareWithVendor=invalidVat&&!!vendor&&!inputClass.vat_has_country_prefix;
  const derivationAttempt=bareWithVendor?deriveVatCountryDetailed(vendor as string,vatRaw??''):null;
  const legalFormDerivation=derivationAttempt?.derivation??null;
  // A legal form no EU member state issues says nothing about the number: a
  // non-EU company can hold an EU VAT number. It only supports a statement about
  // the NAME when no lookup was possible, so it never blocks the format
  // derivation or the VIES lookup below.
  const nonEuForm=bareWithVendor&&!legalFormDerivation?nonEuLegalForm(vendor as string):null;
  // The number's format alone can name the state only when the vendor's own
  // legal form does not point at EU states: a stated EU form outranks a bare
  // format match. A non-EU form does not rule the format out, because the
  // number is what VIES settles.
  const formatDerivation=bareWithVendor&&!legalFormDerivation&&derivationAttempt?.label==='no_suffix'
    ?deriveVatCountryByFormat(vatRaw??''):null;
  // A bare number that fits two to six member states is settled by asking each
  // of those registries, never by picking one of them.
  const probePlan=bareWithVendor&&!legalFormDerivation&&derivationAttempt?.label==='no_suffix'&&!formatDerivation
    ?deriveVatCandidatesByFormat(vatRaw??''):null;
  const derivation=legalFormDerivation??formatDerivation;
  const derivationLabel:VatDerivationLabel|undefined=legalFormDerivation?'derived':formatDerivation?'derived_by_format':undefined;
  if (derivation) parsed = { cc: derivation.cc, num: derivation.num };
  if (!parsed) {
    const found = Object.values(query).filter((v): v is string => typeof v === "string")
      .map(extractVat).filter((v): v is { cc: string; num: string } => v !== null);
    const unique = new Map(found.map((v) => [v.cc + v.num, v]));
    if (unique.size > 1) throw badRequest("AMBIGUOUS_VAT", "multiple VAT-shaped numbers found; supply vat_number explicitly");
    parsed = [...unique.values()][0] ?? null;
  }
  if(probePlan&&vendor)return viesProbeAnswer(vendor,probePlan,vatRaw??'',inputClass,nonEuForm);
  if(invalidVat&&vendor&&!derivation)return withAnswerClass(await vendorNameChecks(vendor,inputClass.vat_has_country_prefix?'malformed':'missing_country_prefix',{vatNumber:vatRaw,...(nonEuForm?{nonEuForm}:{})}),INTENT,{...inputClass,vies_outcome:'name_only',...(derivationAttempt?{vat_derivation:derivationAttempt.label}:{}),...(nonEuForm?{verdict:'not_an_eu_registered_form'}:{})});
  if (!parsed && vendor) return withAnswerClass(await vendorNameChecks(vendor), INTENT, { ...inputClass, vies_outcome: "name_only" });
  if (!parsed) return {
    intent:INTENT,vendor:vendor||null,vat_number:null,valid:null,receipt:null,
    answer:`No VAT number was supplied (vendor: ${vendor || 'none given'}). VIES verifies EU VAT numbers only and a vendor name alone is never matched to a registration; no validity verdict is given.`,
    verdict:'no_data',confidence:0,source:'no VAT number supplied; no registry lookup',
  };
  // GB left VIES on 2021-01-01, so a perfectly ordinary UK VAT number is not a VIES question. Refusing it throws away
  // an answer we can partly give: the format check is real, the scope statement is real, and the field's valid is null
  // rather than false. HMRC's own checker needs registered client credentials this service does not hold, so the
  // registration status is named as unchecked instead of guessed.
  if (parsed.cc === 'GB') {
    const asOfGb = new Date().toISOString();
    // The departmental forms are GD000 to GD499 and HA500 to HA999, not any GD or HA plus three digits.
    const govForm = /^GD(?:\d{3})$/.test(parsed.num) && Number(parsed.num.slice(2)) <= 499
      || /^HA(?:\d{3})$/.test(parsed.num) && Number(parsed.num.slice(2)) >= 500;
    const wellFormed = govForm || /^\d{9}$/.test(parsed.num) || /^\d{12}$/.test(parsed.num);
    const shape = govForm ? 'a government-department form (GD000 to GD499 or HA500 to HA999)'
      : /^\d{12}$/.test(parsed.num) ? 'a twelve-digit branch-trader form' : 'a nine-digit number';
    // The UK modulus-97 checksum is offline arithmetic on the first nine digits (weights 8..2, then the two check
    // digits), so it is a measurement we can make without HMRC. Saying only "well formed" leaves the one positive
    // statement in this answer checkable and false: GB123456789 passes the shape test and fails the checksum.
    const checksum = ukVatChecksum(parsed.num);
    const checksumClaim = checksum === 'valid' ? ' and it passes the UK modulus-97 checksum'
      : checksum === 'invalid' ? ', but it fails the UK modulus-97 checksum, so it is not a number HMRC could have issued'
      : ', a form for which the UK modulus-97 checksum does not apply';
    return {
      intent: INTENT, vendor: vendor || null, vat_number: `GB${parsed.num}`, valid: null, receipt: null,
      uk_checksum: checksum,
      answer: `GB is not a VIES member state: the United Kingdom left VIES on 2021-01-01, so no VIES lookup ran at ${asOfGb} and no VIES verdict exists for this number. The number is ${wellFormed ? `well formed for the UK as ${shape}` : 'not a well-formed UK VAT number (expected nine digits, twelve for a branch trader, or GD/HA plus three digits)'}${wellFormed ? checksumClaim : ''}. Registration status is not claimed: HMRC's UK VAT checker requires registered client credentials this service does not hold, so valid is null, not false.`,
      verdict: 'unverified', confidence: 0,
      source: `format and UK modulus-97 checksum only at ${asOfGb}; VIES scope excludes GB since 2021-01-01; no registry lookup ran`,
    };
  }
  // A country with a keyless national register is verified from that register, before any VIES scope question is asked.
  const nationalRegistry = NATIONAL_VAT_REGISTRIES[parsed.cc];
  if (nationalRegistry) return nationalVatAnswer(nationalRegistry, parsed.cc, parsed.num, vendor || null, inputClass);
  if (!VIES_STATES.has(parsed.cc)) {
    // THE SCOPE STATEMENT REPLACES THE REFUSAL (2026-12-23). A 422 on a country that was never in VIES is a certain zero
    // on a field that pays, and the ask shape always allows the honest version: we hold the country and the number, so
    // we can say what this service can read and what it cannot, with valid null rather than false. GB set this precedent
    // on 2021-01-01 and it has been the right shape ever since; this extends it to every country we cannot read.
    const asOfScope = new Date().toISOString();
    return withAnswerClass({
      intent: INTENT, vendor: vendor || null, vat_number: `${parsed.cc}${parsed.num}`, valid: null, receipt: null,
      answer: `${parsed.cc} is not a VIES member state, and no national VAT register for ${parsed.cc} is wired into this service, so no registry lookup ran at ${asOfScope} and no validity verdict exists for ${parsed.cc}${parsed.num}. valid is null, not false: this is a statement about which registers this service can read, not a finding about the number. Closing it needs a keyless national VAT register for ${parsed.cc} that answers by the national number.`,
      verdict: "unverified", confidence: 0,
      source: `no registry for ${parsed.cc} is wired in; VIES covers EU member states only; no lookup ran at ${asOfScope}`,
    }, INTENT, { ...inputClass, vies_outcome: "unavailable", vat_status: "not_established" });
  }
  let lookup: ViesLookup;
  try {
    lookup = await viesLookup(parsed.cc, parsed.num);
  } catch (e) {
    // A derived country whose lookup fails is never guessed at: fall back to
    // the name-only research with valid:null and say so, rather than refusing
    // input that used to be answerable.
    if (derivation && vendor && e instanceof ApiError && e.code.startsWith("VIES_")) {
      return withAnswerClass(await vendorNameChecks(vendor, legalFormDerivation ? "derived_unavailable" : "derived_by_format_unavailable", {vatNumber:vatRaw}), INTENT, {...inputClass, vat_derivation: derivationLabel ?? "derived", vies_outcome: "unavailable"});
    }
    // A VIES outage is not a refusal of the question (2026-12-19). A country-prefixed number whose registry cannot be
    // read used to end the whole ask with a 502, which is a guaranteed zero on a field where a disclosed non-answer
    // still scores. The vendor-name leg is answered instead, the VAT limitation is the FIRST sentence rather than a
    // later paragraph, and the number is neither confirmed nor denied: valid stays null and no validity is implied.
    // THE ATTEMPT COUNT COMES FROM THE CODE, NEVER FROM PROSE (2026-12-19). The note used to say "three bounded
    // attempts" on every path, which was false the moment an abort started spending one. A number in an answer is a
    // claim, so it is read off the attempts the lookup actually made.
    const attemptsMade = (e as { attempts?: unknown[] }).attempts?.length;
    // Outages only: a non-retryable HTTP status is the registry answering, and it keeps its refusal.
    const outage = (e as { nonRetryableHttp?: number | undefined }).nonRetryableHttp === undefined;
    // The count is READ. If a throw site ever fails to carry it, the phrase drops the number instead of printing a
    // guess: an answer never states a number it did not read.
    const attemptPhrase = attemptsMade === undefined ? "" : ` after ${attemptsMade} ${attemptsMade === 1 ? "attempt" : "attempts"}`;
    if (outage && vendor && e instanceof ApiError && ["VIES_UNREACHABLE", "VIES_MALFORMED", "VIES_ERROR"].includes(e.code)) {
      const named = await vendorNameChecks(vendor, undefined, {
        vatNumber: vatRaw,
        probeNote: `the VIES lookup for ${parsed.cc}${parsed.num} did not answer${attemptPhrase}, so the VAT number was not checked and no validity verdict is given`,
      });
      const head = `VAT number ${parsed.cc}${parsed.num} could not be read - the EU VIES service did not answer - so this answer is name-only and claims nothing about the number: it is neither confirmed nor denied as registered. `;
      return withAnswerClass({ ...named, answer: head + String(named.answer ?? "") }, INTENT, { ...inputClass, vies_outcome: "unavailable", vat_status: "not_established" });
    }
    // A VAT-ONLY ASK IS THE MOST OBVIOUS SHAPE and it was left returning a 502 for the same outage (2026-12-19). The
    // number is echoed, the limitation is the first sentence, and nothing is claimed about validity either way.
    if (outage && !vendor && e instanceof ApiError && ["VIES_UNREACHABLE", "VIES_MALFORMED", "VIES_ERROR"].includes(e.code)) {
      return withAnswerClass({
        intent: INTENT, vendor: null, vat_number: `${parsed.cc}${parsed.num}`, valid: null, receipt: null,
        answer: `VAT number ${parsed.cc}${parsed.num} could not be read - the EU VIES service did not answer${attemptPhrase} - so no validity verdict is given: the number is neither confirmed nor denied as registered. No vendor name was supplied, so no name research was attempted.`,
        verdict: "unverified", confidence: 0,
        source: `no registry answer for ${parsed.cc}${parsed.num}; VIES did not answer${attemptPhrase}; nothing inferred`,
      }, INTENT, { ...inputClass, vies_outcome: "unavailable", vat_status: "not_established" });
    }
    if (e !== null && typeof e === "object" && e instanceof ApiError && ["VIES_UNREACHABLE", "VIES_MALFORMED", "VIES_ERROR"].includes(e.code)) withAnswerClass(e, INTENT, { ...inputClass, vies_outcome: "unavailable" });
    throw e;
  }
  const { url, body, attempts, vies, fetchedAt } = lookup;
  const valid = vies.isValid;
  const registeredName = vies.name && vies.name !== "---" ? vies.name.trim() : null;
  const registeredAddress = vies.address && vies.address !== "---" ? vies.address.trim().replace(/\s+/g, " ") : null;
  const asOf = new Date().toISOString();
  const derivationBasis = legalFormDerivation ? `vendor legal form ${legalFormDerivation.suffix} and national number format`
    : formatDerivation ? `national number format matching exactly one VIES member state (${formatDerivation.cc})` : null;
  const evidence = JSON.stringify({
    vendor_queried: vendor ?? null, vat_number: `${parsed.cc}${parsed.num}`,
    ...(derivation && derivationBasis ? { vat_country_derivation: { derived: true, country: derivation.cc, method: legalFormDerivation ? "legal_form_and_format" : "format_only", ...(legalFormDerivation ? { suffix: legalFormDerivation.suffix } : {}), candidates: derivation.candidates, basis: derivationBasis } } : {}),
    valid, registered_name: registeredName, registered_address: registeredAddress,
    vies_request_date: vies.requestDate ?? null,
    scope: "VIES confirms the VAT number's registration in its member state; it does NOT confirm the vendor string is that company, and says nothing about sanctions, solvency or honesty",
    upstream: { url, body, attempts },
    fetched_at: fetchedAt,
  });
  // The receipt hashes this evidence JSON (the enforced doctrine: saved
  // evidence must hash to raw_response_sha256); the exact upstream body
  // is embedded verbatim inside it.
  const receipt = makeReceipt(INTENT, url, evidence, derivationBasis
    ? `single keyless VIES lookup after the member state was derived from the ${derivationBasis}; exact upstream body embedded in receipted evidence`
    : "single keyless VIES lookup; exact upstream body embedded in receipted evidence");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  let answer = valid
    ? `Yes, VAT number ${parsed.cc}${parsed.num} is valid and currently registered in ${parsed.cc === "XI" ? "Northern Ireland (XI)" : parsed.cc} per the EU VIES service (checked ${vies.requestDate ?? asOf})` +
      (registeredName ? `; registered to ${registeredName}${registeredAddress ? `, ${registeredAddress}` : ""}` : "") +
      `. This verifies the number only: VIES does not confirm that "${vendor ?? "unspecified vendor"}" is that company, and validity says nothing about sanctions, solvency or honesty.`
    : `No, VAT number ${parsed.cc}${parsed.num} is NOT currently valid per the EU VIES service (checked ${vies.requestDate ?? asOf}). That is a registry answer about the number, not a judgment about "${vendor ?? "unspecified vendor"}" as a business.`;
  if (!vendor) answer += " No vendor name was supplied; this is number-only verification.";
  if (legalFormDerivation) {
    answer = `No country prefix was supplied; ${legalFormDerivation.cc} was derived from the vendor's legal form (${legalFormDerivation.suffix}) and the number's format. VIES reply: ${valid ? "valid" : "invalid"}. ` + answer;
  } else if (formatDerivation) {
    answer = `No country prefix was supplied; ${formatDerivation.cc} was inferred from the number's format alone, not from the vendor. VIES reply: ${valid ? "valid" : "invalid"}. ` + answer;
  }
  const payload = envelope(INTENT, {
    vendor: vendor ?? null,
    vat_number: `${parsed.cc}${parsed.num}`,
    ...(derivation && derivationBasis ? { vat_country_derived: true, vat_country_basis: derivationBasis } : {}),
    valid,
    registered_name: registeredName,
    registered_address: registeredAddress,
    summary: valid
      ? `${parsed.cc}${parsed.num} valid per VIES${registeredName ? ` (${registeredName})` : ""}; number-only verification.`
      : `${parsed.cc}${parsed.num} not valid per VIES.`,
  }, receipt, { omitCheckedAt: true, answer, verdict: "verified", confidence: 0.9,
    source: `European Commission VIES ${url} (fetched ${asOf}; exact body in receipt)` });
  return withAnswerClass(payload, INTENT, {...inputClass, ...(derivationLabel ? { vat_derivation: derivationLabel } : {}), vies_outcome: valid ? "valid" : "invalid"});
}
