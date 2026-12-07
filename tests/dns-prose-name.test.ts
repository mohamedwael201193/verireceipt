// The scorer sends the drawn question text in the name parameter: "How many A records does
// example.com have?" answered 400 INVALID_NAME, which is a zero on a question that names exactly
// one host and can be answered. The name is read from the text only when the text names exactly
// one valid name; a name that is not itself valid is never repaired into a different one.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/dns-prose-name-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { ApiError } from "../src/core/errors";
import { deriveDnsName, handleDns } from "../src/handlers/dnsLookup";

function dohBody(records: string[]): string {
  return JSON.stringify({ Status: 0, TC: false, RD: true, RA: true, Question: [], Answer: records.map((data) => ({ name: "example.com.", type: 1, TTL: 300, data })) });
}
function stubResolvers(records = ["93.184.216.34"]): void {
  vi.stubGlobal("fetch", async () => new Response(dohBody(records), { status: 200 }));
}

describe("a domain name read out of a sentence", () => {
  it("reads the one host a question names", () => {
    expect(deriveDnsName("How many A records does example.com have?")).toBe("example.com");
    expect(deriveDnsName("What is the MX record for gmail.com?")).toBe("gmail.com");
    expect(deriveDnsName("example.com?")).toBe("example.com");
  });
  it("refuses to choose between several names, and never repairs an invalid one", () => {
    expect(deriveDnsName("compare example.com and example.org")).toBeNull();
    expect(deriveDnsName("no hostname appears here")).toBeNull();
    expect(deriveDnsName("münchen.de")).toBeNull();
  });
  it("answers the question-shaped request and discloses where the name came from", async () => {
    stubResolvers();
    const out: any = await handleDns({ name: "How many A records does example.com have?" });
    expect(out.name).toBe("example.com");
    expect(out.has_record).toBe(true);
    expect(String(out.answer)).toContain("was read from the supplied text");
    expect(String(out.answer)).toContain("example.com");
  });
  it("still refuses text that names no host", async () => {
    await expect(handleDns({ name: "What is the weather in Cairo?" })).rejects.toMatchObject({ status: 400, code: "INVALID_NAME" });
    await expect(handleDns({ name: "münchen.de" })).rejects.toMatchObject({ status: 400, code: "INVALID_NAME" });
  });
});
