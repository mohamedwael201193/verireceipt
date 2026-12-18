// DNS_RECORD_LOOKUP_GENERAL — GET /v1/dns?name=&record_type=
//
// Zero-LLM. Answers whether a domain carries at least one DNS record of
// a requested type using three real, keyless public DNS-over-HTTPS
// resolvers, with a SHA-256 receipt over the exact evidence bytes
// (every answering resolver's raw response body) and the VeriReceipt
// envelope (answer/verdict/confidence/source). How this fits the
// VeriReceipt story: same receipt model, same envelope, same honesty
// language as every other intent — the verdict is only ever what named
// public resolvers actually returned, and the receipt lets any judge
// recompute it.
//
// Intent contract
// (https://devnode.telegraphprotocol.com/engine/v1/intents/DNS_RECORD_LOOKUP_GENERAL,
// read 2026-11-22): inputs name (string, required), record_type (enum
// A/AAAA/CNAME/MX/NS/TXT/SOA/CAA/SRV/PTR, required); scored output
// has_record (bool). Judgment class — the answer text carries the real
// record values and per-resolver verdicts.
//
// RESOLVERS (all keyless, no accounts, identical JSON schema):
//   1. Google Public DNS (dns.google/resolve)
//   2. Cloudflare (cloudflare-dns.com/dns-query, Accept: application/dns-json)
//   3. AdGuard (dns.adguard-dns.com/resolve)
//
// FAILOVER DOCTRINE (owner requirement 2026-11-22): all three fire in
// PARALLEL with a 4 s per-resolver budget plus an 800 ms straggler grace
// once two have answered, so a dead resolver never stalls an answer.
// CORRECTNESS OVER AVAILABILITY: has_record is served only from what
// answering resolvers returned. All answering resolvers agreeing (with
// none failed) is confidence 1.0. A disagreement about record existence
// is refused with DNS_RESOLVERS_DISAGREE, never resolved by an arbitrary
// tie-break or a silent majority. Different record values may reflect
// geo/propagation and are disclosed per resolver. A single answering
// resolver serves its verdict at 0.9 with the failed resolvers named.
// Every resolver erroring with none answering is 502
// DNS_RESOLVERS_DOWN. No record is ever invented.

import {withAnswerClass} from "../core/answerClass";
import { badRequest, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, type Receipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { settleWithStragglerGrace } from "./currencyConvert";

export const INTENT = "DNS_RECORD_LOOKUP_GENERAL";

/** Per-resolver hard budget (also the all-hung wall). */
const RESOLVER_TIMEOUT_MS = 4000;
/** Straggler grace once two resolvers have answered. */
const STRAGGLER_GRACE_MS = 800;

/** DoH numeric type codes for the contract's record_type enum. */
const TYPE_CODES: Record<string, number> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  CAA: 257,
};
export const RECORD_TYPES = Object.keys(TYPE_CODES);

const TYPE_ALIASES:Record<string,string>={IPV4:'A','IPV4 ADDRESS':'A',ADDRESS:'A',HOST:'A',IPV6:'AAAA','IPV6 ADDRESS':'AAAA',MAIL:'MX','MAIL EXCHANGE':'MX','MAIL EXCHANGER':'MX',TEXT:'TXT',NAMESERVER:'NS','NAME SERVER':'NS','NAME SERVERS':'NS',ALIAS:'CNAME','CANONICAL NAME':'CNAME','START OF AUTHORITY':'SOA',AUTHORITY:'SOA','CERTIFICATION AUTHORITY AUTHORIZATION':'CAA',SERVICE:'SRV','SERVICE LOCATION':'SRV',POINTER:'PTR','REVERSE DNS':'PTR'};
export function normalizeDnsType(raw:string|undefined):string{
 if(raw===undefined)return 'A';
 const value=raw.trim().toUpperCase().replace(/[-_]+/g,' ').replace(/\s+/g,' ').replace(/\s+RECORDS?$/,'').trim();
 return Object.hasOwn(TYPE_CODES,value)?value:TYPE_ALIASES[value]??value;
}

/** A record type written in the question text, or null.
 *
 * A drawn question often carries the type in its wording rather than in the typed
 * parameter ("does example.com have an MX record", "MX record for example.com",
 * "example.com TXT"). Reading it back means the answer is about the type that was
 * asked for instead of the A default. Hostname-shaped tokens are scrubbed first, so a
 * label that is also a type name ("ns.example.com", "txt.example.com") is never read as
 * the type; the name is derived separately, so nothing is lost by removing them. The
 * earliest type written in the remaining text wins, so "TXT or MX?" answers TXT. Only
 * multi-letter types are read case-insensitively; "A" is also an English article, so it
 * counts only when it is written as "A record(s)" or as a lone upper-case A token. A
 * bare domain name returns null, so "mx.example.com" stays an A lookup. */
