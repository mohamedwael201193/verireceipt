// SECURITY_REVIEW_GENERAL: the three payload shapes the judge actually sent, replayed against
// the real OSV answers measured on 2026-12-07T05:34Z (refusals-exact-payloads artifact).
// These pin the parser's behaviour on the SHAPE, not a score: no payload here is claimed to
// have scored anything.
import { describe, expect, it, vi, afterEach } from "vitest";
import { parseSecurityTarget, parsePackageAdvisories, handlePackageSecurity } from "../src/handlers/packageSecurity";
import { getReceiptEvidence } from "../src/core/storage";
afterEach(() => { vi.unstubAllGlobals(); });

describe("SECURITY_REVIEW target shapes", () => {
  it("RubyGems:rack@3.2.5 is a RubyGems package target, not an uncovered ecosystem", () => {
    expect(parseSecurityTarget("RubyGems:rack@3.2.5")).toMatchObject({
      kind: "package", ecosystems: ["RubyGems"], name: "rack", version: "3.2.5",
    });
  });

  it.each([
    ["crates.io:anchor-lang@1.0.2", "crates.io", "anchor-lang", "1.0.2"],
    ["Go:github.com/gin-gonic/gin@1.9.1", "Go", "github.com/gin-gonic/gin", "1.9.1"],
    ["NuGet:Newtonsoft.Json@13.0.3", "NuGet", "Newtonsoft.Json", "13.0.3"],
    ["Maven:org.apache.logging.log4j:log4j-core@2.14.1", "Maven", "org.apache.logging.log4j:log4j-core", "2.14.1"],
    ["Packagist:monolog/monolog@2.9.1", "Packagist", "monolog/monolog", "2.9.1"],
  ])("%s parses to the %s ecosystem", (target, eco, name, version) => {
    expect(parseSecurityTarget(target)).toMatchObject({ kind: "package", ecosystems: [eco], name, version });
  });

  it("free text naming exactly one advisory id is an id lookup", () => {
    expect(parseSecurityTarget("Review anchor-lang 1.0.2 for GHSA-c6rc-8jpp-2fgc applicability")).toMatchObject({
      kind: "id", id: "GHSA-c6rc-8jpp-2fgc", shape: "ghsa",
    });
  });

  it("free text naming two advisory ids is refused rather than one being picked", () => {
    expect(() => parseSecurityTarget("compare GHSA-c6rc-8jpp-2fgc with CVE-2024-21533")).toThrowError(/more than one advisory id/);
  });

  it("the token-contract address stays a refusal: OSV does not index contract addresses", () => {
    expect(() => parseSecurityTarget("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 (WETH token contract) on Ethereum")).toThrowError(/target must be/);
  });
});

describe("OSV range interpretation across ecosystems", () => {
  const record = (ecosystem: string, type: string, introduced: string, fixed: string) => JSON.stringify({
    vulns: [{
      id: "GHSA-aaaa-bbbb-cccc", summary: "x", aliases: [],
      published: "2024-01-01T00:00:00Z", modified: "2024-01-02T00:00:00Z",
      affected: [{ package: { ecosystem, name: "rack" }, ranges: [{ type, events: [{ introduced }, { fixed }] }] }],
    }],
  });

  it("a GEM/ECOSYSTEM range on RubyGems interprets a dotted version locally", () => {
    const out = parsePackageAdvisories(record("RubyGems", "ECOSYSTEM", "0", "3.2.6"), "rack", "3.2.5", "RubyGems");
    expect(out).toHaveLength(1);
    expect(out[0].versionEvidence).toBe("locally confirmed version range");
  });

  it("a version at the fixed bound is outside the range and the record is refused, never counted", () => {
    expect(() => parsePackageAdvisories(record("RubyGems", "ECOSYSTEM", "0", "3.2.5"), "rack", "3.2.6", "RubyGems"))
      .toThrowError(/does not explicitly cover/);
  });

  it("a SEMVER range on an ecosystem that does not use it stays an OSV-only match, never a local verdict", () => {
    const out = parsePackageAdvisories(record("RubyGems", "SEMVER", "0", "3.2.6"), "rack", "3.2.5", "RubyGems");
    expect(out).toHaveLength(1);
    expect(out[0].versionEvidence).toContain("unavailable");
  });
});

