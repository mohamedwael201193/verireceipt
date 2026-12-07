// DNS_RECORD_LOOKUP: the prose and the verdict must say what the fields say. Resolvers can agree that a name exists
// while returning different record values, and that case used to be served as verified with the same "agree" wording
// as a matching answer (2026-12-07).
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "dns-values-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");
afterAll(() => rmSync(SCRATCH_DIR, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

import { handleDns } from "../src/handlers/dnsLookup";

function dohBody(typeCode: number, records: string[], status = 0): string {
  return JSON.stringify({
    Status: status, TC: false, RD: true, RA: true,
    Question: [{ name: "example.com.", type: typeCode }],
    Answer: records.map((data) => ({ name: "example.com.", type: typeCode, TTL: 300, data })),
  });
}

function stub(a: string, b: string, c: string): void {
  vi.stubGlobal("fetch", (url: unknown) => {
    const u = String(url);
    const body = u.includes("dns.google") ? a : u.includes("cloudflare-dns.com") ? b : u.includes("adguard") ? c : undefined;
    if (body === undefined) return Promise.reject(new Error(`unexpected fetch to ${u}`));
    return Promise.resolve(new Response(body, { status: 200 }));
  });
}

describe("resolvers that agree on existence but not on values", () => {
  it("serves the records, says the values differ, keeps the verdict on the observation and caps confidence", async () => {
    // The verdict is about the name existing and records coming back, which was observed; the value disagreement is said
    // in the prose, in record_values_agree and in the source line, and it caps confidence instead of unsaying the answer.
    stub(dohBody(1, ["172.66.147.243"]), dohBody(1, ["104.20.23.154"]), dohBody(1, ["172.66.147.243"]));
    const out: any = await handleDns({ name: "example.com", type: "A" });
    expect(out.has_record).toBe(true);
    expect(out.record_values_agree).toBe(false);
    expect(out.verdict).toBe("verified");
    expect(out.confidence).toBeLessThanOrEqual(0.9);
    expect(out.confidence).toBeLessThan(1.0);
    const answer = String(out.answer);
    expect(answer).toContain("their record values differ");
    expect(answer).toContain("each resolver's own values are listed below");
    expect(answer).not.toContain("the record values they returned match");
    expect(String(out.summary)).toContain("values differ");
  });

  it("keeps verified and the matching wording when the values do agree", async () => {
    stub(dohBody(1, ["172.66.147.243"]), dohBody(1, ["172.66.147.243"]), dohBody(1, ["172.66.147.243"]));
    const out: any = await handleDns({ name: "example.com", type: "A" });
    expect(out.record_values_agree).toBe(true);
    expect(out.verdict).toBe("verified");
    expect(out.confidence).toBe(1.0);
    const answer = String(out.answer);
    expect(answer).toContain("the record values they returned match");
    expect(answer).not.toContain("their record values differ");
  });

  it("says a single resolver is not a comparison rather than claiming agreement", async () => {
    stub(dohBody(1, ["172.66.147.243"]), "ERR", "ERR");
    const out: any = await handleDns({ name: "example.com", type: "A" });
    expect(out.record_values_agree).toBeNull();
    const answer = String(out.answer);
    expect(answer).toContain("a single resolver answered, so no cross-resolver comparison was made");
    expect(answer).not.toContain("agree on existence");
  });
});
