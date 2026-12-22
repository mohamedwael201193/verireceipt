// URL_SAFE_GENERAL — GET /v1/url-safe?url=<http(s) URL>
//
// Zero-LLM. Safety verdict for a URL from the same seven keyless public
// threat-intelligence blocklists as THREAT_INTELLIGENCE_INDICATOR and
// URL_SCAN_VERDICT (shared loader and cache — see threatIntel.ts for
// the feed list, truncation floors and fail-closed doctrine). The URL
// itself is NEVER fetched, rendered or executed.
//
// Intent contract (read 2026-11-23): request url (string); verdict
// enum Safe|Suspicious|Malicious|Unknown; scored detections (number of
// engines or databases flagging the URL); judgment class.
//
// VERDICT MAPPING (doctrine): detections = the number of distinct
// blocklist feeds listing the exact URL or its host. detections > 0 ->
// Malicious (these feeds list phishing/malware/C2, so any listing is a
// malicious-class signal; "Suspicious" is reserved for weaker signal
// types these feeds do not carry). detections = 0 -> "Safe" ONLY in
// the contract's enum sense, with the summary naming that blocklist
// absence is not clearance. FAIL CLOSED: a degraded feed view is a
// refusal unless bounded partial evidence supports Malicious or Unknown.
import { ApiError, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { loadFeedView, threatCoverage, requireScreeningFeeds, coverageClause, degradedThreatDisclosure, matchIndicator, canonicalScreeningHost, normalizeUrlInput, type IndicatorMatch } from "./threatIntel";
import { structureReasons } from "./urlStructure";
import { withAnswerClass } from "../core/answerClass";
import { missingParamAnswer, param, unmeasuredAnswer } from "../core/params";

export const INTENT = "URL_SAFE_GENERAL";

const MAX_SCREENED_URL_CHARS = 2048;

/**
 * Nothing was measured: the request named no target this intent can screen. The declared verdict is Unknown, the
 * graded detection count is null, no result is claimed and no receipt row is written. The caller's string is never
 * echoed, so a refusal sentence cannot carry an attacker's text back out.
 */
function unscreenableUrl(reasonCode: string, reason: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return unmeasuredAnswer(INTENT, reasonCode, reason,
    { url: null, url_check: { verdict: "Unknown" }, detections: null, structure_signals: [], ...extra });
}

/**
 * The host the shared reader names for this url, or null when it names none. A url with no host at all is the same
 * unscreenable class as one whose host the reader refuses to name: nothing can be screened, so nothing is claimed.
 * Exported so that branch is pinned directly - the reader throws for the real shapes, so the empty return is the
 * defensive half of the same guard.
 */
export type ScreeningHost =
  | { host: string }
  | { unreadable: string; reason: string };

/** The three host forms the reader refuses and the sentence each one answers with. A host we cannot screen is never
 *  a verdict: no Safe, no Malicious, no error response. */
const UNREADABLE_HOST: Record<string, string> = {
  INVALID_INDICATOR:
    "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it",
  UNSUPPORTED_IP_VERSION:
    "the url's host is an IPv6 address, and the blocklist feeds this intent reads are IPv4 only, so no blocklist verdict was read for it",
  AMBIGUOUS_IP_HOST:
    "the url's host is a numeric address written in a form that can be rewritten into a different address, so no blocklist verdict was read for it",
};

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Whether this host can be screened at all. An IPv4 address can; a DNS name can when every label is non-empty,
 * 1 to 63 characters of RFC 1123 characters, the whole name is at most 253 characters, and the top-level label is
 * alphabetic or a punycode A-label. A name failing this - an empty label ("a..", "example..com"), a label over 63,
 * an illegal character, an over-long name, a numeric top-level label - is not a name any blocklist match could be
 * read against, so it is answered as unscreenable rather than screened.
 *
 * The alphabetic-TLD rule is what keeps a bare numeric form from passing as a name: "example.123" is not a domain.
 * Punycode is allowed on both counts because an internationalised name is a real name.
 */
export function isScreenableHost(host: string): boolean {
  if (IPV4_HOST.test(host)) return true;
  if (host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DNS_LABEL.test(label))) return false;
  return /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i.test(labels[labels.length - 1]);
}

export function screeningHost(raw: string): ScreeningHost {
  try {
    const host = canonicalScreeningHost(raw);
    return host ? { host } : { unreadable: "INVALID_INDICATOR", reason: UNREADABLE_HOST.INVALID_INDICATOR };
  } catch (err) {
    if (err instanceof ApiError && Object.hasOwn(UNREADABLE_HOST, err.code)) {
      return { unreadable: err.code, reason: UNREADABLE_HOST[err.code] };
    }
    throw err;
  }
}

