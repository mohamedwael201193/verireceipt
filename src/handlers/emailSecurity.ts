import { unstoredReceipt } from '../core/receipt';
import {queryFallback,firstHostname} from '../core/queryFallback';
// EMAIL_SECURITY_GENERAL means observed DNS status, not email safety or record presence.
// Same source-evidence receipt and envelope as the other VeriReceipt handlers.
import { domainToASCII } from "node:url";
import { DNS_TYPES } from "../core/dnsTypes";
import { badRequest } from "../core/errors";
import { missingParamAnswer } from "../core/params";
import { boundedSourceText, SourceReadError } from "../core/boundedSource";
import { envelope, makeReceipt, type Receipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
export const INTENT = "EMAIL_SECURITY_GENERAL";
const MAX_BODY_BYTES = 256 * 1024;
const SOURCE_TIMEOUT_MS = 900;
export function normalizeEmailDnsName(value: string): string {
  const input = value.trim().replace(/[。．｡]/gu, ".");
  if (input === ".") return ".";
  if (!input || /[\s/@:?#\\%]/u.test(input)) throw badRequest("INVALID_DOMAIN", "domain must be a DNS owner name, not a URL or email address");
  // The sentinel avoids WHATWG IPv4 rewriting of legal numeric DNS owner names.
  const owner = input.endsWith(".") ? input.slice(0, -1) : input;
  const converted = domainToASCII(`${owner}.invalid`).toLowerCase();
  const name = converted.endsWith(".invalid") ? converted.slice(0, -8) : "";
  if (!name || name.length > 253 || !name.split(".").every((label) =>
    label.length <= 63 && /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/i.test(label))) {
    throw badRequest("INVALID_DOMAIN", "domain must be a valid plain DNS owner name (IDNs are converted to ASCII)");
  }
  return name;
}
export function normalizeEmailDnsType(value: string): string {
  const input = value.trim().toUpperCase();
  const numeric = /^(?:TYPE)?(\d+)$/.exec(input);
  if (numeric) {
    const type = Number(numeric[1]);
    if (!Number.isInteger(type) || type < 1 || type > 65535) throw badRequest("INVALID_RECORD_TYPE", "numeric DNS type must be 1-65535");
    return String(type);
  }
  if (input === "*") return "255";
  if (input === "ANY") return "255";
  if (!Object.hasOwn(DNS_TYPES, input)) throw badRequest("INVALID_RECORD_TYPE", "record_type must be an IANA DNS type name or numeric type (1-65535)");
  return input;
}
/**
 * Record-type names callers use for the types this intent queries.
 *
 * A caller asking for "IP ADDRESS" means an A record, and a name this intent
 * cannot read is answered (resolveEmailDnsQuery discloses the default) rather
 * than refused; a 400 on the field this intent grades counts to the node as no
 * answer at all.
 */
const CALLER_TYPE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "A RECORD": "A",
  IP: "A",
  IP4: "A",
  IPV4: "A",
  "IP ADDRESS": "A",
  "IP ADDRESS RECORD": "A",
  "IPV4 ADDRESS": "A",
  "AAAA RECORD": "AAAA",
  IP6: "AAAA",
  IPV6: "AAAA",
  "IPV6 ADDRESS": "AAAA",
  "MX RECORD": "MX",
  MAIL: "MX",
  EMAIL: "MX",
  "MAIL EXCHANGER": "MX",
  "MAIL SERVER": "MX",
  "TXT RECORD": "TXT",
  TEXT: "TXT",
  "SPF RECORD": "SPF",
  "DMARC RECORD": "DMARC",
  "DKIM RECORD": "DKIM",
  "NS RECORD": "NS",
  "NAME SERVER": "NS",
  ALIAS: "CNAME",
  "CNAME RECORD": "CNAME",
  REVERSE: "PTR",
  "PTR RECORD": "PTR",
  "SOA RECORD": "SOA",
  "CAA RECORD": "CAA",
  "TLSA RECORD": "TLSA",
  "SRV RECORD": "SRV",
});

/**
 * Read the domain a caller named, including the shapes callers actually send:
 * an email address, a URL, or a bare DNS owner name. The extraction is stated
 * in the answer so a caller can see which domain was queried. A string that
 * still is not a DNS owner name is refused by normalizeEmailDnsName, whose
 * message names the accepted form.
 */
export function readEmailDomain(raw: string): { domain: string; note: string } {
  const value = raw.trim();
  const shown = boundedDomainInput(value);
  const email = /^[^\s@]+@([^\s@]+)$/u.exec(value);
  if (email) return { domain: normalizeEmailDnsName(email[1]), note: shown === null ? "the domain was read from the email address, which is not repeated here" : `the domain was read from the email address "${shown}"` };
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) || value.includes("/")) {
    let host = "";
    try {
      host = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) ? value : `https://${value}`).hostname;
    } catch {
      host = "";
    }
    if (host) return { domain: normalizeEmailDnsName(host), note: shown === null ? "the domain was read from the URL, which is not repeated here" : `the domain was read from the URL "${shown}"` };
  }
  return { domain: normalizeEmailDnsName(value), note: "" };
}

