// Archived public DNS bodies are real. Constructed failure responses below are test-only.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const scratch = mkdtempSync(join(tmpdir(), "vr-email-security-"));
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleEmailSecurity, normalizeEmailDnsName, normalizeEmailDnsType, parseEmailDnsStatus } from "../src/handlers/emailSecurity";
import { getReceiptEvidence, closeStorage } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
import { exactQuery, ignoredQueryKeys } from "../src/core/exactQuery";
import { buildServer } from "../src/server";
import { requestMetricsSnapshot, resetRequestMetricsForTests } from "../src/core/requestMetrics";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/email-security", name), "utf8");
const google = () => fixture("dns-google-nodata.json");
const cloudflare = () => fixture("dns-cloudflare-nodata-exact-accept.json");
function twoBodies(a = google(), b = cloudflare()) {
  const mock = vi.fn<typeof fetch>(async (input) => new Response(String(input).includes("dns.google") ? a : b));
  vi.stubGlobal("fetch", mock); return mock;
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => { await closeStorage(); rmSync(scratch, { recursive: true, force: true }); });
describe("EMAIL_SECURITY_GENERAL normalization and exact query validation", () => {
  it.each(["_dmarc.Example.COM.", "mail._domainkey.example.com", "bücher.example", ".", "example.com", "123", "foo.123", "001.002.003.004"])("accepts DNS owner %s", (name) => {
    expect(normalizeEmailDnsName(name)).toBeTruthy();
  });
  it("never rewrites numeric owner names as IPv4 shorthand", () => {
    expect(normalizeEmailDnsName("123")).toBe("123");
    expect(normalizeEmailDnsName("foo.123")).toBe("foo.123");
    expect(normalizeEmailDnsName("001.002.003.004")).toBe("001.002.003.004");
    expect(normalizeEmailDnsName("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizeEmailDnsName("example.com。 ")).toBe("example.com");
  });
  it.each(["https://example.com", "a@example.com", "a..com", "example.com/path", "x%2ecom", "-x.com", "a".repeat(64)+".com"])("rejects non-owner %s", (name) => {
    expect(() => normalizeEmailDnsName(name)).toThrow();
  });
  it.each(["MX", "txt", "DNSKEY", "HTTPS", "CAA", "TYPE65280", "15", "ANY", "*"])("accepts type %s", (type) => expect(normalizeEmailDnsType(type)).toBeTruthy());
  it.each(["0", "65536", "1.1", "BOGUS_TYPE", "constructor", "__proto__", "MX&name=evil"])("rejects type %s", (type) => expect(() => normalizeEmailDnsType(type)).toThrow());
  it("still refuses a repeated declared key", () => {
    for (const query of ["domain=x&domain=y", "%64omain=x&domain=y"]) {
      expect(() => exactQuery("/v1/email-security?"+query, ["domain", "record_type"])).toThrow();
    }
  });
  it("skips an undeclared or case-variant name instead of refusing it, and names it", () => {
    for (const query of ["domain=x&token=secret", "Domain=x"]) {
      const url = "/v1/email-security?"+query;
      expect(() => exactQuery(url, ["domain", "record_type"])).not.toThrow();
      expect(ignoredQueryKeys(url, ["domain", "record_type"])).toHaveLength(1);
    }
    expect(exactQuery("/v1/email-security?domain=x&token=secret", ["domain", "record_type"])).toEqual({ domain: "x" });
    expect(ignoredQueryKeys("/v1/email-security?domain=x&token=secret", ["domain", "record_type"])).toEqual(["token"]);
  });
});
describe("EMAIL_SECURITY_GENERAL evidence and failure policy", () => {
  it("does not mistake real NOERROR/CNAME-only bodies for missing MX records", async () => {
    const mock = twoBodies(); const result = await handleEmailSecurity({ domain: "www.iana.org.", record_type: "mx" });
    // THE CNAME-ONLY CASE IS ANSWERED WITH THE CHAIN, not with a disclaimer. www.iana.org has no MX of its own: the
    // answer section carries a CNAME to www.iana.org.cdn.cloudflare.net, so the absence of an MX is explained rather
    // than asserted bare. This replaces an assertion on the old "not record presence" sentence, which said nothing
    // about the chain the resolver had already returned.
    expect(result.lookup_ok).toBe(true);
    expect(String(result.answer)).toContain("carries no MX record for www.iana.org");
    expect(String(result.answer)).toContain("CNAME to [www.iana.org.cdn.cloudflare.net.]");
    expect(String(result.answer)).toContain("would belong to that target");
    // The answer leads with the resolved outcome; the query method comes after it, never instead of it.
    expect(String(result.answer)).toMatch(/^The MX query for www\.iana\.org resolved \(DNS Status 0, NOERROR\)/);
    expect(mock).toHaveBeenCalledTimes(2); expect(String(mock.mock.calls[0][0])).toContain("type=15");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; fetched_at: string };
    const stored = await getReceiptEvidence(receipt.receipt_id); expect(stored).not.toBeNull();
    const bytes = stored?.evidence; if (!bytes) throw new Error("receipt evidence missing");
    expect(sha256Hex(bytes)).toBe(receipt.raw_response_sha256);
    const evidence = JSON.parse(bytes.toString("utf8")); expect(evidence.observations.map((row: { raw_body: string }) => row.raw_body)).toEqual([google(), cloudflare()]);
    expect(receipt.fetched_at).toBe(evidence.observations[0].fetched_at);
  });
  it("returns false for actual NXDOMAIN, not an HTTP failure", async () => {
    const raw = fixture("dns-google-reserved-invalid.json"); twoBodies(raw, raw);
    expect((await handleEmailSecurity({ domain: "verireceipt-probe.invalid", record_type: "MX" })).lookup_ok).toBe(false);
  });
  it("returns false for actual DNSSEC SERVFAIL and preserves its status", async () => {
    const raw = fixture("dns-google-dnssec.json"); twoBodies(raw, raw);
    const result = await handleEmailSecurity({ domain: "dnssec-failed.org", record_type: "A" });
    expect(result.lookup_ok).toBe(false); expect(result.answer).toContain("DNS Status 2");
    // SERVFAIL IS NOT NXDOMAIN (2026-12-29). A resolver failing says nothing about whether the name exists, so the
    // domain-absence sentence must not appear. Keying the new branch on "the lookup failed" instead of on status 3
    // passed every other test in this suite, which is what this line exists to stop.
    expect(String(result.answer)).not.toContain("does not exist");
  });
  it("answers a positive/negative split with the limitation instead of averaging it", async () => {
    const negative = JSON.parse(cloudflare()); negative.Status = 3; twoBodies(google(), JSON.stringify(negative));
    const out: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
    expect(out).toMatchObject({ reason_code: "EMAIL_DNS_STATUS_DISAGREEMENT", lookup_ok: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false });
    expect(String(out.answer)).toContain("will not choose one of a positive and a negative result");
    expect(String(out.answer)).toContain("lookup_ok is null (not false)");
    // Neither status is claimed as the lookup result, and the count of agreeing sources is null, not the reason sentence.
    expect(out.receipt.audit_url).toBeUndefined();
    expect(out.receipt.quorum_votes).toBeNull();
    expect(out.dns_statuses.map((row: any) => row.status)).toEqual([0, 3]);
  });
  it("does not coerce string, absent, fractional or negative DNS statuses", () => {
    for (const Status of ["0", undefined, 0.5, -1, null, 4096]) {
      const data = JSON.parse(google()); data.Status = Status;
      expect(() => parseEmailDnsStatus(JSON.stringify(data), "www.iana.org", "MX")).toThrow();
    }
  });
  it("rejects mismatched DNS question name and type, including types beyond the old ten", () => {
    expect(() => parseEmailDnsStatus(google(), "example.com", "MX")).toThrow();
    expect(() => parseEmailDnsStatus(google(), "www.iana.org", "DNSKEY")).toThrow();
  });
  it("keeps DNS status separate from a valid truncated response", () => {
    const data = JSON.parse(google()); data.TC = true;
    expect(parseEmailDnsStatus(JSON.stringify(data), "www.iana.org", "MX")).toMatchObject({ status: 0, truncated: true });
  });
  it("never converts a total HTTP failure into lookup_ok=false, and answers instead of a 502", async () => {
    vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
    const out: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
    expect(out).toMatchObject({ reason_code: "EMAIL_DNS_SOURCES_DOWN", lookup_ok: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false });
    expect(String(out.answer)).toContain("an HTTP error or a timeout is not a DNS false");
    expect(String(out.answer)).toContain("lookup_ok is null (not false)");
    expect(out.receipt.audit_url).toBeUndefined();
    expect(out.receipt.quorum_votes).toBeNull();
  });
  it("answers a query both resolvers reject as unsupported, instead of a 400", async () => {
    vi.stubGlobal("fetch", async () => new Response("bad name", { status: 400 }));
    const out: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
    expect(out).toMatchObject({ reason_code: "UNSUPPORTED_DNS_QUERY", lookup_ok: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false });
    expect(String(out.answer)).toContain("both public resolvers rejected the MX query for www.iana.org");
    expect(String(out.answer)).toContain("lookup_ok is null (not false)");
    expect(out.receipt.audit_url).toBeUndefined();
    expect(out.receipt.quorum_votes).toBeNull();
  });
  it("bounds a stalled leg below one second and labels one-source coverage", async () => {
    let release!: (value: Response) => void;
    vi.stubGlobal("fetch", async (input: string) => String(input).includes("dns.google") ? new Response(google()) : new Promise<Response>((resolve) => { release = resolve; }));
    const start = performance.now();
    const result = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
    expect(performance.now()-start).toBeLessThan(1250); expect(result.lookup_ok).toBe(true); expect(result.answer).toContain("coverage is degraded");
    // One resolver answered, so the answer may not claim resolver agreement.
    expect(String(result.answer)).toContain("Only one resolver answered");
    expect(String(result.answer)).not.toContain("both resolvers agree");
    release(new Response(cloudflare())); await new Promise(setImmediate);
  });
  it("a domain that is still not an owner name is answered before any source access", async () => {
    const mock=twoBodies();
    const out: any = await handleEmailSecurity({ domain: "a..com", record_type: "MX" });
    expect(mock).not.toHaveBeenCalled();
    expect(out).toMatchObject({ reason_code: "INVALID_DOMAIN", lookup_ok: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false, domain_input: "a..com" });
    expect(String(out.answer)).toContain("could not be read as a DNS owner name");
    expect(String(out.answer)).toContain("lookup_ok is null (not false)");
    expect(out.receipt.audit_url).toBeUndefined();
  });
});
describe("HTTP route and privacy-safe observability", () => {
  it("counts successful/error requests without retaining query values or unknown paths", async () => {
    resetRequestMetricsForTests(); twoBodies(); const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const app = buildServer();
    try {
      expect((await app.inject({ method: "GET", url: "/v1/email-security?domain=www.iana.org&record_type=MX" })).statusCode).toBe(200);
      const stray = await app.inject({ method: "GET", url: "/v1/email-security?domain=www.iana.org&record_type=MX&token=PRIVATE_SECRET" });
      expect(stray.statusCode).toBe(200);
      // The undeclared name is named as unread; its value is never echoed.
      expect(stray.body).toContain("Parameter not used by this intent: token");
      expect(stray.body).not.toContain("PRIVATE_SECRET");
      expect((await app.inject({ method: "GET", url: "/PRIVATE_PATH_SENTINEL" })).statusCode).toBe(404);
      const metrics = requestMetricsSnapshot(); const serialized = JSON.stringify({ metrics, logs: logs.mock.calls });
      expect(serialized).not.toContain("PRIVATE"); expect(serialized).not.toContain("www.iana.org"); expect(serialized).not.toContain("domain=");
      expect(metrics.EMAIL_SECURITY_GENERAL).toMatchObject({ arrived: 2, completed: 2, in_flight: 0, statuses: { "200": 2 } });
      const health = (await app.inject({ method: "GET", url: "/health" })).json(); expect(health.requests.EMAIL_SECURITY_GENERAL.completed).toBe(2);
    } finally { await app.close(); }
  });
});

// APEX NXDOMAIN IS A DIFFERENT SENTENCE FROM A PREFIXED ONE, and this is the row that proves the apex half exists
// (2026-12-29, reviewer). The body is the archived Google DoH reply in fixtures/email-security/dns-google-reserved-
// invalid.json: Status 3, Question name verireceipt-probe.invalid., type 15 (MX) - an apex query, the queried name IS
// the domain. Nothing else in the suite asserts that "The domain X does not exist" can ever appear; every other
// occurrence of that phrase is a negative assertion for a prefix, which is why reducing the branch to the prefix
// sentence passed the whole suite.
it("an apex NXDOMAIN says the DOMAIN does not exist and cannot receive mail", async () => {
  const raw = fixture("dns-google-reserved-invalid.json"); twoBodies(raw, raw);
  const r: any = await handleEmailSecurity({ domain: "verireceipt-probe.invalid", record_type: "MX" });
  expect(r.lookup_ok).toBe(false);
  const a = String(r.answer);
  expect(a).toContain("The domain verireceipt-probe.invalid does not exist");
  expect(a).toContain("cannot receive mail");
  expect(a).not.toContain("The name verireceipt-probe.invalid does not exist");
});

// NODATA IS NOT NXDOMAIN: the name exists and publishes no record. It must never take the absence branch.
// THE QUERY MUST BE THE NAME THE FIXTURE CARRIES. dns-google-nodata.json is an archived reply with Question name
// www.iana.org. type 15; querying example.com with it fails the question-binding check, observations is empty, and the
// answer inspected is the sources-down sentence - which passes a "does not exist" assertion for a reason that has
// nothing to do with NODATA. The positive assertion below is what stops that: an unmeasured answer cannot satisfy it.
it("a NODATA answer is measured, resolves, and does not claim the domain does not exist", async () => {
  const raw = fixture("dns-google-nodata.json"); twoBodies(raw, raw);
  const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
  expect(r.lookup_ok).toBe(true);
  const a = String(r.answer);
  expect(a).toContain("resolved (DNS Status 0, NOERROR)");
  expect(a).not.toContain("does not exist");
});

// THE SINGLE-RESOLVER SENTENCE NAMES THE RESOLVER. When only one resolver answers, the strong absence sentence rests
// on that one source, so the answer has to say whose word it is. Replacing the label with a generic phrase left every
// test green before this one.
it("a single-resolver NXDOMAIN names the resolver the claim rests on", async () => {
  const raw = fixture("dns-google-reserved-invalid.json");
  const mock = vi.fn<typeof fetch>(async (input) => {
    if (String(input).includes("dns.google")) return new Response(raw);
    throw new Error("cloudflare unreachable");
  });
  vi.stubGlobal("fetch", mock);
  const r: any = await handleEmailSecurity({ domain: "verireceipt-probe.invalid", record_type: "MX" });
  const a = String(r.answer);
  expect(a).toContain("Google Public DNS reports it and was the only resolver that answered");
  expect(a).not.toContain("both resolvers agree");
});