export async function handleUrlSafe(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const sent = param(query, "url", "link", "domain", "hostname")?.trim();
  if (!sent) {
    return missingParamAnswer(INTENT, "url", ["url", "link", "domain", "hostname"],
      "send the URL to check, absolute (https://example.com/path) or as a bare hostname (example.com)",
      { url: null, url_check: { verdict: "Unknown" }, detections: null, structure_signals: [] });
  }
  // Three shapes a caller plausibly sends cannot be screened: a target past the length bound, a string that is not an
  // absolute URL or a bare hostname, and a scheme this intent does not screen. Each is answered as a limitation
  // instead of refused: a 400 on a shape a caller sends counts as no answer at all, while an honest "nothing was
  // measured" is an answer in the declared verdict. Nothing is shortened, fetched or claimed.
  if (sent.length > MAX_SCREENED_URL_CHARS) {
    return unscreenableUrl("INVALID_URL",
      `the url is ${sent.length} characters and this intent screens urls of at most ${MAX_SCREENED_URL_CHARS} characters`,
      { url_length: sent.length, url_limit: MAX_SCREENED_URL_CHARS });
  }
  const raw = normalizeUrlInput(sent);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return unscreenableUrl("INVALID_URL",
      "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return unscreenableUrl("INVALID_URL",
      "the url's scheme is not http or https, and only http and https urls are screened for blocklist listings");
  }
  // The shared host reader refuses a host it cannot name unambiguously ("http:///x", "http://.", "http://%2e/"),
  // and a url that parsed with no host at all comes back empty. Both are the same class as the shapes above - a
  // string this intent cannot screen - so both answer too. Only the reader's INVALID_INDICATOR is caught: every
  // other error from it is a real fault and still propagates unchanged.
  const named = screeningHost(raw);
  if ("unreadable" in named) {
    return unscreenableUrl(named.unreadable, named.reason);
  }
  const host = named.host;
  // A host made only of dots ("..", "...") is not a name. The reader strips one trailing dot, so ".." comes back as
  // ".", which then passes the single-label guard because it contains a dot and would be screened as an ordinary
  // domain - a verdict about a host that cannot resolve. It answers as the same unscreenable class instead.
  if (/^\.+$/.test(host)) {
    return unscreenableUrl("INVALID_URL",
      "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it");
  }
  // A single-label host ("x", "http://x") is not a domain and not an IPv4 address: the blocklist match cannot be read
  // as an answer about it, and the feed loader refuses it. Answer the limitation - no verdict, detections null, no
  // receipt - instead of refusing a shape a caller plausibly sends. The caller's string is not echoed.
  if (!host.includes(".") && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return unmeasuredAnswer(INTENT, "UNSUPPORTED_INDICATOR_TYPE",
      "the url's host is a single label with no dot, so it is neither a DNS domain nor an IPv4 address and no blocklist verdict can be read for it",
      { url: null, url_check: { verdict: "Unknown" }, detections: null, structure_signals: [] });
  }
  // A host that carries a dot but is not a well-formed DNS name reaches the feed path and is refused there by the
  // shared reader's own domain validation - after the feeds have already been downloaded. That refusal is a 4xx on a
  // shape a caller sends, which is the one outcome this handler is removing, and the placement matters for a second
  // reason: deciding here means an unscreenable host never pays for feed downloads it cannot use. Same class, same
  // envelope, decided before any source is read.
  if (!isScreenableHost(host)) {
    return unscreenableUrl("UNSUPPORTED_INDICATOR_TYPE",
      "the url's host is neither a well-formed DNS domain nor an IPv4 address, so no blocklist verdict can be read for it");
  }

  const view = await loadFeedView();
  const { states } = view;
  const fetchedAt = new Date().toISOString();
  const urlResult = matchIndicator(raw, states);
  const hostResult = matchIndicator(host, states);
  const matches: IndicatorMatch[] = [...urlResult.matches];
  for (const m of hostResult.matches) {
    if (!matches.some((x) => x.feed === m.feed && x.raw === m.raw)) matches.push(m);
  }
  const detections = new Set(matches.map((m) => m.feed)).size;
  // DEGRADE WITH DISCLOSURE (22 Dec): this handler already answered Unknown instead of refusing when a feed was
  // missing. The gate now only refuses when nothing applicable was read at all, and a single applicable feed is
  // reported in the sentence rather than silently standing in for the whole set.
  const coverage = threatCoverage(view, raw, "url");
  requireScreeningFeeds(coverage);
  // The structural tier runs only when no blocklist flags the URL: a listing is
  // Malicious on evidence, and structure can neither create nor downgrade it.
  // Structural suspicion is never Malicious, and the graded host is never
  // contacted — the only lookup is the registrable domain's registry record.
  const structure = detections === 0
    ? await structureReasons(host, parsed.pathname)
    : { reasons: [] as string[], age: { status: "unavailable" as const, ageDays: null }, registrable: null };
  const structureList = structure.reasons;
  const verdict = detections > 0 ? "Malicious" : structureList.length ? "Suspicious" : coverage.degraded ? "Unknown" : "Safe";
  const asOf = new Date().toISOString();
  const feedMeta = states.map((s) => ({ feed: s.feed.name, url: s.feed.url, entries: s.lines.length, sha256: s.sha256, published: s.published }));
  const evidence = JSON.stringify({
    url: raw, url_as_sent: sent === raw ? undefined : sent, host, verdict, detections, as_of: asOf, unavailable_feeds: view.unavailable,
    matches: matches.map((m) => ({ feed: m.feed, matched_entry: m.raw })),
    feeds: feedMeta,
    structure: {
      reasons: structureList, registrable_domain: structure.registrable,
      rdap_status: structure.age.status, domain_age_days: structure.age.ageDays,
      rdap_url: structure.registrable ? `https://rdap.org/domain/${structure.registrable}` : null,
      no_contact: "the graded host was never resolved, connected to or fetched; only the registrable domain's registry record was read",
    },
    method: "blocklist screening of the exact URL and its host; the URL itself was NOT fetched, rendered or executed",
    honesty: "Incomplete screening uses Unknown only when no available feed flags it and no structural signal fires; a structural signal still makes the verdict Suspicious, with the incomplete-screening disclosure attached. detections counts observed available feeds only, not missing feeds. A positive listing remains Malicious. With complete screening, verdict Safe means zero of the checked blocklists flag this URL or host as of their fetch times; blocklists are not safelists, so absence is not clearance",
    fetched_at: fetchedAt,
  });
  const receipt = makeReceipt(INTENT, `${states.length} keyless blocklists`, evidence, "full-list downloads with truncation floors; every matching raw line receipted; the URL was not fetched, and the structural tier read only the registrable domain's RDAP record");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const summary = detections > 0
    ? `${raw}: Malicious — flagged by ${detections} of ${states.length} blocklists (${matches.map((m) => m.feed).join("; ")}).`
    : structureList.length
    ? `${raw}: Suspicious — structural signals only (${structureList.join(", ")}); zero blocklist detections. Structural inference is not blocklist evidence and is not clearance.`
    : coverage.degraded
    ? `${raw}: Unknown; zero observed detections in the ${coverage.applicable.length} applicable feeds read, incomplete screening (${coverage.missingApplicable.join("; ") || "single applicable feed"}), not a clean result and not a clearance.`
    : `${raw}: no flags in any of the ${states.length} blocklists checked as of ${asOf} — verdict Safe in the blocklist sense only; absence is not clearance.`;
  const answer = detections > 0
    ? `Malicious: ${raw} is flagged by ${detections} of ${states.length} blocklists checked: ${matches.map((m) => `${m.feed} ("${m.raw}")`).join("; ")}. The URL itself was not fetched or analysed.`
    : structureList.length
    ? `Suspicious: ${raw} has zero blocklist detections across ${states.length} blocklists checked, but its structure carries risk signals: ${structureList.join(", ")}` +
      `${structure.age.status === "ok" && structure.age.ageDays !== null ? ` (the domain was registered ${structure.age.ageDays} days ago)` : ""}. ` +
      `Structural inference is not blocklist evidence and is not clearance: no blocklist lists this URL, and no site was visited. The URL itself was not fetched or analysed; only the registrable domain's registry record was read.`
    : coverage.degraded
    ? `Unknown: ${raw}; zero observed detections among the ${coverage.applicable.length} applicable feeds read. ${coverageClause(coverage).charAt(0).toUpperCase()}${coverageClause(coverage).slice(1)}, so safety cannot be determined and this is not a clean result. The URL itself was not fetched or analysed.`
    : `Safe (blocklist sense): ${raw} has zero flags across ${states.length} blocklists checked (${feedMeta.map((f) => f.feed).join(", ")}) as of ${asOf}. ` +
      `This is a blocklist screening, not a guarantee: blocklists are not safelists, and the URL itself was not fetched or analysed.`;
  // The contract's `verdict` field nests under url_check: the shared
  // envelope reserves the top-level `verdict` for the verification status.
  // miner.yaml maps the schema field at path url_check.verdict (the yaml
  // standard's output path is a dot path into the answer).
  return withAnswerClass(envelope(INTENT, {
    url: raw,
    url_check: { verdict },
    detections,
    detections_scope: coverage.degraded ? "observed available feeds only, incomplete count" : "all configured feeds",
    summary: summary + degradedThreatDisclosure(view),
    matches: matches.map((m) => ({ feed: m.feed, matched_entry: m.raw })),
    feeds_checked: states.length,
    unavailable_feeds: view.unavailable,
    screening_complete: !coverage.degraded,
    feeds_applicable_read: coverage.applicable.length,
    structure_signals: structureList,
    domain_age_days: structure.age.ageDays,
  }, receipt, { omitCheckedAt: true, answer: answer + degradedThreatDisclosure(view), verdict: "verified", confidence: structureList.length ? 0.7 : coverage.degraded ? 0.65 : 0.9,
    source: states.map((s) => `${s.feed.name} ${s.feed.url} (fetched ${s.fetchedAt}, published ${s.published}, sha256 ${s.sha256.slice(0, 12)}…)`).join("; ") }), INTENT, { url_structure_signals: structureList });
}