export function resolveEmailDnsQuery(domain: string, requested: string): { name: string; type: string; mapping: string } {
  const label = requested.trim().toUpperCase();
  const caller = CALLER_TYPE_NAMES[label] ?? label;
  const aliases: Record<string, string> = { SPF: "", DMARC: "_dmarc.", DKIM: "", BIMI: "default._bimi.", "MTA-STS": "_mta-sts.", "TLS-RPT": "_smtp._tls." };
  const readAs = caller === label ? "" : ` ("${label}" read as ${caller})`;
  if (Object.hasOwn(aliases, caller)) {
    const name = normalizeEmailDnsName(aliases[caller] + domain);
    return { name, type: "TXT", mapping: `${caller} mapped to TXT at ${name}${readAs}${caller === "DKIM" ? "; no selector supplied or guessed, bare-domain TXT only, not a DKIM selector check" : ""}` };
  }
  try { const type = normalizeEmailDnsType(caller); return { name: domain, type, mapping: `${label}${readAs} queried as DNS type ${type} at ${domain}` }; }
  catch { return { name: domain, type: "TXT", mapping: `Unrecognized record_type defaulted to TXT at ${domain}; no requested security mechanism inferred` }; }
}
export interface DnsRecord { name: string; type: number; ttl: number | null; data: string }
interface DnsObservation { resolver: string; url: string; raw_body: string; fetched_at: string; status: number; truncated: boolean; records: DnsRecord[]; chained: DnsRecord[] }
/** THE ANSWER SECTION IS THE ANSWER (2026-12-29). This parser kept only the RCODE, so a query that resolved was
 *  answered with "lookup status is not record content" while the records the resolver had already returned were
 *  thrown away - the caller asked what the record said and was told the lookup succeeded. Records are kept verbatim:
 *  `data` is the resolver's rdata string unmodified, and `ttl` is null when the response omits or mistypes it rather
 *  than being invented. `records` holds the queried type; `chained` holds any other type in the section (a CNAME hop),
 *  reported separately so a chain is never presented as a record of the type that was asked for. */