describe("a covered ecosystem whose source does not answer is a limitation, never a 5xx", () => {
  it.each([
    "RubyGems:rack@3.2.5",
    "crates.io:anchor-lang@1.0.2",
    "Go:github.com/gin-gonic/gin@v1.9.1",
    "NuGet:Newtonsoft.Json@13.0.3",
    "Maven:org.apache.logging.log4j:log4j-core@2.14.1",
    "Packagist:monolog/monolog@2.9.1",
    "Review anchor-lang 1.0.2 for GHSA-c6rc-8jpp-2fgc applicability",
  ])("%s answers 200 with a stored limitation when OSV throws", async (target) => {
    vi.stubGlobal("fetch", () => { throw new Error("OSV down"); });
    const out: any = await handlePackageSecurity({ target });
    expect(out).toMatchObject({ measured: false, reason_code: "ADVISORY_SOURCE_UNAVAILABLE", vulnerability_count: null, verdict: "unverified", receipt_stored: true });
    // Evidence of the attempt must be retrievable: this path is not a request that could not be read.
    const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
    const ev = JSON.parse(Buffer.from(stored.evidence!).toString());
    expect(ev).toMatchObject({ reason_code: "ADVISORY_SOURCE_UNAVAILABLE", fetched_at: null, measured: false, vulnerability_count: null });
    expect(ev.attempted_source).toContain("OSV");
    expect(ev.scope).toContain("not evidence of security");
    expect(ev.scope).not.toContain("could not be read");
    // The limitation must not claim the ecosystem is uncovered: it is covered, the source failed.
    const prose = `${out.answer} ${out.reason ?? ""}`.toLowerCase();
    expect(prose).not.toContain("not covered");
    expect(prose).toContain("did not answer");
    expect(prose).toContain("not evidence of security");
  });

  it("an ecosystem that is genuinely uncovered still says so", async () => {
    vi.stubGlobal("fetch", () => { throw new Error("must not be called"); });
    const out: any = await handlePackageSecurity({ target: "conan:zlib@1.2.13" });
    expect(out.reason_code).toBe("ECOSYSTEM_NOT_COVERED");
    expect(`${out.answer} ${out.reason ?? ""}`.toLowerCase()).toContain("not covered");
  });
});

describe("version forms the interpreter cannot parse are disclosed, never thrown", () => {
  const semverRecord = JSON.stringify({
    vulns: [{
      id: "GHSA-aaaa-bbbb-cccc", summary: "x", aliases: [],
      published: "2024-01-01T00:00:00Z", modified: "2024-01-02T00:00:00Z",
      affected: [{ package: { ecosystem: "Go", name: "github.com/gin-gonic/gin" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.9.2" }] }] }],
    }],
  });

  it("v1.9.1 against a SEMVER range is locally confirmed: the leading v is semver, not a qualifier", () => {
    const out = parsePackageAdvisories(semverRecord, "github.com/gin-gonic/gin", "v1.9.1", "Go");
    expect(out).toHaveLength(1);
    expect(out[0].versionEvidence).toBe("locally confirmed version range");
  });

  it.each([
    ["crates.io", "anchor-lang", "1.0.0-beta.1"],
    ["NuGet", "Newtonsoft.Json", "13.0.3-beta"],
  ])("a prerelease %s version %s is disclosed as an OSV-only match and does not throw", (eco, name, version) => {
    const body = JSON.stringify({
      vulns: [{
        id: "GHSA-aaaa-bbbb-cccc", summary: "x", aliases: [],
        published: "2024-01-01T00:00:00Z", modified: "2024-01-02T00:00:00Z",
        affected: [{ package: { ecosystem: eco, name }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "99.0.0" }] }] }],
      }],
    });
    const out = parsePackageAdvisories(body, name, version, eco as any);
    expect(out).toHaveLength(1);
    expect(out[0].versionEvidence).toContain("unavailable");
  });
});

describe("NuGet ranges are ECOSYSTEM in OSV, measured on Microsoft.AspNetCore.Http 2.1.0", () => {
  it("a NuGet ECOSYSTEM range interprets a dotted version locally", () => {
    const body = JSON.stringify({
      vulns: [{
        id: "GHSA-aaaa-bbbb-cccc", summary: "x", aliases: [],
        published: "2024-01-01T00:00:00Z", modified: "2024-01-02T00:00:00Z",
        affected: [{ package: { ecosystem: "NuGet", name: "Microsoft.AspNetCore.Http" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2.1.1" }] }] }],
      }],
    });
    const out = parsePackageAdvisories(body, "Microsoft.AspNetCore.Http", "2.1.0", "NuGet");
    expect(out).toHaveLength(1);
    expect(out[0].versionEvidence).toBe("locally confirmed version range");
  });
});
