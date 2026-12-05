import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleServerUptime, resetUptimeRefusalsForTests } from "../src/handlers/serverUptime";

beforeEach(() => { resetUptimeRefusalsForTests(); });
afterEach(() => { vi.unstubAllGlobals(); });

const over = "https://example.com/" + "a".repeat(300); // 320 characters

describe("SERVER_UPTIME_MONITOR_GENERAL target length", () => {
  it("answers a target past the length limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleServerUptime({ host: over });
    expect(r.guard_code).toBe("URL_TOO_LONG");
    expect(r.status).toBe("not_measured");
    expect(r.reachable_now).toBeNull();
    expect(r.http_status).toBeNull();
    expect(r.latency_ms).toBeNull();
    expect(r.http_attempted).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });
  it("names the limit and never repeats the target", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleServerUptime({ host: over });
    expect(String(r.answer)).toContain("longer than the 300 characters this check reads");
    expect(String(r.answer)).toContain("not shortened");
    expect(JSON.stringify(r)).not.toContain("aaaaaaaaaa");
  });
  it("does not treat a target at the limit as too long", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const at = "https://example.com/" + "a".repeat(279); // 299 characters
    let out: any = null; let err: any = null;
    try { out = await handleServerUptime({ host: at }); } catch (error) { err = error; }
    expect(out?.guard_code).not.toBe("URL_TOO_LONG");
    expect(String(err?.code ?? "")).not.toBe("URL_TOO_LONG");
  });
});
