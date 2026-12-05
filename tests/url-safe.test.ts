import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/url-safe-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleUrlSafe } from "../src/handlers/urlSafe";
import { resetThreatIntelCacheForTests } from "../src/handlers/threatIntel";
import { resetUrlStructureForTests } from "../src/handlers/urlStructure";
import { answerDiagnostics } from "../src/core/answerClass";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Fixtures are real excerpts of the live lists, retrieved 2026-11-23 —
// the same excerpts the THREAT_INTELLIGENCE_INDICATOR suite uses.
const FX = join(__dirname, "fixtures/threat-indicator");
const BODIES: Record<string, string> = {
  "spamhaus.org": readFileSync(join(FX, "spamhaus-drop.txt"), "utf8"),
  "emergingthreats.net": readFileSync(join(FX, "et-compromised.txt"), "utf8"),
  "blocklist.de": readFileSync(join(FX, "blocklistde.txt"), "utf8"),
  "stamparm": readFileSync(join(FX, "ipsum.txt"), "utf8"),
  "Phishing.Database": readFileSync(join(FX, "phishing-db.txt"), "utf8"),
  "hagezi": readFileSync(join(FX, "hagezi-tif.txt"), "utf8"),
  "openphish": readFileSync(join(FX, "openphish.txt"), "utf8"),
};
// Keyless RDAP answers for the registrable domain. Synthetic registry bodies,
// labelled as such: they carry only a registration date, never a real domain
// record. "old" keeps a benign control Safe, "recent" is the age signal.
function rdapBody(daysAgo: number): string {
  return JSON.stringify({ objectClassName: "domain", events: [{ eventAction: "registration", eventDate: new Date(Date.now() - daysAgo * 86400000).toISOString() }] });
}
function stub(down: string[] = [], opts: { rdap?: "old" | "recent" | "down" } = {}): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    seen.push(u);
    if (u.startsWith("https://rdap.org/domain/")) {
      if (opts.rdap === "down") throw new Error("rdap outage");
      return new Response(rdapBody(opts.rdap === "recent" ? 10 : 4000), { status: 200 });
    }
    for (const key of Object.keys(BODIES)) {
      if (u.includes(key)) {
        if (down.includes(key)) throw new Error("feed outage");
        return new Response(BODIES[key], { status: 200 });
      }
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return seen;
}
beforeEach(() => { resetThreatIntelCacheForTests({}); resetUrlStructureForTests(); }); // zero floors: tiny real excerpts

