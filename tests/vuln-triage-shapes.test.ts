import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/triage-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const mode = vi.hoisted(() => ({ saveFails: false, signalsThrow: false }));
vi.mock("../src/core/storage", async (orig) => {
  const real: any = await orig();
  return { ...real, saveReceipt: async (...a: any[]) => { if (mode.saveFails) throw new Error("disk full"); return real.saveReceipt(...a); } };
});
vi.mock("../src/handlers/triageSignals", async (orig) => {
  const real: any = await orig();
  return { ...real, triageSignals: (id: string) => { if (mode.signalsThrow) throw new Error("signals exploded"); return real.triageSignals(id); } };
});
import { handleVulnTriage, extractCveIds, resetCveTransportForTests } from "../src/handlers/cveLookup";
afterEach(() => { mode.saveFails = false; mode.signalsThrow = false; vi.unstubAllEnvs(); vi.unstubAllGlobals(); resetCveTransportForTests(); });
const fixture = (n: string) => readFileSync(join(__dirname, "fixtures/cve", n), "utf8");
const nvd = fixture("cve-log4j-nvd.json");
const mitre = fixture("cve-log4j-mitre.json");
const sources = () => vi.stubGlobal("fetch", async (url: string) => new Response(String(url).includes("nist.gov") ? nvd : String(url).includes("mitre.org") ? mitre : "", { status: String(url).includes("nist.gov") || String(url).includes("mitre.org") ? 200 : 404 }));
const sentence = (reason: string) => `No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { cvss_base_score: null, severity: null, kev_listed: null, epss_probability: null, priority: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false };

describe("VULNERABILITY_TRIAGE answers the shapes callers send", () => {
  it.each(["CVE-2021-44228", "cve-2021-44228", " CVE-2021-44228 ", "CVE 2021 44228", "CVE_2021_44228", "CVE\u20112021\u201144228", "CVE\u2013 2021 \u2013 44228", "2021-44228", "2021 44228", "Is CVE-2021-44228 (Log4Shell) critical?"])("reads %j as CVE-2021-44228 and measures it", async (shape) => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    sources();
    const out = await handleVulnTriage(shape.startsWith("Is ") ? { query: shape } : { cve_id: shape });
    expect(out.cve_id).toBe("CVE-2021-44228");
    expect(out.cvss_base_score).toBe(10);
    expect(String(out.answer).startsWith("CVE-2021-44228: CVSS v3.1 base score 10/10 (CRITICAL), ")).toBe(true);
    expect(out.verdict).toBe("verified");
  });
  it("a declared cve_id that holds no CVE is not replaced by another one in the query text", async () => {
    sources();
    const out = await handleVulnTriage({ cve_id: "bad", query: "triage CVE-2021-44228" });
    expect(out.answer).toBe(sentence("the value supplied for cve_id holds no CVE identifier of the form CVE-YYYY-NNNN, so no CVE was looked up"));
    expect(out).toMatchObject({ ...NOTHING, cve_id: null, reason_code: "UNREADABLE_CVE" });
  });
  it("a wrong-length CVE is answered unmeasured, never extended or trimmed", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handleVulnTriage({ cve_id: "CVE-2021-123" });
    expect(out.answer).toBe(sentence("the value supplied for cve_id holds no CVE identifier of the form CVE-YYYY-NNNN, so no CVE was looked up"));
    expect(f).not.toHaveBeenCalled();
  });
  it("two different CVEs are not collapsed into one score", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handleVulnTriage({ query: "compare CVE-2021-44228 and cve-2014-0160" });
    expect(out.answer).toBe(sentence("the request names 2 different CVE identifiers (CVE-2021-44228, CVE-2014-0160); no single score was measured, send exactly one"));
    expect(out).toMatchObject({ ...NOTHING, cve_id: null, reason_code: "MULTIPLE_CVE" });
    expect(f).not.toHaveBeenCalled();
    expect(extractCveIds("CVE-2021-44228, CVE 2021 44228")).toEqual(["CVE-2021-44228"]);
  });
  it("no input at all answers 200 unmeasured", async () => {
    const out = await handleVulnTriage({});
    expect(out.answer).toBe(sentence("no cve_id was supplied, so no CVE was looked up; send one identifier such as CVE-2021-44228"));
    expect(out).toMatchObject({ ...NOTHING, cve_id: null, reason_code: "MISSING_CVE" });
  });
  it("all sources down answers 200 unmeasured naming the CVE", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("outage"); });
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    // An outage says so, and does not borrow the absence claim: the source did not answer.
    expect(out.answer).toBe(sentence("the CVE record source did not answer for CVE-2021-44228, so no score was measured; that is an outage at the source, not a statement that the record does not exist"));
    expect(out).toMatchObject({ ...NOTHING, cve_id: "CVE-2021-44228", reason_code: "CVE_SOURCES_DOWN" });
  });
  it("a CVE with no v3 score at all answers 200 unmeasured", async () => {
    const edited = JSON.parse(mitre);
    for (const c of [edited.containers.cna, ...edited.containers.adp]) for (const m of c.metrics ?? []) delete m.cvssV3_1;
    vi.stubGlobal("fetch", async (url: string) => String(url).includes("mitre.org") ? new Response(JSON.stringify(edited)) : new Response("", { status: 404 }));
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(out.answer).toBe(sentence("no published CVSS v3 base score was found for CVE-2021-44228; v2 and v4 scores are not substituted"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "NO_CVSS_V3" });
  });
  it("a rejected record answers 200 unmeasured", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const rejected = JSON.parse(mitre); rejected.cveMetadata.state = "REJECTED";
    vi.stubGlobal("fetch", async (url: string) => new Response(String(url).includes("nist.gov") ? nvd : JSON.stringify(rejected)));
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(out.answer).toBe(sentence("a matching source marks CVE-2021-44228 rejected, so no score is claimed for it"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "CVE_REJECTED" });
  });
  it("disagreeing v3.1 scores answer 200 unmeasured and are not averaged", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const edited = JSON.parse(mitre); edited.containers.adp[1].metrics[0].cvssV3_1.baseScore = 9.0;
    vi.stubGlobal("fetch", async (url: string) => new Response(String(url).includes("nist.gov") ? nvd : JSON.stringify(edited)));
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(out.answer).toBe(sentence("published CVSS v3.1 assessments disagree for CVE-2021-44228, so no score is claimed and they are not averaged"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "CVE_ASSESSMENTS_DISAGREE" });
  });
  it("a receipt that cannot be stored answers 200 unmeasured", async () => {
    sources(); mode.saveFails = true;
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(out.answer).toBe(sentence("the published assessment for CVE-2021-44228 could not be evidenced because the receipt could not be stored, so no score is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });
  it("an unexpected internal failure answers 200 unmeasured, never a 5xx", async () => {
    sources(); mode.signalsThrow = true; const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(out.answer).toBe(sentence("the triage read could not be completed, so no score was measured"));
    expect(out).toMatchObject({ ...NOTHING, cve_id: "CVE-2021-44228", reason_code: "TRIAGE_UNAVAILABLE" });
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])))).toContainEqual({ event: "vuln_triage_unavailable", code: "unexpected" });
  });
  it.each([
    ["CVE-2021-44228 and 2021-1234", "MULTIPLE"],
    ["CVE-2021-44228 and CVE-2021-1234", "MULTIPLE"],
    ["CVE-2021-44228-5", "UNREADABLE"],
    ["CVE202144228", "UNREADABLE"],
    ["CVE2021-44228", "UNREADABLE"],
    ["CVE-2021-44228abc", "UNREADABLE"],
    ["2021-44228-5", "UNREADABLE"],
  ])("%s is never read as a different or shorter CVE", async (text, kind) => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handleVulnTriage({ cve_id: text });
    expect(out.reason_code).toBe(kind === "MULTIPLE" ? "MULTIPLE_CVE" : "UNREADABLE_CVE");
    expect(out.measured).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
  it("separators between CVE, year and number are still read, and a bare year-number counts once", () => {
    expect(extractCveIds("cve 2021 44228")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("CVE\u20112021\u201144228.")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("2021-44228")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("CVE-2021-44228 (2021-44228)")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("CVE-2021-44228 and 2021-1234")).toEqual(["CVE-2021-44228", "CVE-2021-1234"]);
  });
  it("a bare year-number counts only when the year could be a CVE year (1999 to next year)", () => {
    expect(extractCveIds("CVE-2021-44228 seen 2026-1205")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("CVE-2021-44228 and 1998-1234")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("2021-44228")).toEqual(["CVE-2021-44228"]);
    expect(extractCveIds("CVE-2021-44228 and 2021-1205")).toEqual(["CVE-2021-44228", "CVE-2021-1205"]);
    expect(extractCveIds("CVE-2021-44228 and 2026-1305")).toEqual(["CVE-2021-44228", "CVE-2026-1305"]);
    expect(extractCveIds("CVE-2021-44228 and 2026-1234")).toEqual(["CVE-2021-44228", "CVE-2026-1234"]);
    expect(extractCveIds("CVE-2021-44228 and 1999-1234")).toEqual(["CVE-2021-44228", "CVE-1999-1234"]);
    expect(extractCveIds("CVE-2021-44228 and " + (new Date().getUTCFullYear() + 1) + "-1234")).toHaveLength(2);
    expect(extractCveIds("CVE-2021-44228 and " + (new Date().getUTCFullYear() + 2) + "-1234")).toHaveLength(1);
  });
});
