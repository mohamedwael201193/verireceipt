// THE ANSWER SECTION IS THE ANSWER. Every fixture here is an archived resolver response, not a constructed one, except
// the long-record case which is built from the archived uwaterloo.ca shape so the omission arithmetic can be checked.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const scratch = mkdtempSync(join(tmpdir(), "vr-email-records-"));
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleEmailSecurity } from "../src/handlers/emailSecurity";
import { closeStorage } from "../src/core/storage";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/email-security", name), "utf8");
function twoBodies(a: string, b: string) {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input) => new Response(String(input).includes("dns.google") ? a : b)));
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => { await closeStorage(); rmSync(scratch, { recursive: true, force: true }); });

describe("EMAIL_SECURITY_GENERAL reports the records it read", () => {
  // THE EPOCH-304 ASK, DRIVEN. uwaterloo.ca TXT resolved and the answer used to say only that the lookup status "is not
  // record content". The domain publishes 15 TXT records and the answer now names them.
  it("names the TXT records, states the count, and no longer disclaims record presence", async () => {
    twoBodies(fixture("dns-google-txt-uwaterloo.json"), fixture("dns-cloudflare-txt-uwaterloo.json"));
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    expect(r.lookup_ok).toBe(true);
    expect(r.record_count).toBe(15);
    expect(r.nodata).toBe(false);
    const a = String(r.answer);
    expect(a).toContain("15 TXT records");
    expect(a).toContain("v=spf1 exists:%{i}.spf.hc503-62.ca.iphmx.com");
    expect(a).toContain("Both resolvers returned the same records");
    expect(a).not.toContain("not record presence");
    expect(a).not.toContain("Lookup status is not record content");
  });
  // THE TWO RESOLVERS WRAP TXT DIFFERENTLY. Cloudflare quotes the string, Google does not, and comparing the raw rdata
  // calls that a disagreement. The archived pair has 15 records each and zero overlap until one layer of quotes comes
  // off, so this asserts agreement is reached on content rather than on encoding.
  it("reaches agreement across the resolvers' different TXT quoting", async () => {
    twoBodies(fixture("dns-google-txt-uwaterloo.json"), fixture("dns-cloudflare-txt-uwaterloo.json"));
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    expect(r.records_by_resolver).toBeUndefined();
    expect(r.records[0].data.startsWith('"')).toBe(false);
  });
  it("reports an MX record as the preference then the exchange, without doubling the full stop", async () => {
    twoBodies(fixture("dns-google-mx-example.json"), fixture("dns-cloudflare-mx-example.json"));
    const r: any = await handleEmailSecurity({ domain: "example.com", record_type: "MX" });
    expect(r.records).toEqual([{ name: "example.com", type: 15, ttl: 114, data: "0 ." }]);
    const a = String(r.answer);
    expect(a).toContain('[0 .].');
    expect(a).toContain("preference then the exchange");
    expect(a).not.toContain("0 ..");
  });
  it("reports A addresses", async () => {
    twoBodies(fixture("dns-google-a-iana.json"), fixture("dns-cloudflare-a-iana.json"));
    const r: any = await handleEmailSecurity({ domain: "iana.org", record_type: "A" });
    expect(r.records.map((x: any) => x.data)).toEqual(["192.0.43.8"]);
    expect(String(r.answer)).toContain("[192.0.43.8].");
  });
  // NODATA IS AN ANSWER. Status 0 with an empty answer section used to read as a disclaimer; it now says the name exists
  // and publishes no record of that type, and it must not also claim both resolvers returned the same records.
  it("answers an empty answer section as an absence, in one sentence", async () => {
    const raw = fixture("dns-google-txt-nodata-bimi.json");
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "_bimi.example.com", record_type: "TXT" });
    expect(r.nodata).toBe(true);
    expect(r.record_count).toBe(0);
    const a = String(r.answer);
    expect(a).toContain("exists (DNS Status 0, NOERROR) and publishes no TXT record");
    expect(a).not.toContain("returned the same records");
    expect(a).not.toContain("not record presence");
  });
  // THE NXDOMAIN SENTENCE THAT SCORED 0.9259 IS NOT TOUCHED. It carries no record clause at all, because a name that
  // does not exist has no answer section to report.
  it("leaves the NXDOMAIN sentence alone", async () => {
    const raw = fixture("dns-google-reserved-invalid.json");
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "verireceipt-probe.invalid", record_type: "MX" });
    const a = String(r.answer);
    expect(a).toContain("The domain verireceipt-probe.invalid does not exist");
    expect(a).toContain("cannot receive mail");
    expect(a).not.toContain("quoted from the response");
  });
  // A LONG SET STATES ITS COUNT AND WHAT DID NOT FIT. The list is capped at MAX_RECORD_CHARS, so a set larger than that
  // must say how many were left out and where the whole set is; a truncation that hides one is the defect this guards.
  it("states the count and the number left out, and keeps the whole set in the fields", async () => {
    const base = JSON.parse(fixture("dns-google-txt-uwaterloo.json"));
    base.Answer = Array.from({ length: 40 }, (_, i) => ({ name: "uwaterloo.ca.", type: 16, TTL: 300, data: `record-${i}-${"x".repeat(120)}` }));
    const raw = JSON.stringify(base);
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    expect(r.records.length).toBe(40);
    const a = String(r.answer);
    expect(a).toContain("40 TXT records");
    const omitted = Number(/(\d+) more of the 40 did not fit here/.exec(a)?.[1]);
    expect(Number.isInteger(omitted)).toBe(true);
    expect(omitted).toBeGreaterThan(0);
    const listed = (a.match(/record-\d+-x+/g) ?? []).length;
    expect(listed).toBeGreaterThan(0);
    expect(listed + omitted).toBe(40);
    expect(a).toContain("all 40 are in the records field and in the receipt");
  });
});