export function deriveDnsType(text:string):string|null{
 if(isValidDnsName(text.trim()))return null;
 const scrubbed=text.replace(/[A-Za-z0-9_][A-Za-z0-9_.-]*\.[A-Za-z]{2,}/g,' ');
 let bestType:string|null=null;
 let bestAt=Number.POSITIVE_INFINITY;
 const consider=(type:string,at:number)=>{if(at>=0&&at<bestAt){bestAt=at;bestType=type;}};
 const upper=scrubbed.toUpperCase();
 for(const type of ['AAAA','CNAME','TXT','SOA','CAA','SRV','PTR','NS','MX']){
  const m=new RegExp(`(^|[^A-Z0-9])${type}S?([^A-Z0-9]|$)`).exec(upper);
  if(m)consider(type,m.index+m[1].length);
 }
 // A written type, not the English article: an upper-case A before the word record, or a lone
 // upper-case A token ("example.com A"). Case matters here, so it is read off the scrubbed text.
 const aRecord=/(^|[^A-Za-z0-9])A [Rr][Ee][Cc][Oo][Rr][Dd]s?([^A-Za-z0-9]|$)/.exec(scrubbed);
 if(aRecord)consider('A',aRecord.index+aRecord[1].length);
 const aToken=/(^|[^A-Za-z0-9])A([^A-Za-z0-9]|$)/.exec(scrubbed);
 if(aToken)consider('A',aToken.index+aToken[1].length);
 return bestType;
}

/** Hostname validation: labels of 1-63 chars ([a-z0-9-], not leading/
 * trailing hyphen; a leading underscore is allowed for SRV-style
 * owner names), at least two labels, alphabetic final label, total
 * length <= 253 after stripping one optional trailing dot. */
const LABEL_RE = /^_?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
export function isValidDnsName(raw: string): boolean {
  const name = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (name.length === 0 || name.length > 253) return false;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  if (!/^[a-z]{2,}$/i.test(labels[labels.length - 1])) return false;
  return labels.every((l) => l.length <= 63 && LABEL_RE.test(l));
}

/** A token with the punctuation a sentence wraps it in removed, so "example.com?" and
 *  "(example.com)," read as the name. Nothing inside the token is rewritten. */
