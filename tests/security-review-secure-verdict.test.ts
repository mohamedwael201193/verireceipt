// SECURITY_REVIEW_GENERAL: a clean OSV answer for a version the registry publishes is a measurement, not a refusal.
//
// OSV answers an empty list both for a package version with no advisory and for a package version it has never seen,
// so the empty list alone proves nothing. The registry is what separates the two: when it publishes the exact version,
// the zero is the database's answer about a real key and the field's own enum value "Secure" is available; when it does
// not, there is no key and the refusal stays. Before this change every clean package was answered 422
// NO_ADVISORY_COVERAGE, which the node scores as no answer at all - measured live on 2026-12-07: npm:left-pad@1.3.0,
// npm:is-number@7.0.0 and npm:chalk@5.3.0 all returned 422 while lodash@4.17.20 returned "Needs changes".
// Offline: the transport is a stub, no live call is made.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handlePackageSecurity } from "../src/handlers/packageSecurity";
import { getReceiptEvidence } from "../src/core/storage";

const emptyOsv = JSON.stringify({ vulns: [] });
const oneAdvisory = JSON.stringify({
  vulns: [{
    id: "GHSA-aaaa-bbbb-cccc", summary: "prototype pollution", aliases: ["CVE-2021-23337"],
    published: "2021-02-15T00:00:00Z", modified: "2021-03-01T00:00:00Z",
    affected: [{ package: { ecosystem: "npm", name: "lodash" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }],
  }],
});

type RegistryReply = { status: number; body?: string };
type Plan = {
  osv?: string | "throw" | ((ecosystem: string) => string);
  registry?: RegistryReply | ((url: string) => RegistryReply);
};
function stub(plan: Plan) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("api.osv.dev")) {
      if (plan.osv === "throw") throw new Error("synthetic OSV outage");
      const ecosystem = (() => { try { return String((JSON.parse(String(init?.body ?? "{}")) as any)?.package?.ecosystem ?? ""); } catch { return ""; } })();
      return new Response(typeof plan.osv === "function" ? plan.osv(ecosystem) : plan.osv ?? emptyOsv, { status: 200 });
    }
    if (u.includes("registry.npmjs.org") || u.includes("pypi.org") || u.includes("rubygems.org")) {
      const reply = typeof plan.registry === "function" ? plan.registry(u) : plan.registry ?? { status: 200 };
      return new Response(reply.body ?? "{}", { status: reply.status });
    }
    throw new Error("unexpected host " + u);
  });
  return calls;
}
/** What each registry actually answers for a version it publishes: the version itself, in the body. */
const npmPublishes = (version: string): RegistryReply => ({ status: 200, body: JSON.stringify({ name: "left-pad", version }) });
const pypiPublishes = (version: string): RegistryReply => ({ status: 200, body: JSON.stringify({ info: { name: "six", version } }) });
afterEach(() => vi.unstubAllGlobals());

