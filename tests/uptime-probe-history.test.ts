import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/uptime-history-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
vi.mock("../src/handlers/ssrfGuard", () => ({
  // The guard's own behaviour is not under test here; it echoes whichever host was asked for, so each
  // test can own a host and read a history that only it wrote.
  guardPublicHttpUrl: vi.fn(async (raw: string) => {
    const host = String(raw).replace(/^https?:\/\//i, "").split("/")[0];
    return { hostname: host, port: 443, url: `https://${host}/`, addresses: ["93.184.216.34"] };
  }),
  measureGet: vi.fn(),
  dnsProbeFailure: vi.fn(),
}));
import { measureGet } from "../src/handlers/ssrfGuard";
import { handleServerUptime, resetUptimeRefusalsForTests } from "../src/handlers/serverUptime";
import { saveUptimeProbes, pruneUptimeProbes, type UptimeProbeRow } from "../src/core/storage";

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.clearAllMocks(); resetUptimeRefusalsForTests(); });

const PORT = 443;

/** Seed the recorded history the way earlier calls would have: one row per probe, at a real instant. */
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
  it("a first call is three probes and publishes no percentage, saying what is missing", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const out = await handleServerUptime({ host: "first.example.com" });
    expect(out).toMatchObject({
      uptime_pct: null, sla_target_pct: null, compliant: null,
      uptime_sample_size: 3, uptime_sample_answered: 3, uptime_period_hours: 24,
      uptime_history_source: "this service's own recorded probes; no external monitor runs",
    });
    expect(out.note).toBe("3 recorded probes spanning 0 minutes over the last 24 h; an uptime percentage needs at least 30 probes spanning 6 h, so none is published.");
    // The sentence a judge reads carries no invented percentage on the same call.
    expect(String(out.answer)).not.toMatch(/% of \d+ probes up/);
  });

  it("a large sample spread over eight hours is a percentage, and compliance needs a target the caller named", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("spread.example.com", 37, 35, 8); // + the three this call makes = 40 probes, 38 healthy = 95%
    const out = await handleServerUptime({ host: "spread.example.com", sla_target: "90" });
    expect(out).toMatchObject({ uptime_pct: 95, uptime_sample_size: 40, uptime_sample_answered: 40, sla_target_pct: 90, compliant: true });
    expect(String(out.note)).toBe("38 of 40 recorded probes over the last 24 h answered with a 2xx or 3xx status: 95% up, measured by this service's own probes from "
      + `${out.uptime_window_from} to ${out.uptime_window_to}.`);
    expect(String(out.answer)).toContain(" Recorded over the last 24 h: 95% of 40 probes up.");

    // Each call records three more probes, so the sample moves: 41 of 43 is 95.35%, still under 99.9.
    const strict = await handleServerUptime({ host: "spread.example.com", sla_target: "99.9" });
    expect(strict).toMatchObject({ uptime_pct: 95.35, sla_target_pct: 99.9, compliant: false });

    const noTarget = await handleServerUptime({ host: "spread.example.com" });
    expect(noTarget).toMatchObject({ sla_target_pct: null, compliant: null });
    expect(noTarget.uptime_pct).not.toBeNull();
  });

  it("a big sample crammed into two minutes is still not a percentage", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    seed("crammed.example.com", 40, 40, 0.033); // forty probes inside two minutes
    const out = await handleServerUptime({ host: "crammed.example.com" });
    expect(out.uptime_pct).toBeNull();
    expect(out).toMatchObject({ uptime_sample_size: 43, sla_target_pct: null, compliant: null });
    expect(String(out.note)).toBe("43 recorded probes spanning 2 minutes over the last 24 h; an uptime percentage needs at least 30 probes spanning 6 h, so none is published.");
  });

  it("the period is the caller's when it is usable, the 24 h default otherwise", async () => {
    vi.mocked(measureGet).mockResolvedValue({ status: 200, latency_ms: 10 });
    const seven = await handleServerUptime({ host: "period.example.com", period_hours: "168" });
    expect(seven.uptime_period_hours).toBe(168);
    const nonsense = await handleServerUptime({ host: "period2.example.com", period_hours: "-4" });
    expect(nonsense.uptime_period_hours).toBe(24);
  });

  it("history is bounded: prune removes only probes older than the cutoff", async () => {
    const old = new Date(Date.now() - 40 * 86400000).toISOString();
    saveUptimeProbes([{ host: "old.example.com", port: 443, probed_at: old, answered: true, healthy: true, status_code: 200, latency_ms: 5, error: null }]);
    const removed = await pruneUptimeProbes(new Date(Date.now() - 30 * 86400000).toISOString());
    expect(removed).toBe(1);
  });
});
