// A drawn question carries its record type in the wording as often as in the typed parameter:
// "does example.com have an MX record" with no record_type was answered as an A lookup, which is
// the wrong question. The type is read from the text only when record_type is absent and the text
// is not already a bare domain. Hostname-shaped tokens are scrubbed before the scan, so a label
// that is also a type name ("ns.example.com") is never read as the type. Every type-specific test
// asserts what was actually fetched, not only what was reported, because a patch that reports MX
// and asks A would otherwise pass.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/dns-type-from-text-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { deriveDnsType, handleDns } from "../src/handlers/dnsLookup";
import { getReceiptEvidence } from "../src/core/storage";
import { gunzipSync } from "node:zlib";

const CODE: Record<string, string> = { A: "1", NS: "2", CNAME: "5", SOA: "6", PTR: "12", MX: "15", TXT: "16", AAAA: "28", SRV: "33", CAA: "257" };
const DATA: Record<number, string> = {
  1: "93.184.216.34",
  28: "2606:2800:220:1:248:1893:25c8:1946",
  15: "10 mail.example.com.",
  16: '"v=spf1 -all"',
  5: "alias.example.com.",
  2: "ns1.example.com.",
  6: "ns1.example.com. hostmaster.example.com. 1 7200 3600 1209600 300",
  12: "host.example.com.",
  33: "10 5 5060 sip.example.com.",
  257: '0 issue "letsencrypt.org"',
};

/** The stored evidence as text, whether the row kept it raw or gzipped. */
async function evidenceText(receiptId: string): Promise<string> {
  const row: any = await getReceiptEvidence(receiptId);
  const buf: Buffer = Buffer.isBuffer(row.evidence) ? row.evidence : Buffer.from(row.evidence?.data ?? []);
  const text = buf.toString("utf8");
  return text.trimStart().startsWith("{") ? text : gunzipSync(buf).toString("utf8");
}

const fetched: string[] = [];
function stubResolvers(): void {
  fetched.length = 0;
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(input?.url ?? input);
    fetched.push(url);
    const name = decodeURIComponent(/name=([^&]+)/.exec(url)?.[1] ?? "example.com");
    const typeCode = Number(/type=(\d+)/.exec(url)?.[1] ?? 1);
    const answer = [{ name: `${name}.`, type: typeCode, TTL: 300, data: DATA[typeCode] ?? "93.184.216.34" }];
    return new Response(JSON.stringify({ Status: 0, TC: false, RD: true, RA: true, Question: [], Answer: answer }), { status: 200 });
  });
}
/** Every resolver call asked for this type code. */
function fetchedType(type: string): void {
  expect(fetched.length).toBeGreaterThan(0);
  for (const url of fetched) expect(url).toContain(`type=${CODE[type]}`);
}

const MULTI_LETTER = ["AAAA", "CNAME", "TXT", "SOA", "CAA", "SRV", "PTR", "NS", "MX"];

describe("a record type read out of the question text", () => {
  it("reads every multi-letter type from the phrasings a drawn question uses", () => {
    for (const type of MULTI_LETTER) {
      expect(deriveDnsType(`does example.com have an ${type} record`)).toBe(type);
      expect(deriveDnsType(`${type} record for example.com`)).toBe(type);
      expect(deriveDnsType(`example.com ${type}`)).toBe(type);
      expect(deriveDnsType(`What are the ${type} records of example.com?`)).toBe(type);
    }
  });
  it("reads A only when it is written as the type, never as the article", () => {
    expect(deriveDnsType("does example.com have an A record")).toBe("A");
    expect(deriveDnsType("A record for example.com")).toBe("A");
    expect(deriveDnsType("example.com A")).toBe("A");
    expect(deriveDnsType("does example.com have a record of any kind")).toBeNull();
  });
  it("never reads a hostname label as the type", () => {
    expect(deriveDnsType("does ns.example.com have an MX record")).toBe("MX");
    expect(deriveDnsType("what is the A record for ns.example.com")).toBe("A");
    expect(deriveDnsType("does txt.example.com resolve")).toBeNull();
    expect(deriveDnsType("the caa.example.com host")).toBeNull();
    expect(deriveDnsType("mx.example.com")).toBeNull();
  });
  it("takes the type written first when the text names two", () => {
    expect(deriveDnsType("is that a TXT or MX record for example.com")).toBe("TXT");
    expect(deriveDnsType("is that an MX or TXT record for example.com")).toBe("MX");
  });
  it("returns null when the text names no type, so the A default stands", () => {
    expect(deriveDnsType("the dns lookup for example.com")).toBeNull();
    expect(deriveDnsType("example.com")).toBeNull();
  });
});

describe("the handler's record type", () => {
  it("reports and fetches the type the question names, for every type in the contract", async () => {
    for (const type of ["A", ...MULTI_LETTER]) {
      stubResolvers();
      const out: any = await handleDns({ name: `does example.com have an ${type} record` });
      expect(out.record_type).toBe(type);
      fetchedType(type);
    }
  });
  it("keeps the explicit parameter ahead of the text, and fetches it", async () => {
    stubResolvers();
    const out: any = await handleDns({ name: "does example.com have an MX record", record_type: "TXT" });
    expect(out.record_type).toBe("TXT");
    fetchedType("TXT");
  });
  it("keeps the A default for a bare name, a prose name with no type, and a name that starts with mx", async () => {
    for (const name of ["example.com", "the dns lookup for example.com", "mx.example.com"]) {
      stubResolvers();
      const out: any = await handleDns({ name });
      expect(out.record_type).toBe("A");
      fetchedType("A");
    }
  });
  it("says in the answer and the receipt where the type came from", async () => {
    stubResolvers();
    const out: any = await handleDns({ name: "does example.com have an MX record" });
    expect(String(out.answer)).toContain("The record type MX was read from the supplied text");
    expect(await evidenceText(out.receipt.receipt_id)).toContain('"record_type_source":"question_text"');
  });
  it("records the parameter and the default as their own sources", async () => {
    stubResolvers();
    const byParameter: any = await handleDns({ name: "example.com", record_type: "MX" });
    expect(await evidenceText(byParameter.receipt.receipt_id)).toContain('"record_type_source":"parameter"');
    stubResolvers();
    const byDefault: any = await handleDns({ name: "example.com" });
    expect(await evidenceText(byDefault.receipt.receipt_id)).toContain('"record_type_source":"default"');
  });
});