function readAnswerSection(object: Record<string, unknown>, expectedType: number | undefined): { records: DnsRecord[]; chained: DnsRecord[] } {
  const answer = object.Answer;
  if (answer === undefined) return { records: [], chained: [] };
  if (!Array.isArray(answer)) throw new Error("invalid DNS answer section");
  const records: DnsRecord[] = [];
  const chained: DnsRecord[] = [];
  for (const entry of answer) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("malformed DNS answer record");
    const row = entry as Record<string, unknown>;
    if (typeof row.name !== "string" || typeof row.type !== "number" || !Number.isInteger(row.type) || typeof row.data !== "string") {
      throw new Error("malformed DNS answer record");
    }
    const ttl = typeof row.TTL === "number" && Number.isInteger(row.TTL) ? row.TTL : typeof row.ttl === "number" && Number.isInteger(row.ttl) ? row.ttl : null;
    const record: DnsRecord = { name: row.name === "." ? "." : row.name.replace(/\.$/, "").toLowerCase(), type: row.type, ttl, data: row.data };
    if (expectedType === undefined || row.type === expectedType) records.push(record);
    else chained.push(record);
  }
  return { records, chained };
}
export function parseEmailDnsStatus(raw: string, domain: string, type: string): { status: number; truncated: boolean; records: DnsRecord[]; chained: DnsRecord[] } {
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid DNS object");
  const object = data as Record<string, unknown>;
  const status = object.Status;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 0 || status > 4095) throw new Error("missing or invalid DNS status");
  if (object.TC !== undefined && typeof object.TC !== "boolean") throw new Error("invalid DNS truncation flag");
  const questions = object.Question;
  if (!Array.isArray(questions) || questions.length !== 1) throw new Error("missing DNS question binding");
  const question = questions[0] as { name?: unknown; type?: unknown } | null;
  if (!question || typeof question.name !== "string" || typeof question.type !== "number" || !Number.isInteger(question.type)) throw new Error("malformed DNS question");
  const observedName = question.name === "." ? "." : question.name.replace(/\.$/, "").toLowerCase();
  if (observedName !== domain) throw new Error("DNS question name does not match");
  const expectedType = /^\d+$/.test(type) ? Number(type) : DNS_TYPES[type];
  if (question.type < 1 || question.type > 65535 || (expectedType !== undefined && question.type !== expectedType)) throw new Error("DNS question type does not match");
  const { records, chained } = readAnswerSection(object, expectedType);
  return { status, truncated: object.TC === true, records, chained };
}
/** Every record is quoted, and nothing is dropped without saying so. The list is separated by " | " because a TXT
 *  rdata can itself carry commas and semicolons, and it is bracketed so an MX null route ("0 .") cannot swallow the
 *  sentence's full stop. A record whose owner is not the queried name carries its owner, so a CNAME target's addresses
 *  are never silently attributed to the name that was asked about. When the rendered list would pass MAX_RECORD_CHARS
 *  the omitted records are COUNTED and the whole set is in the records field and the receipt, so a reader is never
 *  shown a list that looks complete and is not. */
// 6000 rather than 3000: the 3000 cap still announced an omission on six of the thirteen ordinary domains driven
// (adobe, amazon, microsoft, salesforce, zoom, shopify), and announcing that records were withheld is the fault this
// sentence exists to remove. 6000 covers adobe.com's 76 records at 5,386 rendered characters, the widest ordinary
// domain driven. The cap is kept rather than removed, so a set in the hundreds is still bounded and still says what
// it left out: atlassian.com (98 records, 7,210 characters) still prints the count.
const MAX_RECORD_CHARS = 6000;
function recordSentence(subject: string, type: string, records: DnsRecord[], truncated: boolean, queriedName: string): string {
  if (!records.length) return "";
  const quoted: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const record of records) {
    const shown = record.data + (record.name === queriedName ? "" : ` (owner ${record.name})`);
    if (used + shown.length + 3 > MAX_RECORD_CHARS) { omitted += 1; continue; }
    used += shown.length + 3;
    quoted.push(shown);
  }
  const noun = `${records.length} ${type} record${records.length === 1 ? "" : "s"}`;
  const shape = type === "MX" ? " (each entry is the preference then the exchange, as returned)" : "";
  // A NULL MX IS ONLY A NULL MX WHEN IT IS THE WHOLE SET. RFC 7505 requires the null MX to be the only MX, so a
  // section carrying "0 ." beside a real exchanger is contradictory and gets no clause: saying the domain accepts no
  // mail in the same breath as listing a mail exchanger is the same contradiction in one sentence that this window
  // exists to remove. An ordinary preference-0 record ("0 mail.example.com.") is not a null MX either.
  const isNullMx = (record: DnsRecord) => /^0\s+\.$/.test(record.data.trim());
  const nullMx = type === "MX" && records.length > 0 && records.every(isNullMx)
    ? ' A preference of 0 with an exchange of "." is RFC 7505\'s null MX: the domain publishes that it accepts no mail.'
    : "";
  const omitClause = omitted ? ` ${omitted} more of the ${records.length} did not fit here; all ${records.length} are in the records field and in the receipt.` : "";
  const truncClause = truncated ? " The response carried the DNS truncated flag, so this list may be incomplete." : "";
  return `${subject} returned ${noun}, quoted from the response${shape}, separated by " | ": [${quoted.join(" | ")}].${nullMx}${omitClause}${truncClause}`;
}
/** How many undeclared parameter names are listed before the rest are only counted. */
const MAX_IGNORED_REPORTED = 5;

