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
import { measureGet, guardPublicHttpUrl } from "../src/handlers/ssrfGuard";
import { ApiError } from "../src/core/errors";
import { handleServerUptime, resetUptimeRefusalsForTests } from "../src/handlers/serverUptime";
import { saveUptimeProbes, pruneUptimeProbes, type UptimeProbeRow } from "../src/core/storage";
import { buildServer } from "../src/server";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.clearAllMocks(); resetUptimeRefusalsForTests(); });

const PORT = 443;
/** The answer is built from history recorded BEFORE the call, so the write from the previous call has
 *  to land before the next one reads. */
const flush = () => new Promise((r) => setTimeout(r, 40));

function seed(host: string, count: number, healthyCount: number, spanHours: number, endMs = Date.now()): void {
  const rows: UptimeProbeRow[] = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(endMs - (spanHours * 3600000) * (1 - i / Math.max(1, count - 1))).toISOString();
    const healthy = i < healthyCount;
    rows.push({ host, port: PORT, probed_at: at, answered: true, healthy, status_code: healthy ? 200 : 503, latency_ms: 12, error: null });
  }
  saveUptimeProbes(rows);
}

describe("uptime: a percentage only from recorded probes", () => {
  it("a first call has no history behind it and says so, and names the missing SLA target", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "first.example.com" });
    expect(out).toMatchObject({
      uptime_pct: null, sla_target_pct: null, compliant: null,
      uptime_sample_size: 0, uptime_sample_answered: 0,
      uptime_period_hours: null, uptime_requested_period_hours: 24,
      uptime_history_source: "this service's own recorded probes; no external monitor runs",
    });
    expect(out.note).toBe("0 recorded probes spanning no span before this call; an uptime percentage needs at least 30 probes spanning at least 6.0 hours, so none is published. No SLA target was named in the request, so compliance was not assessed.");
    expect(String(out.answer)).not.toMatch(/% of \d+ probes up/);
  });

  it("a sample spread over eight hours is a percentage, and compliance needs a target the caller named", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("spread.example.com", 37, 35, 8); // 35 of 37 healthy = 94.59%
    const out = await handleServerUptime({ host: "spread.example.com", sla_target: "90" });
    expect(out).toMatchObject({ uptime_pct: 94.59, uptime_sample_size: 37, uptime_sample_answered: 37, sla_target_pct: 90, compliant: true });
    expect(out.uptime_period_hours).toBe(8);
    expect(out.note).toContain("35 of 37 recorded probes spanning 8.0 hours");
    expect(out.note).toContain("Meets the named SLA target of 90%.");
    expect(String(out.answer)).toContain(" Recorded history: 94.59% of 37 probes up over 8 h.");

    await flush(); // this call's three probes land, so the next call sees 40, of which 38 healthy
    const strict = await handleServerUptime({ host: "spread.example.com", sla_target: "99.9" });
    expect(strict).toMatchObject({ uptime_pct: 95, uptime_sample_size: 40, sla_target_pct: 99.9, compliant: false });
    expect(strict.note).toContain("Does not meet the named SLA target of 99.9%.");

    const noTarget = await handleServerUptime({ host: "spread.example.com" });
    expect(noTarget).toMatchObject({ sla_target_pct: null, compliant: null });
    expect(noTarget.uptime_pct).not.toBeNull();
    expect(noTarget.note).toContain("No SLA target was named in the request, so compliance was not assessed.");
  });

  it("a big sample crammed into two minutes is still not a percentage, and a named target is not compared", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("crammed.example.com", 40, 40, 0.033); // forty probes inside two minutes
    const out = await handleServerUptime({ host: "crammed.example.com", sla_target: "99.9" });
    expect(out.uptime_pct).toBeNull();
    expect(out).toMatchObject({ uptime_sample_size: 40, sla_target_pct: 99.9, compliant: null });
    expect(out.note).toBe("40 recorded probes spanning 2 minutes before this call; an uptime percentage needs at least 30 probes spanning at least 6.0 hours, so none is published. The named SLA target of 99.9% was not compared, because no percentage could be published.");
  });

  it("a short period is answered from a dense sample, because the span gate scales to the period asked for", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("short.example.com", 40, 40, 0.5); // forty probes across half an hour
    const twoHours = await handleServerUptime({ host: "short.example.com", period_hours: "2" });
    expect(twoHours).toMatchObject({ uptime_pct: 100, uptime_sample_size: 40, uptime_period_hours: 0.5, uptime_requested_period_hours: 2 });

    const day = await handleServerUptime({ host: "short.example.com" });
    expect(day).toMatchObject({ uptime_pct: null, uptime_requested_period_hours: 24 });
    expect(day.note).toContain("spanning at least 6.0 hours");
  });

  it("a long period names the span actually measured, never the period requested", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("long.example.com", 40, 39, 6.5); // a 6.5 hour sample, asked about as 720 hours
    const out = await handleServerUptime({ host: "long.example.com", period_hours: "720" });
    expect(out).toMatchObject({ uptime_pct: 97.5, uptime_sample_size: 40, uptime_period_hours: 6.5, uptime_requested_period_hours: 720 });
    expect(out.note).toContain("spanning 6.5 hours");
    expect(out.note).not.toContain("720");
    expect(String(out.answer)).toContain("97.5% of 40 probes up over 6.5 h.");
    expect(String(out.answer)).not.toContain("720");
  });

  it("a repeat inside the one-probe guard carries the same shape as a measured call", async () => {
    // The guard serves a repeat from the stored reading instead of probing again. That answer must not fall
    // back to the old shape, or a judge calling twice inside a minute sees two different notes and we cannot
    // tell a failed fix from a cached reading.
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const first = await handleServerUptime({ host: "repeat.example.com" });
    expect(first.uptime_sample_size).toBe(0);
    await flush(); // the first call's three probes land after its answer
    vi.mocked(guardPublicHttpUrl).mockRejectedValueOnce(new ApiError(429, "RATE_LIMITED", "one probe per minute"));
    const second = await handleServerUptime({ host: "repeat.example.com" });
    expect(second.uptime_sample_size).toBe(3);
    expect(second).toHaveProperty("uptime_pct", null);
    expect(String(second.note)).toContain("3 recorded probes");
    expect(String(second.note)).toContain("No SLA target was named in the request, so compliance was not assessed.");
    expect(second.served_from_cache).toBe(true);
  });

  it("the requested period is the caller's when it is usable, the 24 h default otherwise", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const seven = await handleServerUptime({ host: "period.example.com", period_hours: "168" });
    expect(seven.uptime_requested_period_hours).toBe(168);
    const nonsense = await handleServerUptime({ host: "period2.example.com", period_hours: "-4" });
    expect(nonsense.uptime_requested_period_hours).toBe(24);
  });

  it("blocker 3: 2,999 of 3,000 against a 99.97 target is not compliant, whatever the display rounds to", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("boundary.example.com", 3000, 2999, 7); // 99.9666...% exact, 99.97 as displayed
    const out = await handleServerUptime({ host: "boundary.example.com", sla_target: "99.97" });
    expect(out.uptime_pct).toBe(99.97);      // the display value
    expect(out.compliant).toBe(false);       // the exact ratio decides
    expect(out.uptime_sample_size).toBe(3000);
  });

  it("blocker 4: the route passes the period and SLA parameters the handler reads", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const app = buildServer();
    try {
      const res = await app.inject({ method: "GET", url: "/v1/server-uptime?host=route.example.com&sla_target=99.9&period_hours=2" });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.sla_target_pct).toBe(99.9);
      expect(body.uptime_requested_period_hours).toBe(2);
      expect(JSON.stringify(body.ignored_params ?? [])).not.toContain("sla_target");
    } finally { await app.close(); }
  });

  it("history is bounded: prune removes only probes older than the cutoff", async () => {
    const old = new Date(Date.now() - 40 * 86400000).toISOString();
    saveUptimeProbes([{ host: "old.example.com", port: PORT, probed_at: old, answered: true, healthy: true, status_code: 200, latency_ms: 5, error: null }]);
    const removed = await pruneUptimeProbes(new Date(Date.now() - 30 * 86400000).toISOString());
    expect(removed).toBe(1);
  });
});