describe("a clean package the registry publishes", () => {
  it("answers Secure with a count of zero and says what that is and is not", async () => {
    stub({ osv: emptyOsv, registry: npmPublishes("1.3.0") });
    const out = (await handlePackageSecurity({ target: "npm:left-pad@1.3.0" })) as Record<string, any>;
    expect(out.verdict).toBe("Secure");
    expect(out.vulnerability_count).toBe(0);
    expect(out.issues).toEqual([]);
    const answer = String(out.answer);
    expect(answer).toContain("no active known advisory record for npm left-pad@1.3.0");
    expect(answer).toContain("One database's record for this exact version");
    expect(answer).toContain("not a guarantee of safety");
    expect(answer).toContain("not a source-code audit");
    // The evidence says why the zero is a measurement: the key exists, so the empty answer is about it.
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.vulnerability_count).toBe(0);
    expect(ev.registry_confirms_version).toBe(true);
    expect(ev.advisories).toEqual([]);
    expect(String(ev.scope)).toContain("registry confirms this exact version is published");
  });

  it("still answers Needs changes when the version has an active advisory", async () => {
    stub({ osv: oneAdvisory, registry: npmPublishes("4.17.20") });
    const out = (await handlePackageSecurity({ target: "lodash@4.17.20" })) as Record<string, any>;
    expect(out.verdict).toBe("Needs changes");
    expect(out.vulnerability_count).toBe(1);
    expect(out.issues[0]).toContain("GHSA-aaaa-bbbb-cccc");
  });

  it("refuses, rather than claiming Secure, when OSV itself did not answer", async () => {
    // A different package from the first test on purpose: the OSV answer is cached per package version, and a cached
    // clean answer would hide the outage this test is about.
    stub({ osv: "throw", registry: npmPublishes("5.3.0") });
    await expect(handlePackageSecurity({ target: "npm:chalk@5.3.0" })).rejects.toMatchObject({ code: "OSV_UNAVAILABLE", status: 502 });
  });

  it("refuses, rather than claiming Secure, when the registry does not publish that exact version", async () => {
    // The boundary the parent asked for: "the database answered zero" is not "the database has no row". OSV answers an
    // empty list for a package it has never seen, so without a registry confirmation the zero is about nothing.
    stub({ osv: emptyOsv, registry: { status: 404 } });
    await expect(handlePackageSecurity({ target: "npm:not-a-real-package-xyz@1.0.0" })).rejects.toMatchObject({ code: "NO_ADVISORY_COVERAGE" });
  });
  // A version-less target resolves to a version nobody chose, so the answer and the receipt have to name the version and
  // the moment the registry said it was current. Without that the Secure verdict is about a version nobody can see, and a
  // measurement of a moving target reads like a claim about a fixed one.
  it("a version-less target names the version it resolved and when, in the answer and in the receipt", async () => {
    const calls = stub({
      osv: emptyOsv,
      registry: (u) => (u.endsWith("/latest") ? { status: 200, body: JSON.stringify({ version: "1.3.0" }) } : npmPublishes("1.3.0")),
    });
    const out = (await handlePackageSecurity({ target: "https://www.npmjs.com/package/left-pad" })) as Record<string, any>;
    expect(out.verdict).toBe("Secure");
    expect(out.vulnerability_count).toBe(0);
    expect(String(out.answer)).toContain("resolved the registry's current version 1.3.0 at");
    expect(calls[0]).toBe("https://registry.npmjs.org/left-pad/latest");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.version_resolution).toMatchObject({ resolved_from: "registry_latest", ecosystem: "npm", version: "1.3.0" });
    expect(String(ev.version_resolution.resolved_at)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
    expect(ev.version_resolution.registry_url).toBe("https://registry.npmjs.org/left-pad/latest");
    expect(ev.request.version).toBe("1.3.0");
    expect(ev.registry_confirms_version).toBe(true);
    expect(String(ev.scope)).toContain("the version was resolved from the registry's current version at");
  });

  // A status code is not the fact. PyPI answers 200 for a version string it does not publish and hands back its nearest
  // published version instead: pypi.org/pypi/six/1.16.0.0/json answers 200 with info.version 1.16.0. Reading only the
  // status there would put "Secure" and "registry_confirms_version true" on a version that does not exist, which is
  // worse than the refusal this change replaced. So the version in the body has to be the version that was asked for.
  it("refuses when PyPI answers 200 for a version it does not publish", async () => {
    const calls = stub({ osv: emptyOsv, registry: pypiPublishes("1.16.0") });
    await expect(handlePackageSecurity({ target: "PyPI:six@1.16.0.0" })).rejects.toMatchObject({ code: "NO_ADVISORY_COVERAGE" });
    // The registry was asked, and asked for the version the caller sent, not a version of our own choosing.
    expect(calls.some((u) => u === "https://pypi.org/pypi/six/1.16.0.0/json")).toBe(true);
  });

  it("refuses when the npm registry's own body names a different version than the one asked for", async () => {
    stub({ osv: emptyOsv, registry: npmPublishes("1.2.9") });
    await expect(handlePackageSecurity({ target: "npm:left-pad@1.3.0" })).rejects.toMatchObject({ code: "NO_ADVISORY_COVERAGE" });
  });

  // A bare name is queried in more than one ecosystem. The receipt has to name the ecosystem that confirmed and carry
  // that ecosystem's own OSV answer, not the answer of whichever candidate happened to be queried last.
  it("names the ecosystem that confirmed, and keeps that ecosystem's own OSV body", async () => {
    // npm answers first in the candidate order and is the ecosystem that confirms here, so npm's own OSV answer is the
    // one the receipt has to carry - even though PyPI is queried after it.
    stub({
      osv: (ecosystem) => JSON.stringify({ vulns: [], answered_for: ecosystem }),
      registry: (u) => (u.includes("registry.npmjs.org") ? npmPublishes("1.16.0") : { status: 404 }),
    });
    const out = (await handlePackageSecurity({ target: "six@1.16.0" })) as Record<string, any>;
    expect(out.verdict).toBe("Secure");
    expect(out.ecosystem).toBe("npm");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.request.package.ecosystem).toBe("npm");
    expect(String(ev.source_raw_body)).toContain('"answered_for":"npm"');
  });
});
