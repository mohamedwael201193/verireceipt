// SECURITY_REVIEW_GENERAL: a bare domain and a bare package name are shapes callers actually send, and neither is a
// malformed target. The domain is answered with a named limitation (this intent reviews advisories, not websites); the
// bare name is a package with no version, and the existing version-less path resolves the registry's current version
// and discloses that it did. Offline: the transport is a stub, no live call is made.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handlePackageSecurity, parseSecurityTarget } from "../src/handlers/packageSecurity";

const emptyOsv = JSON.stringify({ vulns: [] });
function stub(plan: { osv?: string; registry?: { status: number; body?: string } }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("api.osv.dev")) return new Response(plan.osv ?? emptyOsv, { status: 200 });
    if (u.includes("registry.npmjs.org") || u.includes("pypi.org")) return new Response(plan.registry?.body ?? "{}", { status: plan.registry?.status ?? 200 });
    throw new Error("unexpected host " + u);
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe("bare shapes", () => {
  it("a bare domain is recognised and answered with a named limitation, not a wrong-shape message", async () => {
    const calls = stub({});
    const out = (await handlePackageSecurity({ target: "example.com" })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("DOMAIN_NOT_A_REVIEW_TARGET");
    expect(out.vulnerability_count).toBeNull();
    expect(out.receipt_stored).toBe(false);
    expect(String(out.answer)).toContain("a bare domain names a website");
    expect(String(out.answer)).toContain("name@x.y.z");
    expect(calls).toEqual([]);
  });
  it("a bare package name is a package with no version and resolves the registry current version", async () => {
    stub({ osv: emptyOsv, registry: { status: 200, body: JSON.stringify({ name: "left-pad", version: "1.3.0" }) } });
    const out = (await handlePackageSecurity({ target: "left-pad" })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe("Secure");
    expect(String(out.answer)).toContain("resolved the registry's current version 1.3.0");
    expect(String(out.target)).toBe("left-pad@1.3.0");
  });
  it("a bare name the registry does not publish keeps the disclosed limitation", async () => {
    stub({ osv: emptyOsv, registry: { status: 404 } });
    const out = (await handlePackageSecurity({ target: "not-a-real-package-name" })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("ECOSYSTEM_NOT_COVERED");
    expect(out.vulnerability_count).toBeNull();
  });
  it("a prefixed name with no version is the same version-less shape, npm: and pip:", async () => {
    expect(parseSecurityTarget("npm:left-pad")).toMatchObject({ kind: "package", ecosystems: ["npm"], name: "left-pad", version: "", shape: "npm" });
    expect(parseSecurityTarget("npm:@scope/pkg")).toMatchObject({ kind: "package", ecosystems: ["npm"], name: "@scope/pkg", version: "" });
    expect(parseSecurityTarget("pip:requests")).toMatchObject({ kind: "package", ecosystems: ["PyPI"], name: "requests", version: "", shape: "pypi" });
    expect(parseSecurityTarget("PyPI:requests")).toMatchObject({ kind: "package", ecosystems: ["PyPI"], name: "requests", version: "" });
    stub({ osv: emptyOsv, registry: { status: 200, body: JSON.stringify({ name: "left-pad", version: "1.3.0" }) } });
    const out = (await handlePackageSecurity({ target: "npm:left-pad" })) as Record<string, any>;
    expect(String(out.target)).toBe("left-pad@1.3.0");
    expect(String(out.answer)).toContain("resolved the registry's current version 1.3.0");
  });
  it("a prefixed name that is not a valid name is still refused, not resolved", () => {
    expect(() => parseSecurityTarget("npm:Not A Name")).toThrow();
    expect(() => parseSecurityTarget("npm:")).toThrow();
    expect(() => parseSecurityTarget("pip:Bad Name!")).toThrow();
  });
  it("a version-less PyPI name resolves info.version and names it, the same pin as npm", async () => {
    stub({ osv: emptyOsv, registry: { status: 200, body: JSON.stringify({ info: { version: "2.31.0" } }) } });
    const out = (await handlePackageSecurity({ target: "pip:requests" })) as Record<string, any>;
    expect(String(out.target)).toBe("requests@2.31.0");
    expect(String(out.answer)).toContain("resolved the registry's current version 2.31.0");
    expect(out.vulnerability_count).toBe(0);
  });
  it("a PyPI body whose current version is not x.y.z is a named limitation, never a guessed version", async () => {
    stub({ osv: emptyOsv, registry: { status: 200, body: JSON.stringify({ info: { version: "2024.1" } }) } });
    // The version cannot be pinned to x.y.z, so the lookup refuses and says why rather than
    // querying OSV with a version the registry never called current.
    await expect(handlePackageSecurity({ target: "pip:requests" })).rejects.toThrow(/registry does not confirm/);
    await expect(handlePackageSecurity({ target: "pip:requests" })).rejects.not.toThrow(/2024\.1/);
  });
  it("parses the shapes without inventing a version", () => {
    expect(parseSecurityTarget("example.com")).toMatchObject({ kind: "unsupported", shape: "domain" });
    expect(parseSecurityTarget("sub.example.co.uk")).toMatchObject({ kind: "unsupported", shape: "domain" });
    expect(parseSecurityTarget("left-pad")).toMatchObject({ kind: "package", name: "left-pad", version: "" });
    expect(parseSecurityTarget("@scope/pkg")).toMatchObject({ kind: "package", name: "@scope/pkg", version: "" });
    expect(parseSecurityTarget("https://example.com")).toMatchObject({ kind: "unsupported", shape: "url" });
  });
});
