import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const warm = vi.hoisted(() => ({ fn: vi.fn() }));
// The warm function is a labelled test double here: the job's scheduling is under test.
vi.mock("../src/handlers/sanctionsScreening", () => ({ warmSanctionsLists: warm.fn }));
import { startSanctionsWarm, stopSanctionsWarm, SANCTIONS_WARM_INTERVAL_MS } from "../src/jobs/sanctionsWarm";
const MIN = 60 * 1000;
beforeEach(() => { vi.useFakeTimers(); warm.fn.mockReset(); });
afterEach(() => { stopSanctionsWarm(); vi.useRealTimers(); });
const triggers = () => warm.fn.mock.calls.map((c) => c[0]);

describe("sanctions warm job", () => {
  it("warms once at boot without blocking, timer is unref'd, refreshes every 5.5 h", async () => {
    warm.fn.mockResolvedValue("ok");
    const timer = startSanctionsWarm();
    expect(timer.hasRef()).toBe(false);
    expect(SANCTIONS_WARM_INTERVAL_MS).toBe(5.5 * 60 * MIN);
    await vi.advanceTimersByTimeAsync(0);
    expect(triggers()).toEqual(["boot"]);
    await vi.advanceTimersByTimeAsync(5.5 * 60 * MIN - 1);
    expect(triggers()).toEqual(["boot"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(triggers()).toEqual(["boot", "refresh"]);
  });
  it("the retry timer is unref'd too", async () => {
    warm.fn.mockResolvedValue("failed");
    const spy = vi.spyOn(globalThis, "setTimeout");
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(0);
    const retry = spy.mock.results.map((r) => r.value as NodeJS.Timeout).filter((t) => t && typeof t.hasRef === "function");
    expect(retry.length).toBeGreaterThan(0);
    for (const t of retry) expect(t.hasRef()).toBe(false);
    spy.mockRestore();
  });
  it("start is idempotent", async () => {
    warm.fn.mockResolvedValue("ok");
    const a = startSanctionsWarm(); const b = startSanctionsWarm();
    expect(a).toBe(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(warm.fn).toHaveBeenCalledTimes(1);
  });
  it("failure retries after 60 s, at most 3 in a row, then waits for the normal interval", async () => {
    warm.fn.mockResolvedValue("failed");
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(triggers()).toEqual(["boot"]);
    await vi.advanceTimersByTimeAsync(60 * 1000 - 1);
    expect(warm.fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(triggers()).toEqual(["boot", "retry"]);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(triggers()).toEqual(["boot", "retry", "retry", "retry"]);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(warm.fn).toHaveBeenCalledTimes(4); // capped
    await vi.advanceTimersByTimeAsync(5.5 * 60 * MIN);
    expect(triggers()[4]).toBe("refresh");
  });
  it("a success resets the retry streak", async () => {
    warm.fn.mockResolvedValueOnce("failed").mockResolvedValueOnce("ok").mockResolvedValue("failed");
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(triggers()).toEqual(["boot", "retry"]);
    await vi.advanceTimersByTimeAsync(5.5 * 60 * MIN);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    // 1 retry before the ok, then after the failed refresh a full run of 3 retries (not capped by the earlier one)
    expect(triggers().filter((t) => t === "retry").length).toBe(1 + 3);
  });
  it("overlap guard: a refresh while the previous warm is still running is skipped", async () => {
    let release!: (v: "ok") => void;
    warm.fn.mockImplementationOnce(() => new Promise<"ok">((r) => { release = r; }));
    warm.fn.mockResolvedValue("ok");
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(5.5 * 60 * MIN + 1000);
    expect(warm.fn).toHaveBeenCalledTimes(1);
    release("ok");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5.5 * 60 * MIN);
    expect(warm.fn).toHaveBeenCalledTimes(2);
  });
  it("stop clears the interval and a pending retry", async () => {
    warm.fn.mockResolvedValue("failed");
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(0);
    stopSanctionsWarm();
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(warm.fn).toHaveBeenCalledTimes(1);
  });
  it("stop while a warm is running prevents a retry from being scheduled", async () => {
    let release!: (v: "failed") => void;
    warm.fn.mockImplementationOnce(() => new Promise<"failed">((r) => { release = r; }));
    startSanctionsWarm();
    await vi.advanceTimersByTimeAsync(0);
    stopSanctionsWarm();
    release("failed");
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(warm.fn).toHaveBeenCalledTimes(1);
  });
});
