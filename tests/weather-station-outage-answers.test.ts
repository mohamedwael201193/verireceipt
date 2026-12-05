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
  it.each([
    "Longreach, Queensland, Australia",
    "LRE",
    "-23.44,144.25",
  ])("an outage on %s still answers rather than failing the request", async (location) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const { out, err } = await call(location);
    expect(err).toBeNull();
    expect(typeof out.reason_code).toBe("string");
    expect(out.temperature_c ?? null).toBeNull();
  });
});
