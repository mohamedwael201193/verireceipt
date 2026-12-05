// EMAIL_SECURITY_GENERAL: the record types and domains callers send are read,
// and a parameter this intent does not use is disclosed rather than refused.
// A 400 on the fields this intent grades counts to the node as no answer at
// all. Fixtures are the same real resolver bodies the alias suite uses.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/email-shapes-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleEmailSecurity, readEmailDomain, resolveEmailDnsQuery } from "../src/handlers/emailSecurity";

const body = (label: string, provider: string): string =>
  readFileSync(join(__dirname, "fixtures/email-alias", `${label.toLowerCase()}-${provider}.json`), "utf8");
function stub(label: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: unknown) => new Response(body(label, String(u).includes("dns.google") ? "google" : "cloudflare"))),
  );
}

describe("the record types callers send are read", () => {
  it.each([
    ["IP ADDRESS", "A"],
    ["ip address record", "A"],
    ["IPV4", "A"],
    ["ipv6", "AAAA"],
    ["MAIL", "MX"],
    ["email", "MX"],
    ["TXT RECORD", "TXT"],
    ["NAME SERVER", "NS"],
  ])("%s is read as %s", (label, type) => {
    const q = resolveEmailDnsQuery("example.com", label);
    expect(q.type).toBe(type);
    expect(q.name).toBe("example.com");
    expect(q.mapping).toContain(`read as ${type}`);
  });

  it("a name that is none of the accepted types still defaults to TXT and says so", () => {
    const q = resolveEmailDnsQuery("example.com", "BOGUS_TYPE");
    expect(q.type).toBe("TXT");
    expect(q.mapping).toContain("defaulted to TXT");
  });

  it("the mechanism aliases still derive their own query name", () => {
    expect(resolveEmailDnsQuery("example.com", "DMARC")).toMatchObject({ name: "_dmarc.example.com", type: "TXT" });
    expect(resolveEmailDnsQuery("example.com", "SPF")).toMatchObject({ name: "example.com", type: "TXT" });
    expect(resolveEmailDnsQuery("example.com", "DKIM").mapping).toContain("no selector supplied or guessed");
  });
});

describe("the domain a caller named is read from the shape they sent", () => {
  it("an email address gives its domain, with a note", () => {
    expect(readEmailDomain("user@Example.COM")).toEqual({
      domain: "example.com",
      note: 'the domain was read from the email address "user@Example.COM"',
    });
  });

  it("a URL gives its host, with a note", () => {
    expect(readEmailDomain("https://mail.example.com/path?q=1")).toMatchObject({ domain: "mail.example.com" });
    expect(readEmailDomain("example.com/path")).toMatchObject({ domain: "example.com" });
  });

  it("a bare owner name is unchanged and carries no note", () => {
    expect(readEmailDomain("example.com")).toEqual({ domain: "example.com", note: "" });
  });

  it("a name that is still not an owner name is refused, naming the accepted form", () => {
    expect(() => readEmailDomain("a..com")).toThrow(/DNS owner name/);
  });
});

describe("an unreadable field is answered and an unused parameter is disclosed", () => {
  it("a missing field is answered 200 with the field named, no source contacted", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const r = await handleEmailSecurity({ domain: "google.com" });
    expect(r).toMatchObject({
      reason_code: "MISSING_PARAM",
      missing_field: "record_type",
      lookup_ok: null,
      verdict: "unverified",
      confidence: 0,
      receipt_stored: false,
    });
    expect(f).not.toHaveBeenCalled();
  });

  it("an email address is queried as its domain, and the answer says so", async () => {
    stub("DMARC");
    const r: any = await handleEmailSecurity({ domain: "user@google.com", record_type: "DMARC" });
    expect(r.domain).toBe("google.com");
    expect(r.lookup_ok).toBe(true);
    // The extraction is a structured field, not only a clause in the sentence, so a reader can see what was sent and
    // what was queried without parsing prose.
    expect(r.domain_input).toBe("user@google.com");
    expect(r.domain_note).toBe('the domain was read from the email address "user@google.com"');
    expect(String(r.answer)).toContain('The domain was read from the email address "user@google.com".');
  });

  it("a URL domain carries its own input and note, and a bare owner name carries neither", async () => {
    stub("DMARC");
    const url: any = await handleEmailSecurity({ domain: "https://mail.google.com/path", record_type: "DMARC" });
    expect(url.domain).toBe("mail.google.com");
    expect(url.domain_input).toBe("https://mail.google.com/path");
    expect(url.domain_note).toBe('the domain was read from the URL "https://mail.google.com/path"');
    const bare: any = await handleEmailSecurity({ domain: "google.com", record_type: "DMARC" });
    expect(bare.domain).toBe("google.com");
    expect(Object.hasOwn(bare, "domain_input")).toBe(false);
    expect(Object.hasOwn(bare, "domain_note")).toBe(false);
  });

  it("a parameter this intent does not use is named in the answer, not refused", async () => {
    stub("DMARC");
    const r = await handleEmailSecurity({ domain: "google.com", record_type: "DMARC", selector: "google", extra: "1" });
    expect(r.ignored_parameters).toEqual(["selector", "extra"]);
    expect(r.lookup_ok).toBe(true);
    expect(String(r.answer)).toContain("Parameters not used by this intent: selector, extra");
  });
});
