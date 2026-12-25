import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/triage-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); resetCveTransportForTests(); });
import { handleVulnTriage, resetCveTransportForTests } from "../src/handlers/cveLookup";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/cve", name), "utf8");
const nvd = fixture("cve-log4j-nvd.json");
const mitre = fixture("cve-log4j-mitre.json");
function sources(a: string | null, b: string | null): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const raw = String(url).includes("nist.gov") ? a : b;
    if (raw === null) throw new Error("test source outage");
    return new Response(raw, { status: 200 });
  });
}
const unmeasuredSentence = (reason: string) => `No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`;
describe("VULNERABILITY_TRIAGE_GENERAL", () => {
  it("validates before fetching", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect((await handleVulnTriage({})).answer).toBe(unmeasuredSentence("no cve_id was supplied, so no CVE was looked up; send one identifier such as CVE-2021-44228"));
    expect((await handleVulnTriage({ cve_id: "foo" })).answer).toBe(unmeasuredSentence("the value supplied for cve_id holds no CVE identifier of the form CVE-YYYY-NNNN, so no CVE was looked up"));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("serves the NVD primary CVSS v3.1 base score, agreeing with the published record", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    sources(nvd, mitre);
    const result = await handleVulnTriage({ cve_id: "cve-2021-44228" });
    expect((result.receipt as { intent: string }).intent).toBe("VULNERABILITY_TRIAGE_GENERAL");
    expect(result.cvss_base_score).toBe(10);
    expect(result.cvss_version).toBe("3.1");
    expect(result.confidence).toBe(1);
    expect(String(result.answer)).toContain("not an EPSS probability");
    expect(String(result.answer)).toContain("not endorsed or certified by the NVD");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const body = JSON.parse(stored.evidence.toString("utf8"));
    expect(body.contract_note).toContain("not an EPSS probability");
  });
  it("serves a v3.0 assessment, named as v3.0, when the record carries no v3.1", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const v30 = JSON.parse(nvd);
    v30.vulnerabilities[0].cve.metrics.cvssMetricV30 = v30.vulnerabilities[0].cve.metrics.cvssMetricV31;
    delete v30.vulnerabilities[0].cve.metrics.cvssMetricV31;
    v30.vulnerabilities[0].cve.metrics.cvssMetricV30[0].cvssData.version = "3.0";
    v30.vulnerabilities[0].cve.metrics.cvssMetricV30[0].cvssData.vectorString = "CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H";
    sources(JSON.stringify(v30), null);
    // v3.0 and v3.1 share the same base metrics and scale, so a v3.0 base score is a v3 base score and is
    // served; the version is named rather than implied. v2 and v4 stay refused.
    const v30Result = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(v30Result.cvss_base_score).toBe(10);
    expect(v30Result.cvss_version).toBe("3.0");
    expect(String(v30Result.answer)).toContain("CVSS v3.0 base score");
  });
  it("serves the NVD value at 0.9 when published v3.1 assessments agree within tolerance", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const edited = JSON.parse(mitre);
    edited.containers.adp[1].metrics[0].cvssV3_1.baseScore = 9.8; // within the 0.3 refusal band of NVD's 10.0
    sources(nvd, JSON.stringify(edited));
    const result = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(result.cvss_base_score).toBe(10); // NVD primary wins within the agreement band
    expect(result.confidence).toBe(0.9);     // near-agreement is not exact agreement
    expect(String(result.answer)).toContain("nvd@nist.gov");
  });
  it("refuses to average disagreeing published v3.1 assessments", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const edited = JSON.parse(mitre);
    edited.containers.adp[1].metrics[0].cvssV3_1.baseScore = 9.0;
    sources(nvd, JSON.stringify(edited));
    expect((await handleVulnTriage({ cve_id: "CVE-2021-44228" })).reason_code).toBe("CVE_ASSESSMENTS_DISAGREE");
  });
  it("a rejected source record can never be outbid by a published score", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const rejected = JSON.parse(mitre); rejected.cveMetadata.state = "REJECTED";
    sources(nvd, JSON.stringify(rejected));
    expect((await handleVulnTriage({ cve_id: "CVE-2021-44228" })).answer).toBe(unmeasuredSentence("a matching source marks CVE-2021-44228 rejected, so no score is claimed for it"));
  });
  it("with NVD disabled by policy, the published record serves at 0.9 and names the policy", async () => {
    sources(nvd, mitre); // CVE_NVD_ENABLED unset: NVD leg is skipped before any request
    const result = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    expect(result.cvss_base_score).toBe(10);
    expect(result.confidence).toBe(0.9);
    expect(String(result.answer)).toContain("coverage is degraded");
    expect(String(result.answer)).toContain("NVD access is disabled by source policy");
  });
  it("GET /v1/vulnerability-triage is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/vulnerability-triage" })).toBe(true);
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    sources(nvd, mitre);
    const res = await app.inject({ method: "GET", url: "/v1/vulnerability-triage?cve_id=CVE-2021-44228" });
    expect(res.statusCode).toBe(200);
    expect(res.json().cvss_base_score).toBe(10);
    await app.close();
  });
});
it('triage ten-minute cache preserves source time/receipt and separates enabled policy',async()=>{vi.useFakeTimers();resetCveTransportForTests();try{vi.stubEnv('CVE_NVD_ENABLED','false');const f=vi.fn(async()=>new Response(mitre));vi.stubGlobal('fetch',f);const a=await handleVulnTriage({cve_id:'CVE-2021-44228'});await vi.advanceTimersByTimeAsync(599999);const b=await handleVulnTriage({cve_id:'cve-2021-44228'});expect(f).toHaveBeenCalledTimes(3);expect(b.receipt).toEqual(a.receipt);expect(b.as_of).toBe(a.as_of);expect(b.observation_cached).toBe(true);expect(b.answer).toContain('not a new source check');await vi.advanceTimersByTimeAsync(1);const c=await handleVulnTriage({cve_id:'CVE-2021-44228'});const urls=()=>f.mock.calls.map(x=>String(x[0]));const hits=(n:string)=>urls().filter(u=>u.includes(n)).length;// The TEN-MINUTE observation cache expired, so this is a new observation - but the CVE RECORD is held for hours by
// the record cache on purpose (a burst of asks re-read every source, and every re-read was another chance to land on
// the NVD gate or a slow MITRE read). So the signals re-read and the record does not: 2 + 2 + 1, not 6.
expect(c.observation_cached).toBe(false);expect(f).toHaveBeenCalledTimes(5);expect(hits('known_exploited_vulnerabilities.json')).toBe(2);expect(hits('api.first.org/data/v1/epss')).toBe(2);expect(hits('cveawg.mitre.org/api/cve')).toBe(1);// AND THE AGE IS STATED RATHER THAN DENIED: the answer's own source line carries the record's fetch stamp beside the
// check time, which is what makes serving a cached record honest. This is the guarantee the count of 6 was standing in for.
const stamp=(r:Record<string,unknown>,k:'fetched'|'checked')=>String(r.source).match(new RegExp(k==='fetched'?'source fetched ([0-9T:.\\-Z]+)':'checked ([0-9T:.\\-Z]+)'))?.[1];// THE STAMP MUST BE THE RECORD'S OWN READ, NOT A RELABEL OF WHEN WE SERVED IT. Ordering alone is not the guarantee:
// a stale record relabelled one millisecond before the check would pass an ordering test. So the fetch stamp on ask 3
// must EQUAL the fetch stamp on ask 1 - the same record, not a fresh one - and it must NOT equal ask 3's own check
// stamp, which is what a relabel would produce. The check stamp must meanwhile move.
expect(stamp(a,'fetched')).toBeTruthy();expect(stamp(c,'fetched')).toBeTruthy();expect(stamp(c,'fetched')).toBe(stamp(a,'fetched'));expect(stamp(c,'fetched')).not.toBe(stamp(c,'checked'));expect(stamp(c,'checked')).not.toBe(stamp(a,'checked'));expect(Date.parse(String(stamp(c,'checked')))).toBeGreaterThan(Date.parse(String(stamp(c,'fetched'))));vi.stubEnv('CVE_NVD_ENABLED','true');await handleVulnTriage({cve_id:'CVE-2021-44228'});expect(f.mock.calls.length).toBeGreaterThan(5);}finally{vi.useRealTimers();}});
it('triage cache recomputes after stored receipt evidence is pruned',async()=>{sources(nvd,mitre);const a=await handleVulnTriage({cve_id:'CVE-2021-44228'});const {getDb}=await import('../src/core/db');getDb().prepare('UPDATE miner_receipts SET evidence_gzip=NULL,evidence_bytes=0 WHERE receipt_id=?').run((a.receipt as any).receipt_id);expect((await getReceiptEvidence((a.receipt as any).receipt_id)).evidence).toBeNull();const b=await handleVulnTriage({cve_id:'CVE-2021-44228'});expect(b.observation_cached).toBe(false);expect((b.receipt as any).receipt_id).not.toBe((a.receipt as any).receipt_id);expect((await getReceiptEvidence((b.receipt as any).receipt_id)).evidence?.length).toBeGreaterThan(0);});
