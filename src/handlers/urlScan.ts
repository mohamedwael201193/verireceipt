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
import { loadFeedView, requireBoundedThreatView, degradedThreatDisclosure, matchIndicator, canonicalScreeningHost, normalizeUrlInput, type IndicatorMatch } from "./threatIntel";

export const INTENT = "URL_SCAN_VERDICT";

export async function handleUrlScan(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const sent = param(query, "url", "link", "domain", "hostname")?.trim();
  if (!sent) {
    return missingParamAnswer(INTENT, "url", ["url", "link", "domain", "hostname"],
      "send the URL to screen, absolute (https://example.com/path) or as a bare hostname (example.com)",
      { url: null, url_check: { verdict: "Unknown" }, detections: null });
  }
  if (sent.length > 2048) throw badRequest("INVALID_URL", "url is over 2048 characters");
  // One validator, one fix: a bare hostname is a URL with an implied scheme, and
  // the spot check sends exactly that shape. See threatIntel.normalizeUrlInput.
  const raw = normalizeUrlInput(sent);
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
  requireBoundedThreatView(view, raw, !blocklistSafe);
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
  const safe = blocklistSafe && structureList.length === 0;
  const verdict = matches.length ? "Malicious" : structureList.length ? "Suspicious" : view.unavailable.length ? "Unknown" : "Safe";
  const liveProbe = safe
    ? await probeUrlHeaders(raw)
    : {kind:"not attempted",stop: matches.length ? "listed-target-not-contacted" : "structural-signal-not-contacted",hops:[]};
  const asOf = new Date().toISOString();
  const feedMeta = states.map((s) => ({ feed: s.feed.name, url: s.feed.url, entries: s.lines.length, sha256: s.sha256, published: s.published }));
  const evidence = JSON.stringify({
    url: raw, host, safe, verdict, as_of: asOf, unavailable_feeds: view.unavailable, live_probe: liveProbe,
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
  const answer = safe
    ? `Yes, ${raw} appears safe to visit: no phishing or malware report for this URL or its host ${host} in any of the ${states.length} blocklists checked (${checkedDesc}) as of ${asOf}, and its structure carries no risk signal. ` +
      `This is a blocklist screening, not a guarantee: blocklists are not safelists, page body was not fetched or analysed, and a site with no listing can still be hostile. Header-only observation: ${(liveProbe as {stop_note?:string|null}).stop_note ?? liveProbe.stop}; it does not change the safe field, which is blocklist-based plus the structural check above.`
    : matches.length
      ? `No, ${raw} is NOT safe to visit: reported by ${matches.map((m) => `${m.feed} ("${m.raw}")`).join("; ")}. ` +
        `Checked against ${checkedDesc}. The URL itself was not fetched or analysed.`
      : `No, ${raw} is NOT safe to visit: no blocklist lists this URL or its host ${host} in any of the ${states.length} checked (${checkedDesc}) as of ${asOf}, but its structure carries risk signals: ${structureList.join(", ")}. ` +
        `Structural inference is not blocklist evidence and is not clearance; the host was not contacted, and the page body was not fetched or analysed.`;
  return withAnswerClass(envelope(INTENT, {
    safe,
    url_check: { verdict },
    structure_signals: structureList,
    live_probe: liveProbe,
    url: raw,
    host,
    matches: matches.map((m) => ({ feed: m.feed, matched_entry: m.raw })),
    feeds_checked: states.length,
    unavailable_feeds: view.unavailable,
    screening_complete: view.unavailable.length === 0,
    summary: safe
      ? `No listing in any of the ${states.length} blocklists checked and no structural risk signal; blocklist screening only, not a guarantee.`
      : matches.length
        ? `Listed by ${matches.length} of ${states.length} blocklists checked.`
        : `No listing in any of the ${states.length} blocklists checked, but a structural risk signal fired: ${structureList.join(", ")}.`,
  }, receipt, { answer: answer + degradedThreatDisclosure(view), verdict: "verified", confidence: structureList.length ? 0.7 : view.unavailable.length ? 0.65 : 0.9,
    source: states.map((s) => `${s.feed.name} ${s.feed.url} (fetched ${s.fetchedAt}, published ${s.published}, sha256 ${s.sha256.slice(0, 12)}…)`).join("; ") }), INTENT, { url_structure_signals: structureList });
}