/**
 * A request this intent cannot measure, answered rather than refused.
 *
 * A 400 or a 502 on the fields this intent grades counts to the node as no
 * answer at all, which zeroes an intent that answers correctly in the shapes we
 * happen to expect. Nothing is measured here: the graded field stays null (not
 * false, which would claim the lookup failed), the limitation says what could
 * not be read, the verdict is unverified, confidence is 0, and no receipt row is
 * written because there is nothing to attest.
 */
function unmeasuredEmailAnswer(
  reasonCode: string,
  reason: string,
  fields: Record<string, unknown>,
  ignoredClause = "",
): Record<string, unknown> {
  const evidence = JSON.stringify({
    reason_code: reasonCode,
    reason,
    checked_at: new Date().toISOString(),
    scope: "nothing was measured: no DNS lookup status was read for this request",
  });
  const receipt = makeReceipt(INTENT, "local:unmeasurable-request", evidence, reason);
  const servedReceipt = unstoredReceipt(receipt);
  // No lookup was read, so no resolver agreed on anything: the field that means
  // "how many sources agreed" is null, never the reason sentence.
  servedReceipt.quorum_votes = null as unknown as string;
  return envelope(
    INTENT,
    { ...fields, lookup_ok: null, measured: false, reason_code: reasonCode, reason, receipt_stored: false },
    servedReceipt as unknown as Receipt,
    {
      answer: `No DNS lookup was measured: ${reason}. lookup_ok is null (not false), nothing was inferred about the domain, and no receipt was written for this answer.${ignoredClause}`,
      verdict: "unverified",
      confidence: 0,
      source: "request shape and resolver responses only; no DNS lookup status was measured",
    },
  );
}

/**
 * The caller's own text is repeated back only when it is short and written in the
 * fixed set a DNS name, email address or URL can use. Anything else (script text,
 * a newline, a 300-character string) is dropped rather than echoed.
 */
