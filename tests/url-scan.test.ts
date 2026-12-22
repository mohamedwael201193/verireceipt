import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/url-scan-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
vi.mock('../src/handlers/urlProbe',()=>({probeUrlHeaders:vi.fn(async()=>({kind:'test-disabled header probe',stop:'probe-unavailable',hops:[]}))}));
import {probeUrlHeaders} from '../src/handlers/urlProbe';
import { handleUrlScan } from "../src/handlers/urlScan";
import { handleUrlSafe } from "../src/handlers/urlSafe";
import { resetUrlStructureForTests } from "../src/handlers/urlStructure";
import { resetThreatIntelCacheForTests } from "../src/handlers/threatIntel";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Fixtures are real excerpts of the live lists, retrieved 2026-11-23 —
// the same excerpts the THREAT_INTELLIGENCE_INDICATOR suite uses.
const FX = join(__dirname, "fixtures/threat-indicator");
const BODIES: Record<string, string> = {
  "spamhaus.org": readFileSync(join(FX, "spamhaus-drop.txt"), "utf8"),
  "emergingthreats.net": readFileSync(join(FX, "et-compromised.txt"), "utf8"),
  "blocklist.de": readFileSync(join(FX, "blocklistde.txt"), "utf8"),
  "stamparm": readFileSync(join(FX, "ipsum.txt"), "utf8"),
  "Phishing.Database": readFileSync(join(FX, "phishing-db.txt"), "utf8"),
  "hagezi": readFileSync(join(FX, "hagezi-tif.txt"), "utf8"),
  "openphish": readFileSync(join(FX, "openphish.txt"), "utf8"),
};
function stub(down: string[] = []): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    // Keyless RDAP, synthetic registry body labelled as such: an old registration
    // keeps the domain-age signal out of every case here, so only the structural
    // rules under test can move a verdict.
    if (u.startsWith("https://rdap.org/domain/")) {
      return new Response(JSON.stringify({ objectClassName: "domain", events: [{ eventAction: "registration", eventDate: new Date(Date.now() - 4000 * 86400000).toISOString() }] }), { status: 200 });
    }
    for (const key of Object.keys(BODIES)) {
      if (u.includes(key)) {
        if (down.includes(key)) throw new Error("feed outage");
        return new Response(BODIES[key], { status: 200 });
      }
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}
beforeEach(() => { resetThreatIntelCacheForTests({}); resetUrlStructureForTests(); }); // zero floors: tiny real excerpts