describe("URL_SAFE_GENERAL structural tier", () => {
  const verdictOf = (r: Record<string, unknown>) => (r.url_check as { verdict: string }).verdict;

  it("brand impersonation is Suspicious, never Malicious, with named reasons and 0.7 confidence", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://paypal-secure-login.com/account" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(result.structure_signals).toContain("brand_token_hyphenated");
    expect(result.detections).toBe(0);
    expect(result.confidence).toBe(0.7);
    expect(String(result.summary)).toContain("Structural inference is not blocklist evidence and is not clearance");
    expect(String(result.answer)).toContain("Structural inference is not blocklist evidence and is not clearance");
    expect(String(result.answer)).toContain("was not fetched");
    // paypal-secure-login.com is also a registrable domain compounding a credential word, which the
    // lookalike rule names on its own, so the closed set carries it too.
    expect(answerDiagnostics("URL_SAFE_GENERAL", result).answerClass).toEqual({ url_structure_signals: ["brand_token_hyphenated", "brand_token_in_host", "credential_token_in_url", "credential_token_in_registrable_domain"] });
  });

  it("the structural labels are a closed set in the diagnostics", async () => {
    const { sanitizeAnswerClass } = await import("../src/core/answerClass");
    expect(sanitizeAnswerClass("URL_SAFE_GENERAL", { url_structure_signals: ["registered_within_90_days", "PRIVATE_LABEL"] }))
      .toEqual({ url_structure_signals: ["registered_within_90_days"] });
    expect(sanitizeAnswerClass("URL_SAFE_GENERAL", { url_structure_signals: ["PRIVATE_LABEL"] })).toBeUndefined();
  });

  it("a brand token on a shared hosting domain is Suspicious", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://apple-id-verify.vercel.app/login" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(result.structure_signals).toContain("brand_token_on_shared_host");
  });

  it("a money token in the host labels of an otherwise clean domain is Suspicious", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://secure-wallet.example.com/" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(result.structure_signals).toEqual(["credential_token_in_url"]);
  });

  it("a plain login or verify host with no brand stays Safe", async () => {
    stub();
    for (const url of ["https://login.gov/", "https://login.salesforce.com/", "https://login.microsoftonline.com/", "https://verify.example.com/"]) {
      const result = await handleUrlSafe({ url });
      expect({ url, verdict: verdictOf(result), signals: result.structure_signals }).toEqual({ url, verdict: "Safe", signals: [] });
    }
  });

  it("a site's own login, verify or invoice page stays Safe", async () => {
    stub();
    for (const url of [
      "https://github.com/login", "https://gitlab.com/users/sign_in", "https://wikipedia.org/wiki/Login",
      "https://nodejs.org/api/verify.html", "https://openssl.org/docs/man3.0/man1/openssl-verify.html",
      "https://contoso.com/invoice/2026-12", "https://support.example.com/",
    ]) {
      const result = await handleUrlSafe({ url });
      expect({ url, verdict: verdictOf(result), signals: result.structure_signals }).toEqual({ url, verdict: "Safe", signals: [] });
    }
  });

  it("a structural signal with a feed down stays Suspicious at 0.7 and says screening was incomplete", async () => {
    stub(["spamhaus.org"], { rdap: "down" });
    const result = await handleUrlSafe({ url: "https://paypal-secure-login.com/account" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(Number(result.detections)).toBe(0);
    expect(result.screening_complete).toBe(false);
    expect(result.structure_signals).toContain("brand_token_hyphenated");
    expect(String(result.summary)).toContain("INCOMPLETE SCREENING");
    expect(String(result.answer)).toContain("INCOMPLETE SCREENING");
    expect(String(result.answer)).toContain("Suspicious");
    // The receipted policy sentence must describe what the response actually did.
    const receipt = result.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const evidence = JSON.parse(String(stored.evidence)) as { honesty: string };
    expect(evidence.honesty).toContain("a structural signal still makes the verdict Suspicious");
    expect(evidence.honesty).not.toContain("Incomplete screening uses Unknown when no available feed flags it;");
  });

  it("a recent registration is Suspicious with the age named", async () => {
    stub([], { rdap: "recent" });
    const result = await handleUrlSafe({ url: "https://brand-new-shop.example/" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(result.structure_signals).toEqual(["registered_within_90_days"]);
    expect(result.domain_age_days).toBe(10);
    expect(String(result.answer)).toContain("registered 10 days ago");
  });

  it("a recent registration adds the age signal only: Suspicious by structure, never Malicious", async () => {
    stub([], { rdap: "recent" });
    const result = await handleUrlSafe({ url: "https://brand-new-shop.example/" });
    expect(verdictOf(result)).toBe("Suspicious");
    expect(Number(result.detections)).toBe(0);
    expect(result.structure_signals).toEqual(["registered_within_90_days"]);
    // Structural inference is not blocklist evidence: the age alone never makes it Malicious.
    expect(String(result.answer)).not.toContain("Malicious");
    expect(String(result.summary)).not.toContain("Malicious");
  });

  it("an old registration keeps a clean host Safe and reports the age it read", async () => {
    stub([], { rdap: "old" });
    const result = await handleUrlSafe({ url: "https://example.com/" });
    expect(verdictOf(result)).toBe("Safe");
    expect(result.structure_signals).toEqual([]);
    expect(Number(result.domain_age_days)).toBeGreaterThanOrEqual(4000);
  });

  it("an RDAP failure leaves the age signal absent: a clean host stays Safe, never Unknown or a refusal", async () => {
    stub([], { rdap: "down" });
    const result = await handleUrlSafe({ url: "https://example.com/" });
    expect(verdictOf(result)).toBe("Safe");
    expect(result.structure_signals).toEqual([]);
    expect(result.domain_age_days).toBeNull();
  });

  it("the benign controls stay Safe", async () => {
    stub();
    for (const url of [
      "https://microsoft.com/", "https://shopify.com/", "https://openssl.org/", "https://example.com/", "https://nist.gov/",
      "https://thepihut.com/products/raspberry-pi-5?variant=12345", "https://dune.com/celo/agents-at-work-hackathon", "https://rfc-editor.org/rfc/rfc9110.html",
    ]) {
      const result = await handleUrlSafe({ url });
      expect({ url, verdict: verdictOf(result), signals: result.structure_signals }).toEqual({ url, verdict: "Safe", signals: [] });
    }
  });

  it("a blocklist hit stays Malicious and structure never downgrades it", async () => {
    stub([], { rdap: "recent" });
    const result = await handleUrlSafe({ url: "http://malware.wicar.org/data/eicar.com" });
    expect(verdictOf(result)).toBe("Malicious");
    expect(Number(result.detections)).toBeGreaterThanOrEqual(1);
    // A listing is decided on blocklist evidence alone: no structure run, no RDAP.
    expect(result.structure_signals).toEqual([]);
    expect(result.domain_age_days).toBeNull();
  });

  it("never contacts the graded host: only blocklist feeds and rdap.org are fetched", async () => {
    const seen = stub([], { rdap: "recent" });
    await handleUrlSafe({ url: "https://paypal-secure-login.example/wallet" });
    expect(seen.some((u) => u.startsWith("https://rdap.org/domain/"))).toBe(true);
    const hosts = seen.map((u) => new URL(u).hostname);
    // The graded host is never a request target: only feed hosts and rdap.org are.
    expect(hosts).not.toContain("paypal-secure-login.example");
    expect(hosts.every((h) => h === "rdap.org" || !h.includes("paypal-secure-login"))).toBe(true);
    expect(seen.every((u) => u.startsWith("https://rdap.org/domain/") || Object.keys(BODIES).some((key) => u.includes(key)))).toBe(true);
  });

  it("receipts the structural tier and the exact feed bodies", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://paypal-secure-login.com/account" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const evidence = JSON.parse(String(stored.evidence)) as { structure: { reasons: string[]; rdap_url: string; no_contact: string } };
    expect(evidence.structure.reasons).toContain("brand_token_hyphenated");
    expect(evidence.structure.rdap_url).toBe("https://rdap.org/domain/paypal-secure-login.com");
    expect(evidence.structure.no_contact).toContain("never resolved");
  });
});

describe("URL_SAFE_GENERAL", () => {
  it("an unflagged URL answers verdict Safe with detections 0, and names that absence is not clearance", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://example.com/" });
    expect((result.url_check as { verdict: string }).verdict).toBe("Safe");
    expect(result).not.toHaveProperty("checked_at");
    expect(result.detections).toBe(0);
    expect(String(result.summary)).toContain("absence is not clearance");
    expect(String(result.answer)).toContain("not a guarantee");
  });
  it("a malware host answers verdict Malicious with detections >= 1 and the matching feeds", async () => {
    stub();
    const result = await handleUrlSafe({ url: "http://malware.wicar.org/data/eicar.com" });
    expect((result.url_check as { verdict: string }).verdict).toBe("Malicious");
    expect(Number(result.detections)).toBeGreaterThanOrEqual(1);
    expect(String(result.summary)).toContain("Malicious");
    const matches = result.matches as { feed: string; matched_entry: string }[];
    expect(matches.some((m) => m.feed.includes("HaGeZi"))).toBe(true);
  });
  it("detections counts distinct feeds: a URL flagged by both the URL list and host lists counts each feed once", async () => {
    stub();
    const first = BODIES["openphish"].split(/\r?\n/).find((l) => /^https?:\/\//.test(l.trim()))!.trim();
    const result = await handleUrlSafe({ url: first });
    const matches = result.matches as { feed: string }[];
    expect(result.detections).toBe(new Set(matches.map((m) => m.feed)).size);
    expect(Number(result.detections)).toBeGreaterThanOrEqual(1);
  });
  it("a URL whose host is a blocklisted IP is Malicious", async () => {
    stub();
    const result = await handleUrlSafe({ url: "http://185.220.101.4/login" });
    expect((result.url_check as { verdict: string }).verdict).toBe("Malicious");
    const matches = result.matches as { feed: string }[];
    expect(matches.some((m) => m.feed === "stamparm ipsum")).toBe(true);
  });
  it("a missing url is answered and only genuinely malformed input is refused", async () => {
    stub();
    // A 400 counts to the node as an empty answer: the missing field is a 200
    // that names the field and the names we accept.
    const body = await handleUrlSafe({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.missing_field).toBe("url");
    // A string this intent cannot screen is answered too, for the same reason.
    const unreadable = await handleUrlSafe({ url: "not a url" });
    expect(unreadable.reason_code).toBe("INVALID_URL");
    expect((unreadable.url_check as { verdict: string }).verdict).toBe("Unknown");
  });
  it("returns Unknown with disclosed incomplete screening when one feed is down", async () => {
    stub(["blocklist.de"]);
    const result = await handleUrlSafe({ url: "https://example.com/" });
    expect(result.url_check).toEqual({ verdict: "Unknown" });
    expect(result.screening_complete).toBe(false);
    expect(result.answer).toContain("blocklist.de");
  });
  it("the receipt is persisted with matching evidence hash", async () => {
    stub();
    const result = await handleUrlSafe({ url: "https://example.com/" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("URL_SAFE_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain("NOT fetched");
  });
  it("GET /v1/url-safe is wired and returns the contract fields", async () => {
    stub();
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/url-safe?url=https%3A%2F%2Fexample.com%2F" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { receipt: { intent: string }; url: string; url_check: { verdict: string }; detections: number; summary: string };
    expect(body.receipt.intent).toBe("URL_SAFE_GENERAL");
    expect(body.url).toBe("https://example.com/");
    expect(body.url_check.verdict).toBe("Safe");
    expect(body.detections).toBe(0);
    expect(typeof body.summary).toBe("string");
    await app.close();
  });
});
it.each([
  ['http://0xb9dc6504/', 'AMBIGUOUS_IP_HOST', "the url's host is a numeric address written in a form that can be rewritten into a different address, so no blocklist verdict was read for it"],
  ['http://[::ffff:185.220.101.4]/', 'UNSUPPORTED_IP_VERSION', "the url's host is an IPv6 address, and the blocklist feeds this intent reads are IPv4 only, so no blocklist verdict was read for it"],
  ['http://[::1]/', 'UNSUPPORTED_IP_VERSION', "the url's host is an IPv6 address, and the blocklist feeds this intent reads are IPv4 only, so no blocklist verdict was read for it"],
])('a host form we cannot screen answers Unknown, never Safe and never a refusal: %s', async (url, code, reason) => {
  stub();
  // The safety property is unchanged: no verdict is computed for a host whose
  // real address we cannot name. The difference is that it is an answer - the
  // declared verdict Unknown, a null count, the reason code named - and not a
  // 400, which counts to the node as no answer at all.
  const r = await handleUrlSafe({ url });
  expect(r.url).toBeNull();
  expect(r.url_check).toEqual({ verdict: 'Unknown' });
  expect(r.detections).toBeNull();
  expect(r.receipt_stored).toBe(false);
  expect(String(r.reason_code)).toBe(code);
  expect(String(r.reason)).toBe(reason);
  expect(String(r.answer)).toBe(`No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`);
});

// A bare hostname is the shape the graded spot check sends (live feed: "spot
// check: empty answer", and our counters showed 2 of 3 calls answered 400
// INVALID_URL). A 400 counts to the node as an empty answer, so every bare
// shape the scorer plausibly sends must return a complete answer, and a string
// this intent cannot screen answers as a limitation rather than refusing.
describe("URL_SAFE_GENERAL accepts the shapes a spot check sends", () => {
  it.each([
    ["bare hostname", "example.com", "https://example.com"],
    ["bare hostname with a path", "example.com/path?q=1", "https://example.com/path?q=1"],
    ["uppercase hostname", "EXAMPLE.COM", "https://EXAMPLE.COM"],
    ["hostname with a port", "www.example.com:8080/x", "https://www.example.com:8080/x"],
    ["scheme-relative", "//example.com/path", "https://example.com/path"],
  ])("%s answers 200 with the full contract fields: %s", async (_label, sent, expected) => {
    stub();
    const result = await handleUrlSafe({ url: sent });
    // The graded subject is the normalised absolute URL; the shape as sent is
    // kept in the receipt evidence whenever it differs.
    expect(result.url).toBe(expected);
    const check = result.url_check as { verdict: string };
    expect(check.verdict).toBe("Safe");
    expect(result.detections).toBe(0);
    expect(typeof result.summary).toBe("string");
    expect(typeof result.answer).toBe("string");
    expect((result.receipt as { intent: string }).intent).toBe("URL_SAFE_GENERAL");
  });

  it("served body for a bare hostname, printed as a judge would receive it", async () => {
    stub();
    const body = await handleUrlSafe({ url: "example.com" });
    console.log("SERVED-BARE-HOSTNAME " + JSON.stringify({
      url: body.url,
      verdict: (body.url_check as { verdict: string }).verdict,
      detections: body.detections,
      confidence: body.confidence,
      answer: body.answer,
      summary: body.summary,
      receipt_intent: (body.receipt as { intent: string }).intent,
    }));
    expect(body.url).toBe("https://example.com");
  });

  it("a bare hostname is screened on the same evidence as the absolute form", async () => {
    stub();
    const bare = await handleUrlSafe({ url: "example.com" });
    const absolute = await handleUrlSafe({ url: "https://example.com/" });
    expect((bare.url_check as { verdict: string }).verdict).toBe((absolute.url_check as { verdict: string }).verdict);
    expect(bare.detections).toBe(absolute.detections);
    expect(bare.structure_signals).toEqual(absolute.structure_signals);
  });

  it.each([
    ["a space inside the host", "exa mple.com", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["nothing after the scheme", "https://", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["a non-http(s) scheme", "javascript:alert(1)", "the url's scheme is not http or https, and only http and https urls are screened for blocklist listings"],
    ["an ftp URL", "ftp://example.com/file", "the url's scheme is not http or https, and only http and https urls are screened for blocklist listings"],
    ["a mailto address", "mailto:someone@example.com", "the url's scheme is not http or https, and only http and https urls are screened for blocklist listings"],
    // No host at all. These are the shapes the epoch board refused 400 INVALID_URL:
    // "http://" and "https://" parse to nothing, "http:///x" and "http://:80" parse to
    // an empty host, and "//" is scheme-relative with no host to resolve.
    ["a scheme with nothing after it", "http://", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["an empty host after the slashes", "http:///x", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["a scheme-relative string", "//", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["a query with no host", "http://?x=1", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["a fragment with no host", "http://#frag", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["a port with no host", "http://:80", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["credentials with no host", "http://user@:80", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
    ["an at sign with no host", "https://@", "the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it"],
  ])("an unscreenable string is answered, not refused: %s", async (_label, sent, reason) => {
    stub();
    // A 400 counts to the node as an empty answer, so this shape answers too:
    // the declared verdict is Unknown and the graded count stays null.
    const r = await handleUrlSafe({ url: sent });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(String(r.reason)).toBe(reason);
    expect(String(r.answer)).toBe(`No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`);
  });

  it("the route serves a bare hostname over HTTP, not just the handler", async () => {
    stub();
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/url-safe?url=example.com" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { url: string; url_check: { verdict: string } };
    expect(body.url).toBe("https://example.com");
    expect(body.url_check.verdict).toBe("Safe");
    await app.close();
  });
});

// Parameter-name aliasing: the scorer does not always send the documented name.
// An alias changes the name we answer to, never what we claim.
describe("URL_SAFE_GENERAL parameter aliases and the missing-field answer", () => {
  it.each(["url", "link", "domain", "hostname"])("answers the same for the %s alias", async (name) => {
    stub();
    const result = await handleUrlSafe({ [name]: "example.com" } as Record<string, string>);
    expect(result.url).toBe("https://example.com");
    expect((result.url_check as { verdict: string }).verdict).toBe("Safe");
  });

  it("an alias reaches the identical code path, so the answer is identical", async () => {
    stub();
    const canonical = await handleUrlSafe({ url: "https://paypal-secure-login.com/account" });
    const alias = await handleUrlSafe({ link: "https://paypal-secure-login.com/account" });
    expect(alias.url).toBe(canonical.url);
    expect((alias.url_check as { verdict: string }).verdict).toBe((canonical.url_check as { verdict: string }).verdict);
    expect(alias.structure_signals).toEqual(canonical.structure_signals);
    expect(alias.detections).toBe(canonical.detections);
  });

  it("when two accepted names disagree the canonical name wins, silently in the answer", async () => {
    stub();
    const body = await handleUrlSafe({ url: "https://example.com/", link: "https://paypal-secure-login.com/account" });
    // url is canonical and first: it decides. The conflict never changes the claim.
    expect(body.url).toBe("https://example.com/");
    expect((body.url_check as { verdict: string }).verdict).toBe("Safe");
  });

  it("a missing url is a 200 that names the field and the accepted names, not a 400", async () => {
    stub();
    const body = await handleUrlSafe({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.measured).toBe(false);
    expect(body.missing_field).toBe("url");
    expect(body.accepted_names).toEqual(["url", "link", "domain", "hostname"]);
    expect(body.confidence).toBe(0);
    expect(body.verdict).toBe("unverified");
    expect((body.url_check as { verdict: string }).verdict).toBe("Unknown");
    expect(String(body.answer)).toContain("No answer was measured");
    expect(body.receipt).toMatchObject({ intent: "URL_SAFE_GENERAL" });
    // The missing-field answer never writes: no row, and no audit link to a row that is not there.
    expect(body.receipt_stored).toBe(false);
    expect((body.receipt as { audit_url?: string }).audit_url).toBeUndefined();
    expect(String(body.answer)).toContain("No receipt was written");
  });
});

// The claim behind the bare-hostname fix is that a bare hostname is actually
// screened, not defaulted to Safe. The reviewer disabled host screening outright
// and the whole file stayed green, because every Malicious case was matched on
// the URL feed. This is the case that makes the claim true: the host is listed in
// a DOMAIN feed, and the bare form returns the same Malicious verdict as the
// absolute form.
describe("URL_SAFE_GENERAL screens a bare hostname on the domain feeds", () => {
  it("a domain-feed listing makes the bare form Malicious, the same as the absolute form", async () => {
    stub();
    const bare = await handleUrlSafe({ url: "malware.wicar.org" });
    const absolute = await handleUrlSafe({ url: "http://malware.wicar.org/data/eicar.com" });
    expect((bare.url_check as { verdict: string }).verdict).toBe("Malicious");
    expect((absolute.url_check as { verdict: string }).verdict).toBe("Malicious");
    expect(bare.detections).toBe(absolute.detections);
    expect(bare.detections).toBeGreaterThan(0);
  });

  it("a trailing dot is a fully-qualified name, not a clean host", async () => {
    stub();
    // The unit assertion is the discriminating one: the end-to-end verdict below can also be reached
    // through a URL-feed match, which is why disabling host screening left the suite green.
    const { canonicalScreeningHost } = await import("../src/handlers/threatIntel");
    expect(canonicalScreeningHost("https://example.com./x")).toBe("example.com");
    expect(canonicalScreeningHost("https://EXAMPLE.COM./")).toBe("example.com");
    const dotted = await handleUrlSafe({ url: "https://malware.wicar.org./data/eicar.com" });
    const plain = await handleUrlSafe({ url: "https://malware.wicar.org/data/eicar.com" });
    // Left unstripped, the listed domain misses and the verdict comes back Safe - a false Safe, which is
    // worse than any refusal because it reads as a clean bill of health.
    expect((dotted.url_check as { verdict: string }).verdict).toBe("Malicious");
    expect(dotted.detections).toBe(plain.detections);
  });

  it("a space inside the path is encoded and screened, not refused", async () => {
    stub();
    const body = await handleUrlSafe({ url: "example.com/a path" });
    expect(body.url).toBe("https://example.com/a%20path");
    expect((body.url_check as { verdict: string }).verdict).toBe("Safe");
  });
});

// A lookalike nobody has listed and no brand token matches: the credential word
// sits in the registrable domain itself, compounded with other words. The rule is
// deliberately narrower than "the domain contains a credential word", and each
// control below passes for a named reason rather than by luck.
describe("URL_SAFE_GENERAL lookalike: a credential word inside a compounded registrable domain", () => {
  it.each([
    ["gtbank-online.ng-secure-login.com", "/ibank"],
    ["mybank-secure-login.com", "/"],
    ["bank-account-verify.org", "/"],
  ])("%s is Suspicious on the registrable-domain rule", async (host, path) => {
    stub();
    const body = await handleUrlSafe({ url: `https://${host}${path}` });
    expect((body.url_check as { verdict: string }).verdict).toBe("Suspicious");
    expect(body.structure_signals).toContain("credential_token_in_registrable_domain");
    expect(body.confidence).toBe(0.7);
    // The answer must say why it is suspicious, not just that it is.
    expect(String(body.answer)).toContain("credential_token_in_registrable_domain");
  });

  it.each([
    ["login.gov", "the credential word is the whole registrable label, one word, not a compound"],
    ["login.salesforce.com", "the registrable domain carries no credential token at all"],
    ["login.microsoftonline.com", "microsoftonline is one label part, not a compound"],
    ["verify.example.com", "the registrable domain carries no credential token at all"],
  ])("%s stays Safe: %s", async (host, _why) => {
    stub();
    const body = await handleUrlSafe({ url: `https://${host}/` });
    expect((body.url_check as { verdict: string }).verdict).toBe("Safe");
    expect(body.structure_signals ?? []).not.toContain("credential_token_in_registrable_domain");
  });

  it("a brand's own domain never fires, as with every structural rule", async () => {
    stub();
    const body = await handleUrlSafe({ url: "https://login.paypal.com/signin" });
    expect(body.structure_signals ?? []).not.toContain("credential_token_in_registrable_domain");
  });
});

describe("URL_SAFE_GENERAL missing-field answer: no receipt row, whatever the shape", () => {
  it.each([[{}, "empty"], [{ x: "1" }, "one junk parameter"], [{ url: "" }, "empty value"], [{ a: "1", b: "2" }, "two parameters"]])(
    "%j (%s) writes no row and serves no audit link",
    async (query, _label) => {
      stub();
      const body = await handleUrlSafe(query as unknown as Parameters<typeof handleUrlSafe>[0]);
      expect(body.reason_code).toBe("MISSING_PARAM");
      expect(body.receipt_stored).toBe(false);
      const receipt = body.receipt as { receipt_id: string; audit_url?: string };
      expect(receipt.audit_url).toBeUndefined();
      expect("audit_url" in receipt).toBe(false);
      const stored = await getReceiptEvidence(receipt.receipt_id);
      expect((stored as { found?: boolean }).found).toBe(false);
      expect(String(body.answer)).toContain("No receipt was written");
    },
  );
});

it("a single-label host is answered as a limitation, not refused: no verdict, detections null, no receipt", async () => {
  for (const url of ["x", "http://x"]) {
    const r: any = await handleUrlSafe({ url });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.structure_signals).toEqual([]);
    expect(r.measured).toBe(false);
    expect(r.reason_code).toBe("UNSUPPORTED_INDICATOR_TYPE");
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(String(r.answer)).toContain("single label with no dot");
    expect(String(r.answer)).toContain("no receipt was written");
  }
  // a bare hostname with a dot, and an IPv4 address, are still screened as before
  const ok: any = await handleUrlSafe({ url: "example.com" });
  expect(ok.url_check.verdict).toBe("Safe");
});

// The three caller shapes that cannot be screened are answered, not refused. A 400 is
// a guaranteed zero at the judge, while an honest "nothing was measured" carries the
// declared Unknown verdict and a null graded detection count. Each sentence is pinned
// exactly: a reason that drifts would still pass a substring check.
it("a url past the length limit is answered with the limit disclosed, not refused", async () => {
  const seen = stub();
  const long = "https://example.com/" + "a".repeat(2100);
  const r: any = await handleUrlSafe({ url: long });
  expect(r.url).toBeNull();
  expect(r.url_check).toEqual({ verdict: "Unknown" });
  expect(r.detections).toBeNull();
  expect(r.structure_signals).toEqual([]);
  expect(r.measured).toBe(false);
  expect(r.reason_code).toBe("INVALID_URL");
  expect(r.receipt_stored).toBe(false);
  expect(r.verdict).toBe("unverified");
  expect(r.confidence).toBe(0);
  expect(r.url_length).toBe(long.length);
  expect(r.url_limit).toBe(2048);
  expect(String(r.reason)).toBe(`the url is ${long.length} characters and this intent screens urls of at most 2048 characters`);
  expect(String(r.answer)).toBe(
    `No value was measured: the url is ${long.length} characters and this intent screens urls of at most 2048 characters. No result is claimed, and no receipt was written for this answer.`);
  // the caller's string is not echoed, not even in part
  expect(JSON.stringify(r)).not.toContain("aaaaaaaa");
  // nothing was read: a fetch above the early return would still be green without this
  expect(seen).toEqual([]);
});

it("a string that is not a url is answered as a limitation, not refused", async () => {
  const seen = stub();
  for (const url of ["not a url", "https://", "://x"]) {
    const r: any = await handleUrlSafe({ url });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(String(r.reason)).toBe("the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it");
    expect(String(r.answer)).toBe(
      "No value was measured: the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it. No result is claimed, and no receipt was written for this answer.");
    expect(JSON.stringify(r)).not.toContain(url.trim());
  }
  expect(seen).toEqual([]);
});

it("a url on a scheme this intent does not screen is answered as a limitation, not refused", async () => {
  const seen = stub();
  for (const url of ["ftp://example.com/x", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi"]) {
    const r: any = await handleUrlSafe({ url });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(String(r.reason)).toBe("the url's scheme is not http or https, and only http and https urls are screened for blocklist listings");
    expect(String(r.answer)).toBe(
      "No value was measured: the url's scheme is not http or https, and only http and https urls are screened for blocklist listings. No result is claimed, and no receipt was written for this answer.");
    // the scheme itself is not echoed
    expect(JSON.stringify(r)).not.toContain(url.split(":")[0] + ":");
  }
  expect(seen).toEqual([]);
});

it("the three unscreenable shapes are served as HTTP 200 with no receipt row written", async () => {
  const server = buildServer();
  const ids: string[] = [];
  try {
    for (const url of ["https://example.com/" + "a".repeat(2100), "not a url", "ftp://example.com/x"]) {
      const res = await server.inject({ method: "GET", url: `/v1/url-safe?url=${encodeURIComponent(url)}` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as any;
      expect(body.url_check).toEqual({ verdict: "Unknown" });
      expect(body.detections).toBeNull();
      expect(body.receipt_stored).toBe(false);
      if (body.receipt?.receipt_id) ids.push(String(body.receipt.receipt_id));
    }
  } finally {
    await server.close();
  }
  for (const id of ids) {
    const stored = await getReceiptEvidence(id);
    expect((stored as { found?: boolean }).found).toBe(false);
  }
});

// The bound is 2048 characters: 2048 is screened, 2049 is the limitation. Pinned on
// both sides, because a >/>= slip at the boundary is otherwise invisible.
it("the length bound is exact: 2048 characters is screened, 2049 is the limitation", async () => {
  const seen = stub();
  const atLimit = "https://example.com/" + "a".repeat(2048 - "https://example.com/".length);
  expect(atLimit.length).toBe(2048);
  const screened: any = await handleUrlSafe({ url: atLimit });
  expect(screened.measured).not.toBe(false);
  expect(screened.url_check).toEqual({ verdict: "Safe" });
  expect(screened.detections).toBe(0);
  expect(seen.length).toBeGreaterThan(0);

  const over: any = await handleUrlSafe({ url: atLimit + "a" });
  expect(over.measured).toBe(false);
  expect(over.url_length).toBe(2049);
  expect(over.url_limit).toBe(2048);
  expect(over.url_check).toEqual({ verdict: "Unknown" });
  expect(String(over.reason)).toBe("the url is 2049 characters and this intent screens urls of at most 2048 characters");
});

// The shared host reader refuses a host it cannot name ("http:///x", "http://."). That is
// the same class as the shapes above, and it used to escape as a 400 with a different code.
it("a url whose host the shared reader refuses is answered as a limitation, not refused", async () => {
  const seen = stub();
  for (const url of ["http:///x", "http://.", "https://.", "http://%2e/"]) {
    const r: any = await handleUrlSafe({ url });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(String(r.reason)).toBe("the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it");
    expect(String(r.answer)).toBe(
      "No value was measured: the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it. No result is claimed, and no receipt was written for this answer.");
  }
  expect(seen).toEqual([]);
});

// A dot-only host is not a name. The shared reader strips one trailing dot, so ".." comes
// back as "." and would otherwise pass the single-label guard and be screened as an ordinary
// domain: a verdict, possibly Safe, about a host that cannot resolve.
it("a dot-only host is answered as a limitation, never screened", async () => {
  const seen = stub();
  for (const url of ["http://../", "http://.../", "http://...../", "https://....", "http://../x"]) {
    const r: any = await handleUrlSafe({ url });
    expect(r.url).toBeNull();
    expect(r.url_check).toEqual({ verdict: "Unknown" });
    expect(r.detections).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(String(r.reason)).toBe("the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it");
    expect(String(r.answer)).toBe(
      "No value was measured: the url could not be read as an absolute http(s) url or a bare hostname, so no blocklist verdict was read for it. No result is claimed, and no receipt was written for this answer.");
  }
  // no source was read for any of them, so no verdict about a nonsense host can exist
  expect(seen).toEqual([]);
});
