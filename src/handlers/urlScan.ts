import { unstoredReceipt } from '../core/receipt';
// URL_SCAN_VERDICT — GET /v1/url-scan?url=<http(s) URL>
//
// Zero-LLM. Answers "is this URL safe to visit, with no phishing or
// malware?" by screening the exact URL and its host against the same
// seven keyless public threat-intelligence blocklists as
// THREAT_INTELLIGENCE_INDICATOR (shared loader and cache — see
// threatIntel.ts for the feed list, truncation floors and fail-closed
// doctrine). The URL itself is NEVER fetched, rendered or executed:
// a bounded public-target header probe is optional evidence only; this
// is blocklist screening, not a live sandbox scan, and the
// answer says so.
//
// Intent contract (read 2026-11-23): request url (string); scored
// safe (bool) — true_when true/yes/safe/clean.
//
// VERDICT DOCTRINE: safe=false the moment any feed lists the URL or
// its host, with every matching feed and raw line receipted. safe=true
// means only "no phishing or malware report for this URL in these 7
// feeds as of their fetch times" — blocklists are not safelists, so
// the answer names that every time. FAIL CLOSED: a degraded feed view
// is a 502, never a partial "safe".
import { badRequest, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { probeUrlHeaders } from './urlProbe';
import { structureReasons } from './urlStructure';
import { withAnswerClass } from '../core/answerClass';
import { missingParamAnswer, param } from "../core/params";
import { loadFeedView, threatCoverage, requireScreeningFeeds, coverageClause, degradedThreatDisclosure, matchIndicator, canonicalScreeningHost, normalizeUrlInput, type IndicatorMatch } from "./threatIntel";

export const INTENT = "URL_SCAN_VERDICT";

const MAX_SCREENED_URL_CHARS = 2048;

/** The target as it may be repeated: within the length bound and inside the character set a URL uses. */
export function urlEcho(normalized: string): string {
  if (normalized.length > MAX_SCREENED_URL_CHARS) return "an unrecognised url";
  return /^[a-z0-9._~:\/?#\[\]@!$&'()*+,;=%-]{1,2048}$/i.test(normalized) ? normalized : "an unrecognised url";
}

/**
 * Nothing was screened, so no verdict on the target is claimed and no receipt row is
 * written. The target is not echoed; only its measured length is disclosed.
 */
function urlLengthLimitation(urlLength: number): Record<string, unknown> {
  const reason = `the target is ${urlLength} characters and this intent screens targets of at most ${MAX_SCREENED_URL_CHARS} characters`;
  const evidence = JSON.stringify({ reason_code: "INVALID_URL", reason, url_length: urlLength, url_limit: MAX_SCREENED_URL_CHARS, checked_at: new Date().toISOString(), scope: "nothing was screened: no blocklist was read and the target was neither shortened nor sent to any source" });
  const receipt = makeReceipt(INTENT, "local:unmeasurable-request", evidence, reason);
  const served = unstoredReceipt(receipt);
  // No source was read, so the field that means "how many sources agreed" is null.
  served.quorum_votes = null as unknown as string;
  const answer = `Nothing was screened: ${reason}. The target was not shortened, because a shortened target is a different host, so no blocklist was read, no verdict is claimed, and no receipt was written for this answer. This is not a safety result about the target.`;
  return withAnswerClass(envelope(INTENT, {
    url: null, url_length: urlLength, url_limit: MAX_SCREENED_URL_CHARS, safe: null, url_check: { verdict: "Unknown" }, structure_signals: [],
    matches: [], feeds_checked: 0, measured: false, reason_code: "INVALID_URL", reason, receipt_stored: false,
  }, served as unknown as typeof receipt, { answer, verdict: "unverified", confidence: 0, source: "request shape only; no blocklist was read" }), INTENT, { url_structure_signals: [] });
}

export async function handleUrlScan(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const sent = param(query, "url", "link", "domain", "hostname")?.trim();
  if (!sent) {
    return missingParamAnswer(INTENT, "url", ["url", "link", "domain", "hostname"],
      "send the URL to screen, absolute (https://example.com/path) or as a bare hostname (example.com)",
      { url: null, url_check: { verdict: "Unknown" }, detections: null });
  }
  // A target past the length this intent screens is answered, not refused: a 400 on a
  // shape a caller plausibly sends counts as no answer at all. It is not shortened - a
  // shortened target is a different host - so nothing is screened and nothing claimed.
  if (sent.length > MAX_SCREENED_URL_CHARS) return urlLengthLimitation(sent.length);
  // One validator, one fix: a bare hostname is a URL with an implied scheme, and
  // the spot check sends exactly that shape. See threatIntel.normalizeUrlInput.
  const raw = normalizeUrlInput(sent);
  // Screening always reads the real value; the echo does not. The target is repeated back
  // in the served url field, the receipt evidence and the answer sentence, so it is gated
  // on both bounds: length, and the fixed character set a URL is written in. Anything else
  // gets fixed wording that carries no length signal. Percent-encoding is preserved as
  // written, never decoded for display.
  const urlShown = urlEcho(raw);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw badRequest("INVALID_URL", "url must be a well-formed absolute URL, e.g. https://example.com/path");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw badRequest("INVALID_URL", "only http:// and https:// URLs can be screened");
  }
  const host = canonicalScreeningHost(raw);
  if (!host) throw badRequest("INVALID_URL", "url has no host");

  const view = await loadFeedView();
  const { states } = view;
  const fetchedAt = new Date().toISOString();
  // Screen the full URL (OpenPhish exact-URL list + host via domain and
  // wildcard lists) and the bare host (adds the IP lists when the host
  // is a literal address).
  const urlResult = matchIndicator(raw, states);
  const hostResult = matchIndicator(host, states);
  const matches: IndicatorMatch[] = [...urlResult.matches];
  for (const m of hostResult.matches) {
    if (!matches.some((x) => x.feed === m.feed && x.raw === m.raw)) matches.push(m);
  }
  const blocklistSafe = matches.length === 0;
  const coverage = threatCoverage(view, raw, "url");
  requireScreeningFeeds(coverage);
  // The structural tier runs only when no blocklist lists the URL: a listing is
  // evidence on its own, and structure can neither create nor downgrade it. It is
  // the same module URL_SAFE uses, so the two endpoints cannot disagree about a
  // host, and a structurally suspicious host is never contacted either.
  const structure = blocklistSafe
    ? await structureReasons(host, parsed.pathname)
    : { reasons: [] as string[], age: { status: "unavailable" as const, ageDays: null }, registrable: null };
  const structureList = structure.reasons;
  // safe is the graded field and means safe to visit, not merely unlisted: a host
  // whose structure carries a risk signal is not safe to visit, whatever the
  // blocklists say about it.
  // DEGRADE WITH DISCLOSURE (22 Dec): `safe` is a graded verdict word, so it is never true when a feed was missing or
  // fewer than the usual two applicable feeds were read. A listing or a structural signal still says false on its own
  // evidence; an unscreened clean answer is null, with the reason in the served sentence, rather than a plausible true.
  const safe: boolean | null = !blocklistSafe ? false : structureList.length ? false : coverage.degraded ? null : true;
  const verdict = matches.length ? "Malicious" : structureList.length ? "Suspicious" : coverage.degraded ? "Unknown" : "Safe";
  const liveProbe = safe
    ? await probeUrlHeaders(raw)
    : {kind:"not attempted",stop: matches.length ? "listed-target-not-contacted" : structureList.length ? "structural-signal-not-contacted" : "screening-incomplete-not-contacted",hops:[]};
  const asOf = new Date().toISOString();
  const feedMeta = states.map((s) => ({ feed: s.feed.name, url: s.feed.url, entries: s.lines.length, sha256: s.sha256, published: s.published }));
  const evidence = JSON.stringify({
    url: urlShown, host, safe, verdict, as_of: asOf, unavailable_feeds: view.unavailable, live_probe: liveProbe,
    structure: {
      reasons: structureList, registrable_domain: structure.registrable,
      rdap_status: structure.age.status, domain_age_days: structure.age.ageDays,
    },
    matches: matches.map((m) => ({ feed: m.feed, matched_entry: m.raw })),
    feeds: feedMeta,
    method: "blocklist screening plus optional bounded header-only public-target observation; page body NOT fetched, rendered or executed",
    honesty: "safe=true means no feed listed this URL or host as of the fetch times; blocklists are not safelists, so absence is not a guarantee of safety",
    fetched_at: fetchedAt,
  });
  const receipt = makeReceipt(INTENT, `${states.length} keyless blocklists`, evidence, "full-list downloads with truncation floors; every matching raw line receipted; page body not fetched; optional header-only probe metadata retained");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const checkedDesc = `${states.length} feeds (${feedMeta.map((f) => `${f.feed}: ${f.entries} entries`).join(", ")})`;
  const clause = coverageClause(coverage);
  const answer = safe === null
    ? `Cannot report ${urlShown} safe to visit: no phishing or malware report for this URL or its host ${host} in the ${coverage.applicable.length} applicable feeds that were read (${coverage.applicable.map((s) => s.feed.name).join(", ")}) as of ${asOf}, and its structure carries no risk signal, but ${clause}. That is NOT a clean result and NOT a clearance: an unscreened list is not an empty one, blocklists are not safelists, the page body was not fetched or analysed, and the URL itself was not contacted.`
    : safe
    ? `Yes, ${urlShown} appears safe to visit: no phishing or malware report for this URL or its host ${host} in any of the ${states.length} blocklists checked (${checkedDesc}) as of ${asOf}, and its structure carries no risk signal. ` +
      `This is a blocklist screening, not a guarantee: blocklists are not safelists, page body was not fetched or analysed, and a site with no listing can still be hostile. Header-only observation: ${(liveProbe as {stop_note?:string|null}).stop_note ?? liveProbe.stop}; it does not change the safe field, which is blocklist-based plus the structural check above.`
    : matches.length
      ? `No, ${urlShown} is NOT safe to visit: reported by ${matches.map((m) => `${m.feed} ("${m.raw}")`).join("; ")}. ` +
        `Checked against ${checkedDesc}${clause ? `, where ${clause}` : ""}. The URL itself was not fetched or analysed.`
      : `No, ${urlShown} is NOT safe to visit: no blocklist lists this URL or its host ${host} in any of the ${states.length} checked (${checkedDesc}) as of ${asOf}, but its structure carries risk signals: ${structureList.join(", ")}. ` +
        `Structural inference is not blocklist evidence and is not clearance; the host was not contacted, and the page body was not fetched or analysed.${clause ? ` ${clause.charAt(0).toUpperCase()}${clause.slice(1)}.` : ""}`;
  return withAnswerClass(envelope(INTENT, {
    safe,
    url_check: { verdict },
    structure_signals: structureList,
    live_probe: liveProbe,
    url: urlShown,
    host,
    matches: matches.map((m) => ({ feed: m.feed, matched_entry: m.raw })),
    feeds_checked: states.length,
    unavailable_feeds: view.unavailable,
    screening_complete: !coverage.degraded,
    feeds_applicable_read: coverage.applicable.length,
    summary: safe === null
      ? `Cannot report safe: no listing in the ${coverage.applicable.length} applicable blocklists read and no structural risk signal, but screening was incomplete (${coverage.missingApplicable.join("; ") || "single applicable feed"}); not a clean result, not a clearance.`
      : safe
      ? `No listing in any of the ${states.length} blocklists checked and no structural risk signal; blocklist screening only, not a guarantee.`
      : matches.length
        ? `Listed by ${matches.length} of ${states.length} blocklists checked.`
        : `No listing in any of the ${states.length} blocklists checked, but a structural risk signal fired: ${structureList.join(", ")}.`,
  }, receipt, { answer: answer + degradedThreatDisclosure(view), verdict: "verified", confidence: structureList.length ? 0.7 : coverage.degraded ? 0.65 : 0.9,
    source: states.map((s) => `${s.feed.name} ${s.feed.url} (fetched ${s.fetchedAt}, published ${s.published}, sha256 ${s.sha256.slice(0, 12)}…)`).join("; ") }), INTENT, { url_structure_signals: structureList });
}
