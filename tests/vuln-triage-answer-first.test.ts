import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/triage-shape-answer-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); resetCveTransportForTests(); vi.useRealTimers(); });
import { handleVulnTriage, resetCveTransportForTests } from "../src/handlers/cveLookup";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/cve", name), "utf8");
function sources(): void {
  const nvd = fixture("cve-log4j-nvd.json"), mitre = fixture("cve-log4j-mitre.json");
  vi.stubGlobal("fetch", async (url: string) =>
    new Response(String(url).includes("nist.gov") ? nvd : mitre, { status: 200 }));
}
describe("VULNERABILITY_TRIAGE answers the answer first", () => {
  it("opens with the score and the signals, and keeps every fact it asserted before", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    sources();
    const r = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    const ans = String(r.answer);
    // The answer is the first sentence, in the intent's own terms.
    expect(ans).toMatch(/^CVE-2021-44228: CVSS v3\.1 base score 10\/10 \(CRITICAL\), /);
    expect(ans).toContain("CISA KEV status unavailable");
    expect(ans).toContain("EPSS unavailable");
    expect(ans).toContain("derived priority ");
    // The facts survive the cut: the served fields are still stated.
    expect(r.cvss_base_score).toBe(10);
    expect(ans).toContain(String(r.priority));
    expect(ans).toContain("Assessments: ");
    expect(ans).toContain("not an EPSS probability");
    expect(ans).toContain("not endorsed or certified by the NVD");
    // Methodology prose that is not evidence of the answer is gone.
    expect(ans).not.toContain("critical if CISA KEV-listed");
    expect(ans).not.toContain("Not an environment-specific risk assessment");
    expect(ans).not.toContain("Vector: ");
    // Short: the previous body ran 895 characters, and this is the shape pass.
    expect(ans.length).toBeLessThan(600);
  });
  it("states the EPSS value with its percentile and date, and the KEV status word, when the signals are served", async () => {
    // The assertions above pin the branch where the signals are missing. This is the
    // branch where they are served, and it asserts the value and the status word
    // themselves: "EPSS " and "CISA KEV" as bare substrings are satisfied by the caveat
    // sentence "not an EPSS probability" and by the label alone, so they would survive
    // both facts being dropped.
    vi.useFakeTimers();
    vi.setSystemTime("2026-11-26T03:27:00Z");
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    const mitre = fixture("cve-log4j-mitre.json");
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("mitre")) return new Response(mitre, { status: 200 });
      return new Response(fixture(u.includes("cisa") ? "../triage-signals/kev.json" : "../triage-signals/epss.json"), { status: 200 });
    });
    const r = await handleVulnTriage({ cve_id: "CVE-2021-44228" });
    const ans = String(r.answer);
    expect(r.kev_listed).toBe(true);
    expect(r.epss_probability).toBe(0.99999);
    expect(ans).toContain("CISA KEV listed");
    expect(ans).toContain("EPSS 0.99999 (percentile 1, 2026-11-25)");
    expect(ans).toContain(`derived priority ${String(r.priority)}`);
    expect(ans).toMatch(/^CVE-2021-44228: CVSS v3\.1 base score 10\/10 \(CRITICAL\)/);
  });
  it("says EPSS unavailable without an empty parenthetical when the signal is missing", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "true");
    sources();
    const ans = String((await handleVulnTriage({ cve_id: "CVE-2021-44228" })).answer);
    expect(ans).not.toContain("(percentile unavailable, unavailable)");
    expect(ans).toMatch(/EPSS (unavailable|[\d.]+ \(percentile )/);
  });
  it("still states a degraded single-source coverage and a disabled NVD policy", async () => {
    vi.stubEnv("CVE_NVD_ENABLED", "false");
    const mitre = fixture("cve-log4j-mitre.json");
    vi.stubGlobal("fetch", async () => new Response(mitre, { status: 200 }));
    const ans = String((await handleVulnTriage({ cve_id: "CVE-2021-44228" })).answer);
    expect(ans).toContain("coverage is degraded");
    expect(ans).toContain("NVD access is disabled by source policy");
    expect(ans).toMatch(/^CVE-2021-44228: CVSS v3\.1 base score /);
  });
});
