import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registrableDomain, brandSignals, registrationAgeDays, domainAgeSignal, structureReasons, resetUrlStructureForTests,
} from "../src/handlers/urlStructure";

afterEach(() => { resetUrlStructureForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function rdapBody(daysAgo: number): string {
  const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
  return JSON.stringify({ objectClassName: "domain", ldhName: "EXAMPLE.COM", events: [{ eventAction: "registration", eventDate: at }, { eventAction: "last changed", eventDate: at }] });
}

describe("registrableDomain", () => {
  it("returns the registrable domain, honouring two-label public suffixes", () => {
    expect(registrableDomain("example.com")).toBe("example.com");
    expect(registrableDomain("a.b.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("usecruce.xyz")).toBe("usecruce.xyz");
    expect(registrableDomain("foo.github.io")).toBe("github.io");
    expect(registrableDomain("apple-id-verify.vercel.app")).toBe("vercel.app");
  });
  it("returns null for an IP literal, a single label or an empty host", () => {
    expect(registrableDomain("127.0.0.1")).toBeNull();
    expect(registrableDomain("localhost")).toBeNull();
    expect(registrableDomain("")).toBeNull();
    expect(registrableDomain("[::1]")).toBeNull();
  });
});

describe("brandSignals", () => {
  it("fires on a brand token hyphen-joined to a second token", () => {
    expect(brandSignals("paypal-secure-login.com", "/")).toContain("brand_token_hyphenated");
    expect(brandSignals("my-apple-support.net", "/")).toContain("brand_token_hyphenated");
  });
  it("fires on a brand token in the label of a shared hosting or shortener domain", () => {
    expect(brandSignals("apple-id-verify.vercel.app", "/")).toContain("brand_token_on_shared_host");
    expect(brandSignals("netflix-billing.pages.dev", "/")).toContain("brand_token_on_shared_host");
  });
  it("fires on a money or identity token in the host labels, brand or not", () => {
    expect(brandSignals("secure-wallet.example.com", "/")).toEqual(["credential_token_in_url"]);
    expect(brandSignals("tax-refund-portal-2026-claim.top", "/verify-ssn")).toEqual(["credential_token_in_url"]);
    expect(brandSignals("claim-rewards.example.net", "/")).toEqual(["credential_token_in_url"]);
  });
  it("needs brand or shared-host context for login, signin and verify", () => {
    // Beside a brand the token is impersonation; alone it is an ordinary site.
    for (const host of ["paypal-secure-login.com", "whatsapp-web-verify-login.com", "apple.com.account-verify.example"]) {
      expect({ host, reasons: brandSignals(host, "/") }).toMatchObject({ host, reasons: expect.arrayContaining(["credential_token_in_url"]) });
    }
    // Shared hosting is context of its own, with or without a brand token.
    for (const host of ["verify-account.pages.dev", "login-account.vercel.app", "secure-login.netlify.app", "signin-app.web.app", "verify-account.github.io", "login-account.glitch.me"]) {
      expect({ host, reasons: brandSignals(host, "/") }).toEqual({ host, reasons: ["credential_token_in_url"] });
    }
    for (const host of ["login.gov", "login.salesforce.com", "login.microsoftonline.com", "verify.example.com", "sign-in.example.net", "sign_in.example.net", "signin.example.net", "log-in.example.net"]) {
      expect({ host, reasons: brandSignals(host, "/") }).toEqual({ host, reasons: [] });
    }
  });
  it("names a brand token in a domain the brand does not own as its own reason", () => {
    for (const host of ["paypal.evil.example", "apple.pie.example", "www.paypal.example.com", "apple-pie-recipes.com"]) {
      expect({ host, reasons: brandSignals(host, "/") }).toEqual({ host, reasons: expect.arrayContaining(["brand_token_in_host"]) });
      expect({ host, reasons: brandSignals(host, "/") }).not.toEqual({ host, reasons: expect.arrayContaining(["credential_token_in_url"]) });
    }
  });
  it("does not fire on a credential or money token in the path alone", () => {
    for (const [host, path] of [
      ["github.com", "/login"], ["gitlab.com", "/users/sign_in"], ["wikipedia.org", "/wiki/Login"],
      ["nodejs.org", "/api/verify.html"], ["openssl.org", "/docs/man3.0/man1/openssl-verify.html"],
      ["contoso.com", "/invoice/2026-12"], ["python.org", "/support/"], ["example.com", "/wallet/connect"],
    ] as const) {
      expect({ host, path, reasons: brandSignals(host, path) }).toEqual({ host, path, reasons: [] });
    }
  });
  it("never fires on a brand's own registrable domain", () => {
    expect(brandSignals("microsoft.com", "/")).toEqual([]);
    expect(brandSignals("support.microsoft.com", "/")).toEqual([]);
    expect(brandSignals("www.shopify.com", "/")).toEqual([]);
    expect(brandSignals("apple.com", "/support")).toEqual([]);
    // The brand's own analytics and ad domains are the brand's, not an impersonation.
    expect(brandSignals("google-analytics.com", "/")).toEqual([]);
    expect(brandSignals("amazon-adsystem.com", "/")).toEqual([]);
    // The brand-own guard wins over a money token in the host: these are the
    // brands' own payment and wallet hosts.
    expect(brandSignals("invoice.stripe.com", "/")).toEqual([]);
    expect(brandSignals("wallet.coinbase.com", "/")).toEqual([]);
  });
  it("keeps the benign controls free of structural reasons", () => {
    for (const [host, path] of [
      ["microsoft.com", "/"], ["shopify.com", "/"], ["openssl.org", "/"], ["example.com", "/"],
      ["nist.gov", "/"], ["thepihut.com", "/products/raspberry-pi-5"], ["dune.com", "/celo/agents-at-work-hackathon"],
      ["rfc-editor.org", "/rfc/rfc9110.html"], ["support.example.com", "/"],
    ] as const) {
      expect(brandSignals(host, path)).toEqual([]);
    }
  });
  it("names only closed labels", () => {
    const allowed = new Set(["brand_token_hyphenated", "brand_token_on_shared_host", "brand_token_in_host", "credential_token_in_url", "registered_within_90_days"]);
    for (const reason of brandSignals("paypal-secure-login.vercel.app", "/verify")) expect(allowed.has(reason)).toBe(true);
  });
});

describe("registrationAgeDays", () => {
  it("reads the registry registration event", () => {
    expect(registrationAgeDays(rdapBody(10))).toBe(10);
    expect(registrationAgeDays(rdapBody(400))).toBe(400);
  });
  it("returns null when the body carries no registration event or is not JSON", () => {
    expect(registrationAgeDays(JSON.stringify({ events: [{ eventAction: "last changed", eventDate: new Date().toISOString() }] }))).toBeNull();
    expect(registrationAgeDays(JSON.stringify({}))).toBeNull();
    expect(registrationAgeDays("<html>not found</html>")).toBeNull();
  });
});

describe("domainAgeSignal", () => {
  it("returns the age from a keyless RDAP answer and never contacts the graded host", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => { seen.push(String(url)); return new Response(rdapBody(12)); });
    const age = await domainAgeSignal("example.com");
    expect(age).toEqual({ status: "ok", ageDays: 12 });
    expect(seen).toEqual(["https://rdap.org/domain/example.com"]);
  });
  it("caches per registrable domain for a day", async () => {
    const f = vi.fn(async () => new Response(rdapBody(12)));
    vi.stubGlobal("fetch", f);
    await domainAgeSignal("example.com");
    await domainAgeSignal("example.com");
    expect(f).toHaveBeenCalledTimes(1);
    await domainAgeSignal("other.com");
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("treats a transport failure or an error status as an absent signal, after one retry", async () => {
    const f = vi.fn(async () => { throw new Error("rdap down"); });
    vi.stubGlobal("fetch", f);
    expect(await domainAgeSignal("example.com")).toEqual({ status: "unavailable", ageDays: null });
    expect(f).toHaveBeenCalledTimes(2);
    const g = vi.fn(async () => new Response("nope", { status: 404 }));
    vi.stubGlobal("fetch", g);
    expect(await domainAgeSignal("other.com")).toEqual({ status: "unavailable", ageDays: null });
    expect(g).toHaveBeenCalledTimes(1);
  });
  it("bounds the whole RDAP step: a hanging registry cannot hold the route past the budget", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    let calls = 0;
    vi.stubGlobal("fetch", (_url: unknown, init?: { signal?: AbortSignal }) => {
      calls++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    try {
      let settled: unknown = "pending";
      void domainAgeSignal("hanging-example.com").then((value) => { settled = value; });
      // 2.5 s per attempt, 3 s for the whole step: the first attempt aborts at
      // 2.5 s, the retry takes the 0.5 s that is left, and then the age signal
      // is absent.
      await vi.advanceTimersByTimeAsync(2400);
      // Still the first attempt: a 1.5 s per-attempt timeout would have aborted
      // and started the retry by now.
      expect({ calls, settled }).toEqual({ calls: 1, settled: "pending" });
      await vi.advanceTimersByTimeAsync(100);
      expect({ calls, settled }).toEqual({ calls: 2, settled: "pending" });
      await vi.advanceTimersByTimeAsync(500);
      expect({ calls, settled }).toEqual({ calls: 2, settled: { status: "unavailable", ageDays: null } });
      // Both attempts ended on the abort, and each says so with the fixed label.
      expect(log.mock.calls.map((call) => (JSON.parse(String(call[0])) as { rdap_outcome: string }).rdap_outcome)).toEqual(["timeout", "timeout"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it("names the client: the registry front door answers a bare fetch with a refusal", async () => {
    const seen: { url: string; init?: { headers?: Record<string, string>; redirect?: string } }[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: { headers?: Record<string, string>; redirect?: string }) => {
      seen.push({ url: String(url), init });
      return new Response(rdapBody(12));
    });
    await domainAgeSignal("example.com");
    const headers = seen[0]?.init?.headers ?? {};
    // rdap.org answers 403 to a client with no User-Agent; a named client is
    // answered with the registry redirect.
    expect(headers["User-Agent"]).toBe("VeriReceipt/2.0 url-structure observer (+https://verireceipt.vercel.app)");
    expect(headers.Accept).toContain("application/rdap+json");
    // The redirect is followed on purpose: the record lives on the registry's host.
    expect(seen[0]?.init?.redirect).toBe("follow");
  });
  it("answers a 4xx once: a refusal or a throttle is the answer, not a retry", async () => {
    for (const status of [403, 429]) {
      resetUrlStructureForTests();
      const f = vi.fn(async () => new Response("<html>blocked</html>", { status }));
      vi.stubGlobal("fetch", f);
      expect(await domainAgeSignal("refused.example")).toEqual({ status: "unavailable", ageDays: null });
      expect({ status, calls: f.mock.calls.length }).toEqual({ status, calls: 1 });
    }
  });
  it("retries a server-side answer once, then reports the signal absent", async () => {
    const f = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    vi.stubGlobal("fetch", f);
    expect(await domainAgeSignal("flaky.example")).toEqual({ status: "unavailable", ageDays: null });
    expect(f.mock.calls.length).toBe(2);
  });
  it("logs one closed outcome label per attempt, and never a value from the target", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const labels: string[] = [];
    const run = async (domain: string, impl: () => Promise<Response>) => {
      resetUrlStructureForTests();
      log.mockClear();
      vi.stubGlobal("fetch", impl);
      await domainAgeSignal(domain);
      for (const call of log.mock.calls) {
        const line = JSON.parse(String(call[0])) as { event: string; rdap_outcome: string };
        expect(line.event).toBe("rdap_outcome");
        labels.push(line.rdap_outcome);
      }
      // The line carries the label and nothing else: no domain, no URL, no host.
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/example|https?:|blocked|gateway/);
    };
    await run("old.example", async () => new Response(rdapBody(4000)));
    await run("noevent.example", async () => new Response(JSON.stringify({ events: [] })));
    await run("fourxx.example", async () => new Response("blocked", { status: 403 }));
    await run("fivexx.example", async () => new Response("gateway", { status: 503 }));
    await run("transport.example", async () => { throw new Error("socket hang up"); });
    expect(new Set(labels)).toEqual(new Set(["ok", "no_event", "http_4xx", "http_5xx", "transport"]));
  });
  it("returns unavailable for an IP host or a single label without any fetch", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await domainAgeSignal(null)).toEqual({ status: "unavailable", ageDays: null });
    expect(f).not.toHaveBeenCalled();
  });
  it("keeps the cache bounded at 256 domains", async () => {
    const f = vi.fn(async () => new Response(rdapBody(400)));
    vi.stubGlobal("fetch", f);
    for (let i = 0; i < 257; i++) await domainAgeSignal(`d${i}.example`);
    expect(f).toHaveBeenCalledTimes(257);
    // The oldest entry was evicted, so the first domain is looked up again.
    await domainAgeSignal("d0.example");
    expect(f).toHaveBeenCalledTimes(258);
    await domainAgeSignal("d256.example");
    expect(f).toHaveBeenCalledTimes(258);
  });
});

describe("structureReasons", () => {
  it("adds the age reason for a recently registered clean domain", async () => {
    vi.stubGlobal("fetch", async () => new Response(rdapBody(10)));
    const out = await structureReasons("clean-domain.example", "/");
    expect(out.reasons).toEqual(["registered_within_90_days"]);
    expect(out.age).toEqual({ status: "ok", ageDays: 10 });
    expect(out.registrable).toBe("clean-domain.example");
  });
  it("drops the age reason when RDAP is unavailable, never refusing", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("rdap down"); });
    const out = await structureReasons("clean-domain.example", "/");
    expect(out.reasons).toEqual([]);
    expect(out.age).toEqual({ status: "unavailable", ageDays: null });
  });
  it("keeps a brand reason even when the domain is old", async () => {
    vi.stubGlobal("fetch", async () => new Response(rdapBody(4000)));
    const out = await structureReasons("paypal-secure-login.com", "/");
    expect(out.reasons).toContain("brand_token_hyphenated");
    expect(out.reasons).not.toContain("registered_within_90_days");
  });
});
