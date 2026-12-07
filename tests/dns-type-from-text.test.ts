// A drawn question carries its record type in the wording as often as in the typed parameter:
// "does example.com have an MX record" with no record_type was answered as an A lookup, which is
// the wrong question. The type is read from the text only when record_type is absent and the text
// is not already a bare domain, so "mx.example.com" stays an A lookup and the explicit parameter
// always wins.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/dns-type-from-text-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { deriveDnsType, handleDns } from "../src/handlers/dnsLookup";

function stubResolvers(): void {
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(input?.url ?? input);
    const name = decodeURIComponent(/name=([^&]+)/.exec(url)?.[1] ?? "example.com");
    const typeCode = Number(/type=(\d+)/.exec(url)?.[1] ?? 1);
    const data = typeCode === 1 ? "93.184.216.34" : typeCode === 28 ? "2606:2800:220:1:248:1893:25c8:1946" : "10 mail.example.com.";
    const answer = [{ name: `${name}.`, type: typeCode, TTL: 300, data }];
    return new Response(JSON.stringify({ Status: 0, TC: false, RD: true, RA: true, Question: [], Answer: answer }), { status: 200 });
  });
}

const MULTI_LETTER = ["AAAA", "CNAME", "TXT", "SOA", "CAA", "SRV", "PTR", "NS", "MX"];

describe("a record type read out of the question text", () => {
  it("reads every multi-letter type from the three phrasings a drawn question uses", () => {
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
  it("returns null when the text names no type, so the A default stands", () => {
    expect(deriveDnsType("the dns lookup for example.com")).toBeNull();
    expect(deriveDnsType("example.com")).toBeNull();
    expect(deriveDnsType("mx.example.com")).toBeNull();
  });
});

describe("the handler's record type", () => {
  it("answers the type the question names when no record_type is sent", async () => {
    stubResolvers();
    const out: any = await handleDns({ name: "does example.com have an MX record" });
    expect(out.record_type).toBe("MX");
    expect(out.name).toBe("example.com");
    expect(out.has_record).toBe(true);
  });
  it("keeps the explicit parameter ahead of the text", async () => {
    stubResolvers();
    const out: any = await handleDns({ name: "does example.com have an MX record", record_type: "TXT" });
    expect(out.record_type).toBe("TXT");
  });
  it("keeps the A default for a bare name, a prose name with no type, and a name that starts with mx", async () => {
    stubResolvers();
    for (const name of ["example.com", "the dns lookup for example.com", "mx.example.com"]) {
      const out: any = await handleDns({ name });
      expect(out.record_type).toBe("A");
    }
  });
});