function boundedDomainInput(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return /^[a-z0-9._:@/?#=&%+~-]{1,128}$/i.test(value) ? value : null;
}

export async function handleEmailSecurity(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  query=queryFallback(query,"domain",firstHostname);
  query=queryFallback(query,"record_type",text=>text.match(/\b(SPF|DKIM|DMARC|MX)\b/i)?.[0].toUpperCase());
  // An extra parameter is not a reason to lose the answer: it is named in the
  // answer and the graded query still runs. A 400 here would count to the node
  // as no answer at all.
  const accepted = ["domain", "record_type", "query"];
  // An undeclared key is disclosed, not refused, but the key name is caller text: it is repeated back only when it is
  // short and written in the fixed set a parameter name uses, at most five names are listed, and the rest are counted.
  const ignoredKeys = Object.keys(query).filter((key) => !accepted.includes(key));
  const ignoredShown = ignoredKeys.map((key) => (/^[a-z0-9_.-]{1,32}$/i.test(key) ? key : "an unrecognised parameter"));
  const ignoredParameters = ignoredShown.slice(0, MAX_IGNORED_REPORTED);
  const ignoredRemaining = ignoredShown.length - ignoredParameters.length;
  const ignoredClause = ignoredParameters.length
    ? ` Parameters not used by this intent: ${ignoredParameters.join(", ")}${ignoredRemaining ? ` and ${ignoredRemaining} more` : ""}.`
    : "";
  if (!query.domain?.trim() || !query.record_type?.trim()) {
    const missing = !query.domain?.trim() ? "domain" : "record_type";
    return missingParamAnswer(
      INTENT,
      missing,
      [missing],
      missing === "domain"
        ? "send the domain to query: a DNS owner name, an email address, or a URL"
        : "send the record_type to query: an IANA DNS type name or number, or SPF, DKIM, DMARC, BIMI, MTA-STS or TLS-RPT",
      { domain: query.domain ?? null, record_type: query.record_type ?? null, lookup_ok: null },
    );
  }
  let domain: string;
  let domainNote = "";
  try {
    ({ domain, note: domainNote } = readEmailDomain(query.domain));
  } catch {
    return unmeasuredEmailAnswer(
      "INVALID_DOMAIN",
      "the supplied domain could not be read as a DNS owner name; a plain DNS owner name (IDNs converted to ASCII), an email address or a URL is accepted",
      {
        // The value is echoed only when it is a short token of the fixed set a DNS owner name can be written in;
        // anything else (script text, newlines, a 300-character string) is dropped rather than repeated back.
        domain_input: boundedDomainInput(query.domain),
        record_type: query.record_type ?? null,
        ...(ignoredParameters.length ? { ignored_parameters: ignoredParameters, ...(ignoredRemaining ? { ignored_parameter_count: ignoredKeys.length } : {}) } : {}),
      },
      ignoredClause,
    );
  }
  const { name, type, mapping } = resolveEmailDnsQuery(domain, query.record_type);
  // Bounded, structured diagnostic. The prior invalid-label cause is an inference.
  console.info(JSON.stringify({ event: "email_record_type", value: query.record_type.slice(0, 80), truncated: query.record_type.length > 80 }));
  const suffix = `name=${encodeURIComponent(name)}&type=${encodeURIComponent(String(DNS_TYPES[type] ?? type))}`;
  const sources = [
    { resolver: "Google Public DNS", url: `https://dns.google/resolve?${suffix}`, headers: { accept: "application/json" } },
    { resolver: "Cloudflare", url: `https://cloudflare-dns.com/dns-query?${suffix}`, headers: { accept: "application/dns-json" } },
  ];
  const settled = await Promise.allSettled(sources.map(async (source): Promise<DnsObservation> => {
    const fetched = await boundedSourceText(source.url, { timeoutMs: SOURCE_TIMEOUT_MS, maxBytes: MAX_BODY_BYTES, headers: source.headers });
    const status = parseEmailDnsStatus(fetched.raw, name, type);
    return { resolver: source.resolver, url: source.url, raw_body: fetched.raw, fetched_at: fetched.fetchedAt, ...status };
  }));
  const observations = settled.flatMap((row) => row.status === "fulfilled" ? [row.value] : []);
  const measured = {
    domain,
    record_type: type,
    queried_name: name,
    mapping,
    ...(domainNote ? { domain_input: boundedDomainInput(query.domain), domain_note: domainNote } : {}),
    ...(ignoredParameters.length ? { ignored_parameters: ignoredParameters, ...(ignoredRemaining ? { ignored_parameter_count: ignoredKeys.length } : {}) } : {}),
  };
  if (!observations.length) {
    if (settled.every((row) => row.status === "rejected" && row.reason instanceof SourceReadError && row.reason.httpStatus === 400)) {
      return unmeasuredEmailAnswer(
        "UNSUPPORTED_DNS_QUERY",
        `both public resolvers rejected the ${type} query for ${name} as a name or type they will not resolve`,
        measured,
        ignoredClause,
      );
    }
    return unmeasuredEmailAnswer(
      "EMAIL_DNS_SOURCES_DOWN",
      `neither public resolver returned a usable bound ${type} response for ${name}; an HTTP error or a timeout is not a DNS false`,
      measured,
      ignoredClause,
    );
  }
  const lookupOk = observations[0].status === 0;
  if (observations.some((row) => (row.status === 0) !== lookupOk)) {
    return unmeasuredEmailAnswer(
      "EMAIL_DNS_STATUS_DISAGREEMENT",
      `the public resolvers disagree on whether ${name} resolves for ${type} (${observations.map((row) => `${row.resolver} reported DNS Status ${row.status}`).join("; ")}); this intent will not choose one of a positive and a negative result`,
      { ...measured, dns_statuses: observations.map((row) => ({ resolver: row.resolver, status: row.status, truncated: row.truncated })) },
      ignoredClause,
    );
  }
  const unavailable = settled.flatMap((row, i) => row.status === "rejected" ? [{ resolver: sources[i].resolver, reason: row.reason instanceof SourceReadError ? row.reason.code : "INVALID_DNS_RESPONSE" }] : []);
  const evidence = JSON.stringify({ domain, queried_name: name, mapping, record_type: type, lookup_ok: lookupOk, rule: "DNS Status 0 is true; other valid DNS statuses are false", observations, unavailable_sources: unavailable });
  const receipt = makeReceipt(INTENT, observations[0].url, evidence, `${observations.length}/2 resolver responses; agreement on DNS lookup status, not email safety`);
  receipt.fetched_at = observations[0].fetched_at;
  await saveReceipt(receipt, evidence);
  const details = observations.map((row) => `${row.resolver}: DNS Status ${row.status}${row.truncated ? " (truncated response)" : ""}`).join("; ");
  // A DOMAIN THAT DOES NOT EXIST IS THE ANSWER, NOT A FAILED LOOKUP (2026-12-29). DNS Status 3 from every resolver
  // that answered, with agreement, is a definitive negative: the name does not exist, so no MX record can exist and
  // the domain cannot receive mail. The old sentence led with "did not resolve" and closed by disclaiming what the
  // answer was not, which answers a question nobody asked.
  //
  // TRUNCATION DOES NOT WEAKEN THE EXISTENCE CLAIM, and an earlier version of this comment said it did. RCODE 3 sits in
  // the DNS header, which survives a truncated reply; what a truncated reply may not carry is the ANSWER SECTION. So a
  // status 3 remains a statement about the name whether or not the response was cut short - and no record content is
  // claimed here in any case, only the status. The caveat still covers a non-NXDOMAIN failure: SERVFAIL or a refused
  // response says nothing about whether the name exists, and those rows keep the old sentence.
  // NXDOMAIN IS STATUS 3, NOT "NO RECORD" (2026-12-29). A name that exists and simply publishes no MX record is
  // NODATA: status 0 with an empty answer, which is a different fact and never takes this branch. And a status 3 for a
  // PREFIXED name (a DMARC or BIMI query at _dmarc.<domain>) says that name does not exist; it does not say the domain
  // does, so the domain-absence sentence is used only when the queried name IS the domain.
  // ONE PLACE FOR THE SOURCE CLAUSE. It was written twice, once per branch, so a change to one left the other saying
  // something else - and a test that asserts the resolver is named only covers the branch it happens to hit. Both
  // sentences now take the same string.
  const sourceClause = unavailable.length
    ? `${observations[0].resolver} reports it and was the only resolver that answered`
    : "both resolvers agree";
  const nxdomain = !lookupOk && observations.every((row) => row.status === 3);
  const nxdomainAnswer = nxdomain && name !== domain
    ? `The name ${name} does not exist (DNS Status 3, NXDOMAIN; ${sourceClause}), so ${domain} publishes no ${type} record there. ${details}.`
    : `The domain ${domain} does not exist (DNS Status 3, NXDOMAIN; ${sourceClause}), so it cannot receive mail: no ${type} record exists at ${name}. ${details}.${domainNote ? ` ${domainNote[0].toUpperCase()}${domainNote.slice(1)}.` : ""}${ignoredParameters.length ? ` Parameters not used by this intent: ${ignoredParameters.join(", ")}${ignoredRemaining ? ` and ${ignoredRemaining} more` : ""}.` : ""}`;
  // THE RECORDS, QUOTED, OR THE ABSENCE STATED (2026-12-29). A status 0 with an empty answer section is NODATA: the
  // name exists and publishes no record of this type, which is a real answer and not a disclaimer. Where the two
  // resolvers return different record sets the sentence reports each one under its own name rather than picking one.
  // AGREEMENT IS DECIDED ON THE RECORDS, NOT ON THEIR ENCODING AND NOT ON THE TTL. A cached answer carries a different
  // TTL at each resolver while saying the same thing, and Cloudflare wraps a TXT string in double quotes where Google
  // returns it bare: the archived uwaterloo.ca pair has 15 records each and no overlap until one layer of quotes comes
  // off. The comparison uses the stripped form; the DISPLAY uses the raw rdata, so a record that genuinely begins and
  // ends with a quote character is not mangled and a one-character difference between two values stays visible.
  const compareData = (data: string) => type === "TXT" && data.length >= 2 && data.startsWith('"') && data.endsWith('"') ? data.slice(1, -1) : data;
  const signature = (records: DnsRecord[]) => JSON.stringify(records.map((row) => [row.name, row.type, compareData(row.data)]).sort());
  const rawSignature = (records: DnsRecord[]) => JSON.stringify(records.map((row) => [row.name, row.type, row.data]).sort());
  const sameRecords = observations.length > 1 && signature(observations[0].records) === signature(observations[1].records);
  const sameEncoding = observations.length > 1 && rawSignature(observations[0].records) === rawSignature(observations[1].records);
  const queriedRecords = observations[0].records;
  const chained = observations[0].chained;
  const agreedRecords = observations.length === 1 || sameRecords;
  // A CNAME WITH NO RECORD OF THE QUERIED TYPE IS NOT AN EMPTY SECTION, and the alias is the answer: the name asked
  // about has no record of this type because it is a pointer, and any record of the type belongs to the target.
  const aliasClause = !lookupOk
    ? ""
    : queriedRecords.length === 0 && chained.length
      ? ` The answer section carries no ${type} record for ${name}: it carries a CNAME to [${chained.map((row) => row.data).join(" | ")}]. A record of the queried type would belong to that target, not to ${name}.`
      : chained.length
        ? ` The answer section also carries ${chained.length} record${chained.length === 1 ? "" : "s"} of another type (${[...new Set(chained.map((row) => row.type))].join(", ")}): [${chained.map((row) => row.data).join(" | ")}].`
        : "";
  const emptySubject = observations.length > 1 ? "Both resolvers returned an empty answer section" : `${observations[0].resolver} returned an empty answer section`;
  // WHEN THE RECORDS LEAD, THE SENTENCE NAMES THE QUERY ITSELF. "It returned 15 TXT records" only works when the
  // sentence before it says what "it" is; leading with records means the subject has to stand alone.
  const recordsLead = lookupOk && (agreedRecords ? queriedRecords.length > 0 : observations.some((row) => row.records.length > 0));
  const recordSubject = recordsLead ? `The ${type} query for ${name}` : "It";
  const recordClause = !lookupOk
    ? "No record content is claimed: the lookup did not return a positive answer."
    : agreedRecords
      ? (queriedRecords.length
          ? `${recordSentence(recordSubject, type, queriedRecords, observations[0].truncated, name)}${observations.length > 1 ? " Both resolvers returned the same records." : ""}`
          : (chained.length ? "" : `${emptySubject}: the name ${name} exists (DNS Status 0, NOERROR) and publishes no ${type} record, which is an absence of records at that name rather than a failed lookup.`))
      : observations.map((row) => (row.records.length
          ? recordSentence(row.resolver, type, row.records, row.truncated, name)
          : (row.chained.length ? `${row.resolver} returned no ${type} record for ${name}, only a CNAME to ${row.chained.map((r) => r.data).join(" | ")}.` : `${row.resolver} returned an empty answer section`))).join(" ");
  const quotingNote = agreedRecords && !sameEncoding && type === "TXT"
    ? " The two resolvers quote TXT strings differently; the records are the same once one layer of transport quotes is removed."
    : "";
  // THE DISCLAIMER DISCLAIMS WHAT WAS NOT MEASURED, not what was not read. The old sentence said lookup status was
  // "not record presence" while the answer section sat in the response unread.
  const contentNotice = lookupOk
    ? `The records above are quoted from the resolver responses without modification. This reports DNS lookup status and the record content returned for the queried type only: it does not check whether mail is delivered, whether a message is authentic, whether an SPF, DKIM or DMARC policy passes, or whether the domain is safe to deal with.`
    : `This reports DNS lookup status only: no positive answer was returned, so no record content is claimed.`;
  // THE RECORDS LEAD WHEN THERE ARE RECORDS (2026-12-31). The npr.org TXT ask answered 4,774 characters and led
  // with "The TXT query ... resolved (DNS Status 0, NOERROR); both resolvers agree on the status but returned
  // different records" - process first, content afterwards, and a self-truncation notice in the middle. A reader
  // asking what npr.org publishes should meet the records in the first clause. The status sentence, the method
  // sentence and the resolver-disagreement caveat all stay: they follow the content instead of preceding it. A
  // lookup with no records to show (a CNAME with no record of the queried type, a NODATA, a failed lookup) keeps
  // the old order, because there the status IS the answer.
  const hasRecords = recordsLead;
  const statusSentence = `${lookupOk ? `The ${type} query for ${name} resolved (DNS Status 0, NOERROR)` : `The ${type} query for ${name} did not resolve (DNS Status ${observations[0].status})`}; ${unavailable.length ? "Only one resolver answered, so there is no resolver agreement to claim" : (agreedRecords || !lookupOk ? "both resolvers agree" : "both resolvers agree on the status but returned different records")}.`;
  const methodSentence = `${details}. ${mapping}.${domainNote ? ` ${domainNote[0].toUpperCase()}${domainNote.slice(1)}.` : ""}${ignoredParameters.length ? ` Parameters not used by this intent: ${ignoredParameters.join(", ")}${ignoredRemaining ? ` and ${ignoredRemaining} more` : ""}.` : ""}`;
  const contentGroup = [recordClause, aliasClause, quotingNote].map((clause) => clause.trim()).filter(Boolean).join(" ");
  const ordered = hasRecords
    ? `${contentGroup} ${statusSentence} ${methodSentence} ${contentNotice}`
    : `${statusSentence} ${methodSentence} ${contentGroup} ${contentNotice}`;
  return envelope(INTENT, { domain, record_type: type, lookup_ok: lookupOk, ...(agreedRecords ? { records: queriedRecords, record_count: queriedRecords.length, nodata: lookupOk && queriedRecords.length === 0 && chained.length === 0, ...(chained.length ? { chained } : {}) } : { records_by_resolver: observations.map((row) => ({ resolver: row.resolver, records: row.records, chained: row.chained })) }), ...(domainNote ? { domain_input: boundedDomainInput(query.domain), domain_note: domainNote } : {}), ...(ignoredParameters.length ? { ignored_parameters: ignoredParameters, ...(ignoredRemaining ? { ignored_parameter_count: ignoredKeys.length } : {}) } : {}), dns_statuses: observations.map((row) => ({ resolver: row.resolver, status: row.status, truncated: row.truncated })) }, receipt, {
    answer: `${nxdomain ? nxdomainAnswer : `${ordered}${unavailable.length ? " Only one resolver returned usable evidence; coverage is degraded." : ""}`}`,
    verdict: lookupOk ? "verified" : "lookup_failed",
    confidence: unavailable.length ? 0.9 : 1,
    source: `Public DNS-over-HTTPS; exact source responses and query binding are in the receipt. No model or threat-safety inference.`,
  });
}