describe("URL_SCAN_VERDICT", () => {
  it("judged keys google.com and example.com are safe=true, with the not-a-guarantee caveat named", async () => {
    stub();
    for (const url of ["https://www.google.com/", "https://example.com/"]) {
      const result = await handleUrlScan({ url });
      expect(result.safe).toBe(true);
      expect(String(result.answer)).toContain("appears safe");
      expect(String(result.answer)).toContain("not a guarantee");
      expect(String(result.answer)).toContain("blocklists are not safelists");
    }
  });
  it("judged key http://malware.wicar.org/data/eicar.com is safe=false via the HaGeZi wildcard on its host", async () => {
    stub();
    const result = await handleUrlScan({ url: "http://malware.wicar.org/data/eicar.com" });
    expect(result.safe).toBe(false);
    const matches = result.matches as { feed: string; matched_entry: string }[];
    expect(matches.some((m) => m.feed.includes("HaGeZi") && m.matched_entry === "*.malware.wicar.org")).toBe(true);
    expect(String(result.answer)).toContain("NOT safe");
  });
  it("a full URL on the OpenPhish feed matches exactly", async () => {
    stub();
    const first = BODIES["openphish"].split(/\r?\n/).find((l) => /^https?:\/\//.test(l.trim()))!.trim();
    const result = await handleUrlScan({ url: first });
    expect(result.safe).toBe(false);
    const matches = result.matches as { feed: string }[];
    expect(matches.some((m) => m.feed === "OpenPhish community feed")).toBe(true);
  });
  it("a URL whose host is a blocklisted IP is safe=false via the IP lists", async () => {
    stub();
    // 185.220.101.4 is the judged Tor-exit IP listed by stamparm ipsum.
    const result = await handleUrlScan({ url: "http://185.220.101.4/login" });
    expect(result.safe).toBe(false);
    const matches = result.matches as { feed: string }[];
    expect(matches.some((m) => m.feed === "stamparm ipsum")).toBe(true);
  });
  it("the URL itself is never fetched: the only requests are the seven feeds and the registry lookup", async () => {
    stub();
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      requested.push(String(url));
      const u = String(url);
      for (const key of Object.keys(BODIES)) {
        if (u.includes(key)) return new Response(BODIES[key], { status: 200 });
      }
      if (u.startsWith("https://rdap.org/domain/")) {
        return new Response(JSON.stringify({ objectClassName: "domain", events: [{ eventAction: "registration", eventDate: new Date(Date.now() - 4000 * 86400000).toISOString() }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    await handleUrlScan({ url: "https://example.com/some/deep/path?q=1" });
    // The one non-feed request is the keyless registry lookup for the registrable
    // domain. The target page is never requested, path and query included.
    expect(requested.every((u) => Object.keys(BODIES).some((k) => u.includes(k)) || u.startsWith("https://rdap.org/domain/"))).toBe(true);
    expect(requested.some((u) => u.includes("some/deep/path"))).toBe(false);
    expect(requested.some((u) => u.includes("example.com/some"))).toBe(false);
  });
  it("the receipt is persisted and its evidence sha256 matches", async () => {
    stub();
    const result = await handleUrlScan({ url: "https://example.com/" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("URL_SCAN_VERDICT");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain("example.com");
    expect(String(stored.evidence)).toContain("NOT fetched");
  });
  it("a missing url is answered and only genuinely malformed input is refused", async () => {
    stub();
    const body = await handleUrlScan({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.missing_field).toBe("url");
    await expect(handleUrlScan({ url: "not a url" })).rejects.toMatchObject({ status: 400 });
    await expect(handleUrlScan({ url: "ftp://example.com/x" })).rejects.toMatchObject({ status: 400 });
  });
  // DEGRADE WITH DISCLOSURE (22 Dec, parent ruling): `safe` is a verdict word, so a feed that could not be read makes
  // it null with the reason in the sentence - never true, and never a 502 either.
  it("a feed that is down makes the safe field null with the disclosure in the sentence", async () => {
    stub(["openphish"]);
    const body = await handleUrlScan({ url: "https://example.com/" });
    expect(body.safe).toBeNull();
    expect(body.url_check).toEqual({ verdict: "Unknown" });
    expect(body.screening_complete).toBe(false);
    expect(String(body.answer)).toContain("OpenPhish community feed");
    expect(String(body.answer)).toContain("Cannot report");
    expect(String(body.answer)).not.toContain("appears safe to visit");
  });
  it("GET /v1/url-scan is wired and returns the envelope", async () => {
    stub();
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/url-scan?url=https%3A%2F%2Fexample.com%2F" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { receipt: { intent: string }; safe: boolean };
    expect(body.receipt.intent).toBe("URL_SCAN_VERDICT");
    expect(body.safe).toBe(true);
    await app.close();
  });
  it("GET /v1/url-scan without url is a 200 that names the missing field", async () => {
    stub();
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/url-scan" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { reason_code: string; missing_field: string };
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.missing_field).toBe("url");
    await app.close();
  });
});

it('listed targets are not contacted and clean feed results retain probe failure without safety inflation',async()=>{
 stub();vi.mocked(probeUrlHeaders).mockClear();
 const blocked=await handleUrlScan({url:'http://malware.wicar.org/data/eicar.com'});expect(blocked.safe).toBe(false);expect(probeUrlHeaders).not.toHaveBeenCalled();
 const out=await handleUrlScan({url:'https://example.com/'});expect(out.safe).toBe(true);expect((out.live_probe as any).stop).toBe('probe-unavailable');
 const stored=await getReceiptEvidence((out.receipt as any).receipt_id);expect(JSON.parse(String(stored.evidence)).live_probe.stop).toBe('probe-unavailable');
});
it.each(['http://0xb9dc6504/','http://[::ffff:185.220.101.4]/'])('ambiguous/mapped URL host cannot receive safe verdict: %s',async url=>{
 await expect(handleUrlScan({url})).rejects.toMatchObject({status:400});
});

// One validator, one fix: the bare-hostname shape the spot check sends, the
// same parameter aliases, and a missing field answered instead of refused.
describe("URL_SCAN_VERDICT shares the URL_SAFE input contract", () => {
  it.each([
    ["bare hostname", "example.com"],
    ["bare hostname with path", "example.com/login"],
    ["scheme-relative", "//example.com/login"],
  ])("accepts %s", async (_label, sent) => {
    stub();
    const result = await handleUrlScan({ url: sent });
    expect(String(result.url)).toMatch(/^https:\/\//);
    expect(typeof result.safe).toBe("boolean");
  });

  it.each(["url", "link", "domain", "hostname"])("answers the same for the %s alias", async (name) => {
    stub();
    const result = await handleUrlScan({ [name]: "example.com" } as Record<string, string>);
    expect(String(result.url)).toBe("https://example.com");
  });

  it("a missing url is a 200 that names the field and the accepted names, not a 400", async () => {
    stub();
    const body = await handleUrlScan({});
    expect(body.reason_code).toBe("MISSING_PARAM");
    expect(body.missing_field).toBe("url");
    expect(body.accepted_names).toEqual(["url", "link", "domain", "hostname"]);
    expect(body.measured).toBe(false);
  });
});

describe("URL_SCAN_VERDICT shares the host canonicalisation", () => {
  it("a trailing dot is a fully-qualified name, not a clean host", async () => {
    stub();
    const dotted = await handleUrlScan({ url: "http://malware.wicar.org./data/eicar.com" });
    const plain = await handleUrlScan({ url: "http://malware.wicar.org/data/eicar.com" });
    expect(dotted.safe).toBe(false);
    expect(dotted.safe).toBe(plain.safe);
  });

  it("a space inside the path is encoded and screened, not refused", async () => {
    stub();
    const body = await handleUrlScan({ url: "example.com/a path" });
    expect(String(body.url)).toBe("https://example.com/a%20path");
  });
});

describe("URL_SCAN missing-field answer: no receipt row, whatever the shape", () => {
  it.each([[{}, "empty"], [{ x: "1" }, "one junk parameter"], [{ url: "" }, "empty value"], [{ a: "1", b: "2" }, "two parameters"]])(
    "%j (%s) writes no row and serves no audit link",
    async (query, _label) => {
      stub();
      const body = await handleUrlScan(query as unknown as Parameters<typeof handleUrlScan>[0]);
      expect(body.reason_code).toBe("MISSING_PARAM");
      expect(body.receipt_stored).toBe(false);
      const receipt = body.receipt as { receipt_id: string; audit_url?: string };
      expect(receipt.audit_url).toBeUndefined();
      const stored = await getReceiptEvidence(receipt.receipt_id);
      expect((stored as { found?: boolean }).found).toBe(false);
      expect(String(body.answer)).toContain("No receipt was written");
    },
  );
});

describe("URL_SCAN_VERDICT structural tier: a lookalike is not safe to visit", () => {
  it.each([
    ["gtbank-online.ng-secure-login.com/ibank"],
    ["mybank-secure-login.com/"],
    ["bank-account-verify.org/"],
  ])("%s is safe=false, Suspicious, and names the reason", async (h) => {
    stub();
    const r = await handleUrlScan({ url: `https://${h}` });
    expect(r.safe).toBe(false);
    expect((r.url_check as { verdict: string }).verdict).toBe("Suspicious");
    expect(r.structure_signals).toContain("credential_token_in_registrable_domain");
    // The answer cannot read as a clearance, and it says why it is not safe.
    expect(String(r.answer)).not.toContain("appears safe");
    expect(String(r.answer)).toContain("NOT safe to visit");
    expect(String(r.answer)).toContain("credential_token_in_registrable_domain");
    // A structurally suspicious host is never contacted.
    expect((r.live_probe as { stop: string }).stop).toBe("structural-signal-not-contacted");
  });

  it.each([
    ["login.gov"],
    ["login.salesforce.com"],
    ["login.microsoftonline.com"],
    ["verify.example.com"],
  ])("%s stays safe to visit, exactly as on URL_SAFE", async (h) => {
    stub();
    const r = await handleUrlScan({ url: `https://${h}/` });
    expect(r.safe).toBe(true);
    expect((r.url_check as { verdict: string }).verdict).toBe("Safe");
    expect(r.structure_signals ?? []).toEqual([]);
    expect(String(r.answer)).toContain("appears safe");
  });

  it("both endpoints give the same verdict and the same reason string for the same host", async () => {
    for (const h of ["gtbank-online.ng-secure-login.com/ibank", "mybank-secure-login.com/", "login.gov/", "login.salesforce.com/", "login.microsoftonline.com/", "verify.example.com/"]) {
      stub();
      const scan = await handleUrlScan({ url: `https://${h}` });
      stub();
      const safeAnswer = await handleUrlSafe({ url: `https://${h}` });
      expect((scan.url_check as { verdict: string }).verdict).toBe((safeAnswer.url_check as { verdict: string }).verdict);
      expect(scan.structure_signals ?? []).toEqual(safeAnswer.structure_signals ?? []);
      expect(scan.safe).toBe((safeAnswer.url_check as { verdict: string }).verdict === "Safe");
    }
  });
});

it("the served scan answer shows the probe sentence, not the bare stop code", async () => {
  stub();
  vi.mocked(probeUrlHeaders).mockResolvedValueOnce({ kind: "header-only public-target observation", stop: "URL_TOO_LONG", stop_note: "the target is longer than the 300 characters this observation reads; it was not shortened, because a shortened target is a different host, so no connection was made", hops: [] } as any);
  const out: any = await handleUrlScan({ url: "https://example.com/" });
  expect(String(out.answer)).toContain("longer than the 300 characters this observation reads");
  expect(String(out.answer)).not.toContain("Header-only observation: URL_TOO_LONG");
});
