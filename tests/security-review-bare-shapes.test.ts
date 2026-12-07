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
    // The accepted-forms sentence must not read stale now that a prefixed name with no version resolves too.
    expect(String(out.answer)).toContain("npm:name or pip:name with no version, resolves the registry current version");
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
  it("a published package whose current version is not x.y.z says that, not that it is unpublished", async () => {
    // A name no other test in this file touches, so the latest lookup really runs instead of being
    // answered from the id cache another test filled.
    const calls = stub({ osv: emptyOsv, registry: { status: 200, body: JSON.stringify({ info: { version: "2024.1" } }) } });
    const out = (await handlePackageSecurity({ target: "pip:pytz" })) as Record<string, any>;
    expect(out.reason_code).toBe("CURRENT_VERSION_NOT_PINNABLE");
    expect(out.vulnerability_count).toBeNull();
    expect(out.measured).toBe(false);
    expect(String(out.answer)).toContain("is published in PyPI");
    expect(String(out.answer)).toContain("not a plain major.minor.patch release");
    expect(String(out.answer)).not.toContain("is not published in PyPI");
    expect(String(out.answer)).not.toContain("2024.1");
    // No advisory lookup ran at all.
    expect(calls.filter((u) => u.includes("api.osv.dev"))).toEqual([]);
  });
  it("a registry that cannot be read is reported as unreachable, not as an unpublished name", async () => {
    const calls = stub({ osv: emptyOsv, registry: { status: 503 } });
    const out = (await handlePackageSecurity({ target: "pip:num2words" })) as Record<string, any>;
    expect(out.reason_code).toBe("REGISTRY_UNREACHABLE");
    expect(out.vulnerability_count).toBeNull();
    expect(String(out.answer)).toContain("could not be read");
    expect(String(out.answer)).not.toContain("is not published in PyPI");
    expect(calls.filter((u) => u.includes("api.osv.dev"))).toEqual([]);
  });
  it("a name the registry does not know still says it is not published", async () => {
    stub({ osv: emptyOsv, registry: { status: 404 } });
    const out = (await handlePackageSecurity({ target: "pip:definitely-not-a-real-package-xyzzy" })) as Record<string, any>;
    expect(out.reason_code).toBe("ECOSYSTEM_NOT_COVERED");
    expect(String(out.answer)).toContain("is not published in PyPI");
  });
  it("parses the shapes without inventing a version", () => {
    expect(parseSecurityTarget("example.com")).toMatchObject({ kind: "unsupported", shape: "domain" });
    expect(parseSecurityTarget("sub.example.co.uk")).toMatchObject({ kind: "unsupported", shape: "domain" });
    expect(parseSecurityTarget("left-pad")).toMatchObject({ kind: "package", name: "left-pad", version: "" });
    expect(parseSecurityTarget("@scope/pkg")).toMatchObject({ kind: "package", name: "@scope/pkg", version: "" });
    expect(parseSecurityTarget("https://example.com")).toMatchObject({ kind: "unsupported", shape: "url" });
  });
});

it("a bare name where one registry published it unpinnable and another answered 404 is not called unpublished", async () => {
  // npm publishes 1.2.3-beta.4 as its current version; PyPI answers 404. The failure kept by position used to be
  // the last one, so this read answered "is not published in npm or PyPI", which is false. The answer now comes
  // from the strongest fact, not the last registry asked.
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("registry.npmjs.org")) return new Response(JSON.stringify({ name: "beta-pkg", version: "1.2.3-beta.4" }), { status: 200 });
    if (url.includes("pypi.org")) return new Response("{}", { status: 404 });
    if (url.includes("api.osv.dev")) throw new Error("no OSV call may run here");
    throw new Error("unexpected host " + url);
  });
  const out = (await handlePackageSecurity({ target: "beta-pkg" })) as Record<string, any>;
  expect(out.reason_code).toBe("CURRENT_VERSION_NOT_PINNABLE");
  expect(String(out.answer)).toContain("is published in npm");
  expect(String(out.answer)).not.toContain("PyPI");
  expect(String(out.answer)).not.toContain("1.2.3-beta.4");
  expect(String(out.answer)).not.toContain("is not published");
});
it("a 200 body with no version string is an unreadable body, not an unpublished name", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("registry.npmjs.org")) return new Response(JSON.stringify({ name: "odd-pkg" }), { status: 200 });
    if (url.includes("api.osv.dev")) throw new Error("no OSV call may run here");
    throw new Error("unexpected host " + url);
  });
  const out = (await handlePackageSecurity({ target: "odd-pkg" })) as Record<string, any>;
  expect(out.reason_code).toBe("REGISTRY_BODY_UNREADABLE");
  expect(String(out.answer)).toContain("carries no current version");
  expect(String(out.answer)).not.toContain("is not published");
});