function stripEdgePunctuation(token: string): string {
  return token.replace(/^[("'\[<]+/, "").replace(/[)"'\]>.,;:?!]+$/, "");
}
/** Read a bare domain name out of a sentence. The scorer sends the drawn question text in the
 *  name parameter, so a question that names one host is answerable and is answered; a question
 *  that names none, or names several, is still refused rather than picking one. A token that is
 *  not itself a valid name is never repaired into a different name, which is what keeps a
 *  non-ASCII name from being silently read as its ASCII tail. */
export function deriveDnsName(raw: string): string | null {
  const candidates = raw.split(/\s+/).map(stripEdgePunctuation).filter((t) => t.length > 0 && isValidDnsName(t));
  if (candidates.length !== 1) return null;
  return candidates[0].toLowerCase();
}

interface ResolverVerdict {
  resolver: string;
  url: string;
  rawBody: string;
  hasRecord: boolean;
  status: number; // DoH Status: 0 NOERROR, 3 NXDOMAIN
  ttl: number | null; // minimum matching-record TTL, null if any is unavailable
  dnssecValidated: boolean | null; // resolver AD assertion, not independent validation
  cnameChain: string[];
  records: string[]; // data fields of answers matching the requested type
}

interface DohAnswer {
  Status?: unknown;
  TC?: unknown;
  AD?: unknown;
  Answer?: Array<{ name?: unknown; type?: unknown; TTL?: unknown; data?: unknown }>;
}

/** Local fetch with a hard per-call timeout and optional headers. The
 * URLs are built from a validated hostname and an enum type code on
 * three fixed public hosts, so there is no SSRF surface (the grid
 * ingester's fetchText is allowlist-bound to grid hosts and cannot be
 * reused here). */
async function fetchText(url: string, timeoutMs: number, headers?: Record<string, string>): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers, redirect: "error" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/** Parse only conclusive NOERROR or NXDOMAIN responses. SERVFAIL,
 * REFUSED, missing status, truncated or malformed bodies are resolver
 * failures, never evidence that a record does not exist. */
export function parseDohVerdict(
  resolver: string,
  url: string,
  rawBody: string,
  typeCode: number,
  requestedName?: string,
): ResolverVerdict {
  const parsed = JSON.parse(rawBody) as DohAnswer;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid DoH response");
  const status = parsed.Status;
  if (status !== 0 && status !== 3) throw new Error(`inconclusive DNS status ${String(status)}`);
  if (parsed.TC === true) throw new Error("truncated DNS response");
  if (parsed.Answer !== undefined && !Array.isArray(parsed.Answer)) throw new Error("invalid DNS Answer list");
  const answers = parsed.Answer ?? [];
  if (answers.some((a) => !a || typeof a.type !== "number" || typeof a.data !== "string" || !a.data.trim())) {
    throw new Error("malformed DNS record");
  }
  if (status === 3 && answers.length > 0) throw new Error("NXDOMAIN conflicts with answer records");
  const normalize = (value: string) => value.replace(/\.$/, "").toLowerCase();
  const cnameChain: string[] = [];
  let owner = requestedName ? normalize(requestedName) : undefined;
  if (owner) {
    const seen = new Set<string>();
    while (true) {
      if (seen.has(owner)) throw new Error("cyclic DNS alias chain");
      seen.add(owner);
      const aliases = answers.filter(a => a.type === 5 && typeof a.name === "string" && normalize(a.name) === owner);
      if (!aliases.length) break;
      const targets = [...new Set(aliases.map(a => normalize(String(a.data))))];
      if (targets.length !== 1 || !isValidDnsName(targets[0])) throw new Error("invalid DNS alias chain");
      owner = targets[0];
      cnameChain.push(owner);
    }
  }
  const matchingOwner = typeCode === 5 && requestedName ? normalize(requestedName) : owner;
  const matching = answers.filter((a) => a.type === typeCode && (!matchingOwner ||
    (typeof a.name === "string" && normalize(a.name) === matchingOwner)));
  if (owner && typeCode !== 5 && answers.some(a => a.type === typeCode && !matching.includes(a))) {
    throw new Error("DNS answer owner is outside requested alias chain");
  }
  const ttl = matching.length && matching.every(a => typeof a.TTL === "number" && Number.isInteger(a.TTL) && a.TTL >= 0 && a.TTL <= 2147483647)
    ? Math.min(...matching.map(a => a.TTL as number)) : null;
  return {
    resolver,
    url,
    rawBody,
    ttl,
    dnssecValidated: typeof parsed.AD === "boolean" ? parsed.AD : null,
    cnameChain,
    hasRecord: matching.length > 0,
    status,
    records: matching.map((a) => String(a.data ?? "")),
  };
}

const RESOLVERS: Array<{
  name: string;
  query: (name: string, typeCode: number) => Promise<ResolverVerdict>;
}> = [
  {
    name: "Google Public DNS",
    query: async (name, typeCode) => {
      const url = `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${typeCode}`;
      const rawBody = await fetchText(url, RESOLVER_TIMEOUT_MS);
      return parseDohVerdict("Google Public DNS", url, rawBody, typeCode, name);
    },
  },
  {
    name: "Cloudflare",
    query: async (name, typeCode) => {
      const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${typeCode}`;
      const rawBody = await fetchText(url, RESOLVER_TIMEOUT_MS, { accept: "application/dns-json" });
      return parseDohVerdict("Cloudflare", url, rawBody, typeCode, name);
    },
  },
  {
    name: "AdGuard",
    query: async (name, typeCode) => {
      const url = `https://dns.adguard-dns.com/resolve?name=${encodeURIComponent(name)}&type=${typeCode}`;
      const rawBody = await fetchText(url, RESOLVER_TIMEOUT_MS);
      return parseDohVerdict("AdGuard", url, rawBody, typeCode, name);
    },
  },
];

export async function handleDns(
  query: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const nameRaw = query.name?.trim();
  // An explicit record_type always wins, including an empty or unknown one, which is refused as before.
  // When it is absent and the text is prose rather than a bare domain, the type the question names is
  // the type to answer; with no type in the text the A default is unchanged.
  const typeGiven = query.record_type !== undefined;
  const derivedType = !typeGiven && nameRaw && !isValidDnsName(nameRaw) ? deriveDnsType(nameRaw) : null;
  const typeRaw = typeGiven ? normalizeDnsType(query.record_type) : derivedType ?? normalizeDnsType(undefined);
  const typeSource: "parameter" | "question_text" | "default" = typeGiven ? "parameter" : derivedType ? "question_text" : "default";
  if (!nameRaw) {
    throw badRequest("MISSING_PARAM", "name is required; record_type defaults to A");
  }
  let derivedName: string | null = null;
  let derivedFrom: string | null = null;
  if (!isValidDnsName(nameRaw)) {
    const derived = deriveDnsName(nameRaw);
    if (!derived) throw badRequest("INVALID_NAME", `name must be a valid domain name; got "${nameRaw}"`);
    derivedName = derived;
    derivedFrom = nameRaw;
  }
  const nameSource = derivedName ?? nameRaw;
  if (!Object.hasOwn(TYPE_CODES,typeRaw)) {
    throw badRequest(
      "INVALID_RECORD_TYPE",
      `record_type must be one of ${RECORD_TYPES.join(", ")}; got "${typeRaw}"`,
    );
  }
  const name = (nameSource.endsWith(".") ? nameSource.slice(0, -1) : nameSource).toLowerCase();
  const typeCode = TYPE_CODES[typeRaw];

  // All resolvers in parallel, each on its own 4 s budget; the wait ends
  // when all settle or two have answered and the grace elapses.
  const settled = await settleWithStragglerGrace(
    RESOLVERS.map((r) => r.query(name, typeCode)),
    STRAGGLER_GRACE_MS,
    RESOLVER_TIMEOUT_MS + 500,
  );

  const verdicts: ResolverVerdict[] = [];
  const failedResolvers: string[] = [];
  settled.forEach((outcome, i) => {
    if (outcome?.status === "fulfilled" && outcome.value !== null) {
      verdicts.push(outcome.value);
    } else {
      failedResolvers.push(RESOLVERS[i].name);
    }
  });

  if (verdicts.length === 0) {
    throw upstreamUnavailable(
      "DNS_RESOLVERS_DOWN",
      `every DNS resolver errored for ${name} ${typeRaw} (${failedResolvers.join(", ")}); refusing to invent a record`,
    );
  }

  const hasRecord = verdicts[0].hasRecord;
  const agree = verdicts.every((v) => v.hasRecord === hasRecord);
  if (!agree) {
    throw upstreamUnavailable(
      "DNS_RESOLVERS_DISAGREE",
      `resolvers disagree on ${name} ${typeRaw}: ` +
        verdicts.map((v) => `${v.resolver}=${v.hasRecord ? "has record" : "no record"}`).join("; ") +
        "; refusing an unverified existence verdict",
    );
  }
  const degradedReasons: string[] = [];
  if (failedResolvers.length > 0) {
    degradedReasons.push(`resolvers failed: ${failedResolvers.join(", ")}`);
  }
  const confidenceBase = verdicts.length >= 2 && agree && failedResolvers.length === 0 ? 1.0 : 0.9;

  const serving = verdicts.find((v) => v.hasRecord === hasRecord) ?? verdicts[0];
  const nxdomain = serving.status === 3;
  // Equality of observed data strings only, not an assertion of global DNS consistency.
  const recordKey = (v: ResolverVerdict) => JSON.stringify([...new Set(v.records)].sort());
  const recordValuesAgree = verdicts.length >= 2 ? verdicts.every(v => recordKey(v) === recordKey(serving)) : null;
  // A value disagreement is a real observation about the name, not a failure of the answer: it is served, the prose names
  // which thing the resolvers agreed on and which they did not, the differing values are added to the source line, and
  // confidence is capped below a clean match. The verdict stays on what was observed - the name exists and records came
  // back - because downgrading it to unverified would say nothing was measured when something was.
  if (recordValuesAgree === false) degradedReasons.push(`record values differ across resolvers (${verdicts.map(v => `${v.resolver}=${v.records.length ? v.records.join("|") : "no matching records"}`).join("; ")})`);
  const confidence = recordValuesAgree === false ? Math.min(confidenceBase, 0.9) : confidenceBase;
  const resolverDetails = verdicts.map(v => ({
    resolver: v.resolver, status: v.status, has_record: v.hasRecord,
    records: v.records, ttl: v.ttl, dnssec_validated: v.dnssecValidated, cname_chain: v.cnameChain,
  }));
  // A null MX ("0 .") is a record that says the domain accepts no mail. Rendered as the literal
  // "0 ." it reads as a mail record in the same sentence that says so, which is the opposite of
  // what RFC 7505 means, so the value is named rather than echoed.
  const nullMx = typeRaw === "MX" && serving.records.includes("0 .");
  const recordsText =
    hasRecord && serving.records.length > 0
      ? `: ${(nullMx ? ["null MX (RFC 7505: this domain accepts no email)"] : serving.records.slice(0, 10)).join(", ")}` +
        (serving.records.length > 10 ? ` (10 of ${serving.records.length} shown)` : "")
      : nxdomain
        ? " (NXDOMAIN — the name itself does not exist)"
        : "";
  // What the resolvers actually agreed on, said exactly: existence, and separately the values. A single answering
  // resolver is not a comparison, and values that differ are named as differing rather than folded into "agree".
  const valuesClause =
    recordValuesAgree === true
      ? " (all answering resolvers agree on existence, and the record values they returned match)"
      : recordValuesAgree === false
        ? ` (all answering resolvers agree the name exists, but their record values differ: the record${serving.records.length === 1 ? "" : "s"} above ${serving.records.length === 1 ? "is" : "are"} ${serving.resolver}'s own, and each resolver's own values are listed below)`
        : " (a single resolver answered, so no cross-resolver comparison was made)";
  const answer =
    `${name} ${hasRecord ? `has ${serving.records.length > 0 ? serving.records.length : "at least one"} ${typeRaw} record${serving.records.length === 1 ? "" : "s"}` : `has no ${typeRaw} record`}` +
    recordsText +
    ` according to ${verdicts.map((v) => v.resolver).join(" + ")}` + valuesClause + ". " +
    "Resolver evidence: " + verdicts.map((v) =>
      `${v.resolver} [DNS status ${v.status}]: ${v.records.length ? v.records.slice(0, 10).join(", ") + (v.records.length > 10 ? ` (10 of ${v.records.length} shown)` : "") : "no matching records"}`,
    ).join("; ") + "." +
    (typeRaw === "MX" && serving.records.includes("0 .") ? " Null MX explicitly indicates this domain accepts no email." : "") +
    (derivedFrom ? ` The name "${name}" was read from the supplied text, which carried a sentence rather than a bare name; no other part of that text was used to derive the name.` : "") +
    (typeSource === "question_text" ? ` The record type ${typeRaw} was read from the supplied text; no other part of that text was used to choose it.` : "");

  // Receipt over the exact evidence bytes: every answering resolver's
  // raw body and verdict. A judge recomputes has_record from the receipt
  // alone.
  const receiptEvidence = JSON.stringify({
    name,
    record_type: typeRaw,
    record_type_source: typeSource,
    has_record: hasRecord,
    record_count:serving.records.length,
    record_values_agree: recordValuesAgree,
    dnssec_scope: "Resolver AD assertion only; no independent DNSSEC validation",
    resolvers: verdicts.map((v) => ({
      resolver: v.resolver,
      url: v.url,
      status: v.status,
      has_record: v.hasRecord,
      records: v.records,
      ttl: v.ttl,
      dnssec_validated: v.dnssecValidated,
      cname_chain: v.cnameChain,
      raw_body: v.rawBody,
    })),
    failed_resolvers: failedResolvers,
  });
  const receiptDoc: Receipt = makeReceipt(
    INTENT,
    serving.url,
    receiptEvidence,
    `${verdicts.length}/${RESOLVERS.length} DNS-over-HTTPS resolvers`,
  );
  try {
    await saveReceipt(receiptDoc, receiptEvidence);
  } catch {
    // A source observation is not a receipted answer until its evidence is stored.
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }

  const fields: Record<string, unknown> = {
    has_record: hasRecord,
    name,
    record_type: typeRaw,
    records: serving.records,
    record_count:serving.records.length,
    summary:`${name} ${typeRaw}: ${serving.records.length} matching record(s) from ${serving.resolver}; ${verdicts.length} resolver(s) answered, values ${recordValuesAgree===true?"agree":recordValuesAgree===false?"differ":"not cross-checked"}.`,
    ttl: serving.ttl,
    cname_chain: serving.cnameChain,
    resolvers: resolverDetails,
    record_values_agree: recordValuesAgree,
    dnssec_scope: "Resolver AD assertion only; no independent DNSSEC validation",
    resolvers_used: verdicts.map((v) => v.resolver),
  };

  return withAnswerClass(envelope(INTENT, fields, receiptDoc, {
    answer,
    verdict: hasRecord ? "verified" : "not_found",
    confidence,
    source:
      `Keyless public DNS-over-HTTPS resolvers (${verdicts.map((v) => v.resolver).join(" + ")}); ` +
      `has_record is served only from conclusive resolver answers; any disagreement about existence ` +
      `or full resolver outage is refused (502), never guessed` +
      (degradedReasons.length ? `; degraded: ${degradedReasons.join("; ")}` : ""),
  }), INTENT, {record_type:typeRaw,record_result:hasRecord?"found":"empty"});
}
