// A judge payload naming a real place must not get a 5xx when a station or feed is
// unreachable: the handler converts every such error into a 200 that claims nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleWeatherCheck } from "../src/handlers/weatherCheck";

afterEach(() => { vi.unstubAllGlobals(); });

async function call(location: string) {
  let out: any = null; let err: any = null;
  try { out = await handleWeatherCheck({ location }); } catch (e) { err = e; }
  return { out, err };
}

describe("WEATHER_CHECK_TEMPERATURE station and feed outages", () => {
  it("a METAR feed outage answers with the sources named as unread, not a 5xx", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const { out, err } = await call("Longreach, Queensland, Australia");
    expect(err).toBeNull();
    expect(out.reason_code).toBe("WEATHER_SOURCES_UNAVAILABLE");
    expect(out.temperature_c).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.verdict).toBe("unverified");
    expect(String(out.answer)).toContain("no temperature was measured");
  });
  // Each shape is pinned to the code it actually takes, so a shape that answered WEATHER_UNAVAILABLE
  // (a different stage) cannot pass this test as if it had reached the sources stage.
  it.each([
    ["Longreach, Queensland, Australia", "WEATHER_SOURCES_UNAVAILABLE"],
    ["LRE", "WEATHER_SOURCES_UNAVAILABLE"],
    ["-23.44,144.25", "WEATHER_SOURCES_UNAVAILABLE"],
  ])("an outage on %s still answers rather than failing the request", async (location, code) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const { out, err } = await call(location);
    expect(err).toBeNull();
    expect(out.reason_code).toBe(code);
    expect(out.reason_code).not.toBe("WEATHER_UNAVAILABLE");
    expect(String(out.answer)).toContain("the weather sources could not be read: an upstream did not answer or answered unusably");
    expect(out.temperature_c ?? null).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.receipt_stored).toBe(false);
  });
});
