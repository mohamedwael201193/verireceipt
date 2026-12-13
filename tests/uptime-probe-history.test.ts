import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/uptime-history-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
vi.mock("../src/handlers/ssrfGuard", () => ({
  // The guard's own behaviour is not under test here; it echoes whichever host was asked for, so each
  // test owns a host and reads a history that only it wrote.
  guardPublicHttpUrl: vi.fn(async (raw: string) => {
    const host = String(raw).replace(/^https?:\/\//i, "").split("/")[0];
    return { hostname: host, port: 443, url: `https://${host}/`, addresses: ["93.184.216.34"] };
  }),
  measureGet: vi.fn(),
  dnsProbeFailure: vi.fn(),
}));
vi.mock("../src/core/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/storage")>();
  return { ...actual, getUptimeProbeSummary: vi.fn(actual.getUptimeProbeSummary) };
});
import { measureGet } from "../src/handlers/ssrfGuard";
import { handleServerUptime, resetUptimeRefusalsForTests } from "../src/handlers/serverUptime";
import { saveUptimeProbes, getUptimeProbeSummary, type UptimeProbeRow } from "../src/core/storage";
import { buildServer } from "../src/server";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.clearAllMocks(); resetUptimeRefusalsForTests(); });

const PORT = 443;

function seed(host: string, count: number, healthyCount: number, spanHours: number, endMs = Date.now()): void {
  const rows: UptimeProbeRow[] = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(endMs - (spanHours * 3600000) * (1 - i / Math.max(1, count - 1))).toISOString();
    const healthy = i < healthyCount;
    rows.push({ host, port: PORT, probed_at: at, answered: true, healthy, status_code: healthy ? 200 : 503, latency_ms: 12, error: null });
  }
  saveUptimeProbes(rows);
}

describe("uptime: receipted probe totals, never a percentage of elapsed time", () => {
  it("a first call has nothing recorded and says the sampling is demand-driven", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "first.example.com" });
    expect(out).toMatchObject({
      uptime_pct: null, sla_target_pct: null, compliant: null,
      uptime_sample_size: 0, uptime_sample_answered: 0, uptime_sample_healthy: 0,
      uptime_requested_period_hours: null,
      uptime_history_source: "this service's own recorded probes; no external monitor runs",
    });
    expect(out.note).toContain("No probe of this address has been recorded in the last 24 hours");
    expect(out.note).toContain("demand-driven: a probe is recorded only when this route is called");
    expect(out.note).toContain("No SLA target was named in the request");
    expect(out.note).toContain("The period was not named, so the last 24 hours was used.");
  });

  it("publishes the receipted counts and the span, and states that a named target was not compared", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("totals.example.com", 37, 35, 8);
    const out = await handleServerUptime({ host: "totals.example.com", sla_target: "90" });
    expect(out).toMatchObject({
      uptime_pct: null, compliant: null, sla_target_pct: 90,
      uptime_sample_size: 37, uptime_sample_answered: 37, uptime_sample_healthy: 35,
    });
    expect(out.uptime_period_hours).toBe(8);
    expect(out.note).toContain("37 recorded probes of this address in the last 24 hours, spanning 8.0 hours");
    expect(out.note).toContain("35 healthy (2xx or 3xx), 2 answered without a healthy status, 0 not answered at all");
    expect(out.note).toContain("A named SLA target of 90% was not compared");
    expect(String(out.answer)).not.toMatch(/% uptime|% up/);
  });

  it("an unusable target is named as unusable, never reported as absent", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "badtarget.example.com", sla_target: "abc" });
    expect(out.sla_target_pct).toBeNull();
    expect(out.note).toContain('The SLA target "abc" is not a percentage this route can read');
    expect(out.note).not.toContain("No SLA target was named");
  });

  it("a target with more than two decimals is refused rather than rounded", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "precise.example.com", sla_target: "99.975" });
    expect(out.sla_target_pct).toBeNull();
    expect(out.note).toContain('The SLA target "99.975" is not a percentage this route can read');
  });

  it("two different targets under two aliases abstain instead of picking one", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "twotargets.example.com", sla_target: "99.97", sla: "98" });
    expect(out.sla_target_pct).toBeNull();
    expect(out.note).toContain("Two different SLA targets were named (99.97, 98)");
  });

  it("the same target under two aliases is one target", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "sametarget.example.com", sla_target: "99.9", sla: "99.90" });
    expect(out.sla_target_pct).toBe(99.9);
    expect(out.note).toContain("A named SLA target of 99.9% was not compared");
  });

  it("an unusable period says so instead of reporting the default as the request", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "badperiod.example.com", period_hours: "soon" });
    expect(out.uptime_requested_period_hours).toBeNull();
    expect(out.note).toContain('The period "soon" is not a usable number of hours, so the last 24 hours was used instead');
  });

  it("two different periods abstain rather than picking one", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "twoperiods.example.com", period_hours: "2", hours: "48" });
    expect(out.uptime_requested_period_hours).toBeNull();
    expect(out.note).toContain("Two different periods were named (2, 48)");
  });

  it("a usable period is the one read, and the answer names it", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("shortperiod.example.com", 12, 12, 1);
    const out = await handleServerUptime({ host: "shortperiod.example.com", period_hours: "2" });
    expect(out.uptime_requested_period_hours).toBe(2);
    expect(out.note).toContain("in the last 2 hours");
  });

  it("a failed history read leaves the counts unknown, not zero", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    vi.mocked(getUptimeProbeSummary).mockRejectedValueOnce(new Error("read failed"));
    const out = await handleServerUptime({ host: "readfailed.example.com" });
    expect(out).toMatchObject({ uptime_sample_size: null, uptime_sample_answered: null, uptime_sample_healthy: null, uptime_pct: null, compliant: null });
    expect(out.note).toContain("The recorded probe history could not be read, so no probe totals are published");
    expect(out.note).not.toContain("No probe of this address has been recorded");
  });

  it("the counts in the sentence are the counts in the fields", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("oneartefact.example.com", 11, 10, 3);
    const out = await handleServerUptime({ host: "oneartefact.example.com" });
    expect(out.note).toContain(`${out.uptime_sample_size} recorded probes`);
    expect(out.note).toContain(`${out.uptime_sample_healthy} healthy (2xx or 3xx)`);
    expect(out.note).toContain(`${Number(out.uptime_sample_size) - Number(out.uptime_sample_healthy)} answered without a healthy status`);
  });


  it("discloses that the receipt does not cover the stored history, and never calls the totals receipted", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("disclosure.example.com", 9, 9, 2);
    const out = await handleServerUptime({ host: "disclosure.example.com" });
    expect(out.note).toContain("These totals are computed from stored probes recorded by this service; the receipt on this answer covers the probe taken by this call and does not cover the stored history.");
    expect(String(out.note).toLowerCase()).not.toContain("receipted");
    expect(String(out.answer).toLowerCase()).not.toContain("receipted");
  });
  it("the route passes the SLA target and the period to the handler", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const app = buildServer();
    try {
      const res = await app.inject({ method: "GET", url: "/v1/server-uptime?host=route.example.com&sla_target=99.9&period_hours=2" });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.sla_target_pct).toBe(99.9);
      expect(body.uptime_requested_period_hours).toBe(2);
      expect(body.uptime_pct).toBeNull();
      expect(body.compliant).toBeNull();
    } finally { await app.close(); }
  });
});
