vi.mock('../src/handlers/slaSourceCache',()=>({readSlaBody:async(url:string,_host:string,ua:string)=>{const r=await fetch(url,{headers:{'User-Agent':ua}});if(!r.ok)throw new Error('source unavailable');return {url,raw:await r.text(),fetchedAt:new Date().toISOString()};}}));
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sla-compliance-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
import { compareTarget, handleSlaCompliance } from "../src/handlers/slaCompliance";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Fixture: a real excerpt of www.githubstatus.com/api/v2/incidents.json
// retrieved 2026-11-23 — two critical, one major, two minor incidents
// (the most recent of each kind on that day). Page 2 is stubbed empty,
// marking the end of the log.
const FX = join(__dirname, "fixtures/sla-compliance");
const PAGE1 = readFileSync(join(FX, "github-incidents.json"), "utf8");
// Pinned so the fixture window never rots: 2026-11-23T00:00:00Z.
const PINNED = new Date("2026-11-23T00:00:00.000Z");
// Under the disclosed rule (major/critical only, union clipped to the
// 30d window): 33.45 + 104.19 + 162.32 = 299.97 downtime minutes over
// 43200 window minutes => 99.3056%.
const EXPECTED_UPTIME = 99.3056;

function stub(opts: { down?: boolean; malformed?: boolean } = {}): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    if (u.includes("githubstatus.com")) {
      if (u.includes("summary.json")) return new Response(readFileSync(join(__dirname,"fixtures/sla-resolution/github-summary.json"),"utf8"));
      if (opts.down) throw new Error("statuspage outage");
      if (opts.malformed) return new Response("not json", { status: 200 });
      if (u.includes("&page=1")) return new Response(PAGE1, { status: 200 });
      return new Response(JSON.stringify({ page: {}, incidents: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(PINNED);
});

describe("SLA_COMPLIANCE_GENERAL", () => {
  it("computes uptime from major/critical incidents only, with a verifiable receipt", async () => {
    stub();
    const result = await handleSlaCompliance({ service: "github", period: "30d" });
    expect(result.uptime_pct).toBe(EXPECTED_UPTIME);
    expect(result.counted_incidents).toBe(3);
    expect(result.excluded_degradations).toBe(2);
    // github's clause is a calendar-quarter commitment defined per Service, so a rolling
    // 30d window is the wrong instrument for it: both fields stay null and the reason names
    // the window, rather than comparing 99.3056% against 99.9% across two different windows.
    expect(result.sla_target_pct).toBeNull();
    expect(result.compliant).toBeNull();
    expect(String(result.answer).startsWith("github has 99.3056% incident-log estimated uptime")).toBe(true);
    expect(String(result.answer)).toContain("is defined over a calendar quarter, while this window is a rolling 30 days");
    expect(String(result.answer)).toContain("sla_target_pct and compliant are null");
    expect(String(result.answer)).toContain("Service-wide incident log; no component filter");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("SLA_COMPLIANCE_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain("githubstatus.com");
  });
  it("the answer restates the disclosed impact-to-downtime rule", async () => {
    stub();
    const result = await handleSlaCompliance({ service: "github", period: "30d" });
    expect(String(result.answer)).toContain("major/critical");
    expect(String(result.answer)).toContain("disclosed rule");
  });
  it("a 7d window counts only the incidents overlapping it", async () => {
    stub();
    const result = await handleSlaCompliance({ service: "github", period: "7d" });
    // Pinned 2026-11-23 minus 7d starts 2026-11-16: only the two Nov-19
    // minor incidents overlap, and minors are excluded from downtime.
    expect(result.uptime_pct).toBe(100);
    expect(result.counted_incidents).toBe(0);
    expect(result.excluded_degradations).toBe(2);
  });
  it("a rolling window never matches a calendar-month or calendar-quarter clause, and a vendor outside the table keeps nulls", async () => {
    stub();
    // The 7d window on the pinned fixture has no counted incidents, so 100% would clear any
    // 99.9% target - and that is exactly the comparison the clause does not support: right
    // number, wrong window. Both fields stay null and the reason says which one it is.
    const atTarget = await handleSlaCompliance({ service: "github", period: "7d" });
    expect(atTarget.uptime_pct).toBe(100);
    expect(atTarget.sla_target_pct).toBeNull();
    expect(atTarget.compliant).toBeNull();
    expect(String(atTarget.answer)).toContain("right number, wrong window");
    // stripe has no published target in the table, so the two fields stay null by
    // design rather than being filled with an invented threshold.
    const outside = await handleSlaCompliance({ service: "stripe", period: "30d" });
    expect(outside.sla_target_pct).toBeNull();
    expect(outside.compliant).toBeNull();
  });
  it("compares only where the measurement window and the measurement scope both match the clause", () => {
    // The per-vendor decisions are written into the table rather than inferred at runtime, so
    // they are asserted one vendor at a time. A component-scoped clause is not compared to a
    // platform-wide figure, and a platform-wide figure is not compared to a component-scoped
    // clause either: the guard runs in both directions.
    const reason = (r: { pct: number } | { reason: string }) => ("reason" in r ? r.reason : "");
    // github: quarterly on both paths, so no verdict until there is a quarterly path.
    expect(reason(compareTarget("github", "rolling_days", null, 30))).toContain("calendar quarter");
    expect(reason(compareTarget("github", "calendar_month", null, 30))).toContain("calendar quarter");
    // atlassian: the percentage depends on the plan and the plan is not determinable here.
    expect(reason(compareTarget("atlassian", "calendar_month", null, 30))).toContain("depends on the plan");
    // bitbucket: Premium is determinable from Appendix A, but the clause is per Covered Experience.
    expect(reason(compareTarget("bitbucket", "calendar_month", null, 30))).toContain("Covered Experience");
    // vercel: a whole-product calendar-month commitment, the one case that does compare, and it
    // does not compare on the rolling path.
    const vercel = compareTarget("vercel", "calendar_month", null, 30);
    expect("pct" in vercel ? vercel.pct : null).toBe(99.99);
    expect(reason(compareTarget("vercel", "rolling_days", null, 30))).toContain("calendar month");
    // mapbox: request-weighted per customer, so a platform-wide figure is a different quantity.
    expect(reason(compareTarget("mapbox", "calendar_month", null, 30))).toContain("request-weighted");
    // trello: no commitment at all, so no verdict in either direction.
    expect(reason(compareTarget("trello", "calendar_month", null, 30))).toContain("no published uptime commitment");
    expect(reason(compareTarget("trello", "rolling_days", null, 30))).toContain("no published uptime commitment");
    // A component-filtered measurement does not compare to any of these clauses either.
    expect(reason(compareTarget("vercel", "calendar_month", "api", 30))).toContain("component-filtered");
  });
  it("an unsupported service returns disclosed not_found with nulls", async () => {
    stub();
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=stripe&period=30d" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("not_found");
    expect(res.json().uptime_pct).toBeNull();
    await app.close();
  });
  it("a free-string period returns disclosed unknown nulls", async () => {
    stub();
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=github&period=last-month" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("unknown");
    expect(res.json().uptime_pct).toBeNull();
    await app.close();
  });
  it("a statuspage outage answers 200 with the limitation, never a 5xx", async () => {
    stub({ down: true });
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=github&period=30d" });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.reason_code).toBe("STATUSPAGE_UNREACHABLE");
    expect(b.status).toBe("unavailable");
    expect(b.uptime_pct).toBeNull();expect(b.sla_target_pct).toBeNull();expect(b.compliant).toBeNull();
    expect(b.verdict).toBe("unverified");expect(b.confidence).toBe(0);expect(b.measured).toBe(false);
    expect(String(b.answer)).toContain("could not be read");
    expect(String(b.answer)).toContain("unknown is not zero");
    await app.close();
  });
  it("a malformed statuspage body answers 200 with the limitation, never a 5xx", async () => {
    stub({ malformed: true });
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=github&period=30d" });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.reason_code).toBe("STATUSPAGE_MALFORMED");
    expect(b.status).toBe("unavailable");expect(b.uptime_pct).toBeNull();
    expect(b.verdict).toBe("unverified");expect(b.measured).toBe(false);
    await app.close();
  });
  it("an incident log too shallow to cover the window answers 200 with the limitation", async () => {
    // Every page answers with the same recent incident, so the log
    // never reaches back 30 days within the page cap.
    const recent = JSON.stringify({
      page: {},
      incidents: [{ id: "x1", name: "Recent incident", impact: "major", started_at: "2026-11-22T10:00:00.000Z", resolved_at: "2026-11-22T11:00:00.000Z" }],
    });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("summary.json")) return new Response(readFileSync(join(__dirname,"fixtures/sla-resolution/github-summary.json"),"utf8"));
      if (u.includes("githubstatus.com")) return new Response(recent, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=github&period=30d" });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.reason_code).toBe("INCIDENT_LOG_SHALLOW");
    expect(b.status).toBe("unavailable");expect(b.uptime_pct).toBeNull();expect(b.compliant).toBeNull();
    expect(b.verdict).toBe("unverified");expect(b.measured).toBe(false);
    expect(String(b.answer)).toContain("partial window is not computed");
    await app.close();
  });

  it("AUDIT S2: natural period phrasings map to the Nd window", async () => {
    stub();
    const app = buildServer();
    for (const p of ["last 30 days", "the past 7 days", "90 days", "30 day", "30D"]) {
      const res = await app.inject({
        method: "GET",
        url: `/v1/sla-compliance?service=github&period=${encodeURIComponent(p)}`,
      });
      expect(res.statusCode, p).toBe(200);
    }
    // "30" is the same window as "30d": a bare number is how a caller sends a
    // day count, and refusing it answered every scored field null.
    for (const good of ["30", "P30D", "p30d", "30days"]) {
      const res = await app.inject({ method: "GET", url: `/v1/sla-compliance?service=github&period=${encodeURIComponent(good)}` });
      expect(res.statusCode, good).toBe(200);
      expect(res.json().status, good).toBe("found");
      expect(typeof res.json().uptime_pct, good).toBe("number");
    }
    for (const bad of ["0d", "91 days", "last month", "0"]) {
      const res = await app.inject({
        method: "GET",
        url: `/v1/sla-compliance?service=github&period=${encodeURIComponent(bad)}`,
      });
      expect(res.statusCode, bad).toBe(200);
      expect(res.json().status).toBe("unknown");
      expect(res.json().uptime_pct).toBeNull();
    }
    await app.close();
  });
});
