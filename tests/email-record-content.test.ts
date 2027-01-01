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
  // THE RECORDS LEAD (2026-12-31). The npr.org TXT ask answered 4,774 characters and opened with "The TXT query ...
  // resolved (DNS Status 0, NOERROR); both resolvers agree on the status but returned different records" - process
  // first, content afterwards. A reader asking what the domain publishes should meet the records in the first clause;
  // the status sentence, the method sentence and the disagreement caveat follow the content rather than preceding it.
  it("leads with the records and puts the status sentence after them", async () => {
    twoBodies(fixture("dns-google-txt-uwaterloo.json"), fixture("dns-cloudflare-txt-uwaterloo.json"));
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    const a = String(r.answer);
    expect(a.startsWith("The TXT query for uwaterloo.ca returned 15 TXT records")).toBe(true);
    const recordsAt = a.indexOf("returned 15 TXT records");
    const statusAt = a.indexOf("The TXT query for uwaterloo.ca resolved");
    expect(recordsAt).toBeGreaterThanOrEqual(0);
    expect(statusAt).toBeGreaterThan(recordsAt);
    // the caveat and the disclaimer are still there, after the content
    expect(a).toContain("both resolvers agree");
    expect(a.indexOf("does not check whether mail is delivered")).toBeGreaterThan(statusAt);
  });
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
  // A NULL MX IS RFC 7505 AND MUST BE READ AS ONE. example.com publishes "0 ." and a reader given only the rdata has
  // no way to know the domain is saying it accepts no mail.
  it("reads a null MX as the no-mail statement it is", async () => {
    twoBodies(fixture("dns-google-mx-example.json"), fixture("dns-cloudflare-mx-example.json"));
    const r: any = await handleEmailSecurity({ domain: "example.com", record_type: "MX" });
    const a = String(r.answer);
    expect(a).toContain("[0 .]");
    expect(a).toContain("RFC 7505");
    expect(a).toContain("accepts no mail");
  });
  // A NULL MX BESIDE A REAL EXCHANGER IS CONTRADICTORY AND GETS NO CLAUSE. RFC 7505 requires the null MX to be the only
  // MX, so firing on "any record is a null MX" printed "the domain publishes that it accepts no mail" in the same
  // sentence as a listed mail exchanger. An ordinary preference-0 record is not a null MX either.
  it("does not call a mixed MX set a null MX, and leaves an ordinary preference 0 alone", async () => {
    const base = JSON.parse(fixture("dns-google-mx-example.json"));
    base.Answer = [
      { name: "example.com.", type: 15, TTL: 60, data: "0 ." },
      { name: "example.com.", type: 15, TTL: 60, data: "10 mail.example.com." },
    ];
    const mixed = JSON.stringify(base);
    twoBodies(mixed, mixed);
    const r: any = await handleEmailSecurity({ domain: "example.com", record_type: "MX" });
    const a = String(r.answer);
    expect(a).toContain("[0 . | 10 mail.example.com.]");
    expect(a).not.toContain("accepts no mail");
    expect(a).not.toContain("RFC 7505");
    base.Answer = [{ name: "example.com.", type: 15, TTL: 60, data: "0 mail.example.com." }];
    const pref0 = JSON.stringify(base);
    twoBodies(pref0, pref0);
    const r2: any = await handleEmailSecurity({ domain: "example.com", record_type: "MX" });
    expect(String(r2.answer)).not.toContain("RFC 7505");
  });
  // A CNAME WITH NO RECORD OF THE QUERIED TYPE IS NOT AN EMPTY SECTION. The section carries a record; it is of another
  // type, and the record of the queried type would belong to the target. This used to print "Both resolvers returned an
  // empty answer section" beside "the answer section also carries 1 record of another type".
  it("answers a CNAME-only section as an alias, not as an empty section", async () => {
    const raw = fixture("dns-google-nodata.json");
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
    const a = String(r.answer);
    expect(a).toContain("carries no MX record for www.iana.org");
    expect(a).toContain("CNAME to [www.iana.org.cdn.cloudflare.net.]");
    expect(a).toContain("would belong to that target");
    expect(a).not.toContain("empty answer section");
    expect(r.nodata).toBe(false);
    expect(r.record_count).toBe(0);
    expect(r.chained.length).toBe(1);
  });
  // A RECORD OF THE QUERIED TYPE AT ANOTHER OWNER IS NAMED AS SUCH. A CNAME plus the target's A record used to print
  // "[93.184.216.34]", attributing the address to the name that was asked about.
  it("names the owner of a record that is not at the queried name", async () => {
    const base = JSON.parse(fixture("dns-google-nodata.json"));
    base.Question[0].type = 1;
    base.Answer = [...base.Answer, { name: "www.iana.org.cdn.cloudflare.net.", type: 1, TTL: 60, data: "93.184.216.34" }];
    const raw = JSON.stringify(base);
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "A" });
    const a = String(r.answer);
    expect(a).toContain("[93.184.216.34 (owner www.iana.org.cdn.cloudflare.net)]");
    expect(a).not.toContain("[93.184.216.34]");
  });
  // THE COMPARISON STRIPS TRANSPORT QUOTES; THE DISPLAY DOES NOT. A TXT record whose rdata genuinely begins and ends
  // with a quote character keeps them, so the value a caller reads is the value the resolver returned.
  it("displays a genuinely quoted TXT record with its own quotes intact", async () => {
    const base = JSON.parse(fixture("dns-google-txt-uwaterloo.json"));
    base.Answer = [{ name: "uwaterloo.ca.", type: 16, TTL: 60, data: '"a genuinely quoted record"' }];
    const raw = JSON.stringify(base);
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    expect(r.records[0].data).toBe('"a genuinely quoted record"');
    expect(String(r.answer)).toContain('["a genuinely quoted record"]');
  });
  // THE PREAMBLE MUST NOT CLAIM AGREEMENT BESIDE TWO DIFFERENT SETS. A genuine mismatch reports each set under its own
  // name, and the sentence says the agreement is on the status only.
  it("says the resolvers agree on the status but returned different records", async () => {
    const a = JSON.parse(fixture("dns-google-txt-uwaterloo.json"));
    a.Answer = [{ name: "uwaterloo.ca.", type: 16, TTL: 60, data: "aaa" }];
    const b = JSON.parse(JSON.stringify(a));
    b.Answer[0].data = "bbb";
    twoBodies(JSON.stringify(a), JSON.stringify(b));
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    const s = String(r.answer);
    expect(s).toContain("both resolvers agree on the status but returned different records");
    expect(s).toContain("[aaa]");
    expect(s).toContain("[bbb]");
    expect(r.records_by_resolver.map((x: any) => x.resolver)).toEqual(["Google Public DNS", "Cloudflare"]);
  });
  // THE EMPTY-SECTION SENTENCE IS PINNED. Nothing asserted it before: the reviewer rewrote it and all 101 tests stayed
  // green, because the NODATA test asserts the absence clause that follows it and not the clause that introduces it.
  it("pins the empty-answer-section sentence exactly", async () => {
    const raw = fixture("dns-google-txt-nodata-bimi.json");
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "_bimi.example.com", record_type: "TXT" });
    expect(String(r.answer)).toContain(
      "Both resolvers returned an empty answer section: the name _bimi.example.com exists (DNS Status 0, NOERROR) and publishes no TXT record, which is an absence of records at that name rather than a failed lookup.",
    );
  });
  // THE NXDOMAIN SENTENCE IS BYTE-IDENTICAL TO LIVE MAIN c0485e39. The string below was produced by that tree, not
  // written by hand, so any drift in the sentence this window must not touch fails here.
  it("leaves the apex NXDOMAIN answer byte-identical to c0485e39", async () => {
    const raw = fixture("dns-google-reserved-invalid.json");
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "verireceipt-probe.invalid", record_type: "MX" });
    expect(String(r.answer)).toBe(
      "The domain verireceipt-probe.invalid does not exist (DNS Status 3, NXDOMAIN; both resolvers agree), so it cannot receive mail: no MX record exists at verireceipt-probe.invalid. Google Public DNS: DNS Status 3; Cloudflare: DNS Status 3.",
    );
  });
  // A LONG SET STATES ITS COUNT AND WHAT DID NOT FIT. The list is capped at MAX_RECORD_CHARS, so a set larger than that
  // must say how many were left out and where the whole set is; a truncation that hides one is the defect this guards.
  // THE SET IS SIZED AGAINST THE CAP, NOT AGAINST A ROUND NUMBER. At 40 records of 120 characters the built set was
  // ~5,200 characters, which fits under the 6000 cap, so this test asserted an omission that no longer happens. The
  // input's own length is asserted before the behaviour so a later cap change cannot make this pass by accident.
  it("states the count and the number left out, and keeps the whole set in the fields", async () => {
    const base = JSON.parse(fixture("dns-google-txt-uwaterloo.json"));
    const built = Array.from({ length: 60 }, (_, i) => ({ name: "uwaterloo.ca.", type: 16, TTL: 300, data: `record-${i}-${"x".repeat(120)}` }));
    const builtChars = built.reduce((n, r) => n + r.data.length + 3, 0);
    expect(builtChars).toBeGreaterThan(6000);
    base.Answer = built;
    const raw = JSON.stringify(base);
    twoBodies(raw, raw);
    const r: any = await handleEmailSecurity({ domain: "uwaterloo.ca", record_type: "TXT" });
    expect(r.records.length).toBe(60);
    const a = String(r.answer);
    expect(a).toContain("60 TXT records");
    const omitted = Number(/(\d+) more of the 60 did not fit here/.exec(a)?.[1]);
    expect(Number.isInteger(omitted)).toBe(true);
    expect(omitted).toBeGreaterThan(0);
    const listed = (a.match(/record-\d+-x+/g) ?? []).length;
    expect(listed).toBeGreaterThan(0);
    expect(listed + omitted).toBe(60);
    expect(a).toContain("all 60 are in the records field and in the receipt");
  });
  // THE CAP FROM BELOW, ON ARCHIVED DOMAINS. cloudflare.com (30 records, 3,060 characters) fitted at 3000 only just;
  // adobe.com (76 records, 6,168 characters) did not fit at all and printed an omission clause. Both are the shape that
  // fails when the cap is lowered: no clause, and the LAST record still present in the sentence.
  const lastRecord = (file: string, name: string) => {
    const d = JSON.parse(fixture(file));
    const rows = (d.Answer as { type: number; name: string; data: string }[]).filter((r) => r.type === 16);
    const last = rows[rows.length - 1];
    return last.data.startsWith('"') ? last.data.slice(1, -1) : last.data;
  };
  it("lists a 30-record ordinary domain whole, with no omission clause", async () => {
    twoBodies(fixture("dns-google-txt-cloudflare.json"), fixture("dns-cloudflare-txt-cloudflare.json"));
    const r: any = await handleEmailSecurity({ domain: "cloudflare.com", record_type: "TXT" });
    expect(r.record_count).toBe(30);
    const a = String(r.answer);
    expect(a.startsWith("The TXT query for cloudflare.com returned 30 TXT records")).toBe(true);
    expect(a).not.toContain("did not fit here");
    // measured 3,060 characters on this archived pair; the cap must sit above it
    expect(a.length).toBeGreaterThan(3000);
    expect(a).toContain(lastRecord("dns-google-txt-cloudflare.json", "cloudflare.com").slice(0, 40));
  });
  it("lists the widest ordinary domain driven whole: adobe.com, 76 records", async () => {
    twoBodies(fixture("dns-google-txt-adobe.json"), fixture("dns-cloudflare-txt-adobe.json"));
    const r: any = await handleEmailSecurity({ domain: "adobe.com", record_type: "TXT" });
    expect(r.record_count).toBe(76);
    const a = String(r.answer);
    expect(a.startsWith("The TXT query for adobe.com returned 76 TXT records")).toBe(true);
    expect(a).not.toContain("did not fit here");
    // measured 6,168 characters on this archived pair: it announced 32 omitted records at the 3000 cap
    expect(a.length).toBeGreaterThan(6000);
    expect(a).toContain(lastRecord("dns-google-txt-adobe.json", "adobe.com").slice(0, 40));
  });
  // THE CAP FROM ABOVE, ON AN ARCHIVED DOMAIN. cisco.com publishes 91 TXT records (6,858 characters), so even at 6000
  // it must still say what it left out rather than print a list that looks complete.
  it("still names the records it left out on a set past the cap", async () => {
    twoBodies(fixture("dns-google-txt-cisco.json"), fixture("dns-cloudflare-txt-cisco.json"));
    const r: any = await handleEmailSecurity({ domain: "cisco.com", record_type: "TXT" });
    expect(r.record_count).toBe(91);
    const a = String(r.answer);
    expect(a).toContain("91 TXT records");
    const omitted = Number(/(\d+) more of the 91 did not fit here/.exec(a)?.[1]);
    expect(Number.isInteger(omitted)).toBe(true);
    expect(omitted).toBeGreaterThan(0);
    expect(a).toContain("all 91 are in the records field and in the receipt");
  });
});
