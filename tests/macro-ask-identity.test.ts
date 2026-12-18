import { afterEach, describe, expect, it, vi } from "vitest";
import { recordRequestCompletion, resetRequestMetricsForTests } from "../src/core/requestMetrics";

/** A MACRO completion line must say WHICH macro was asked, because an answered ask that produced no score row cannot be
 *  diagnosed from the receipt (which records the series and country but not the year) or from the routing feed (which
 *  does not publish MACRO). The three parameters are logged as values only when each is already a bounded token. */
describe("MACRO ask identity on the completion line", () => {
  afterEach(() => { vi.restoreAllMocks(); resetRequestMetricsForTests(); });

  function capture(route: string, query: Record<string, unknown>): Record<string, unknown> {
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((l: unknown) => { lines.push(String(l)); });
    recordRequestCompletion(route, 200, 12, { query });
    const raw = lines.find((l) => l.includes("request_complete"));
    if (raw === undefined) throw new Error("no completion line");
    return JSON.parse(raw) as Record<string, unknown>;
  }

  it("logs the country code, the series id and the year as values", () => {
    const line = capture("/v1/macro", { country: "CI", indicator: "SL.UEM.TOTL.ZS", year: "2024" });
    expect(line.macro_country).toBe("CI");
    expect(line.macro_indicator).toBe("SL.UEM.TOTL.ZS");
    expect(line.macro_year).toBe(2024);
  });

  it("drops a country NAME rather than logging free text, and drops a year that is not four digits", () => {
    const line = capture("/v1/macro", { country: "Cote d'Ivoire", indicator: "unemployment rate", year: "last year" });
    expect(line).not.toHaveProperty("macro_country");
    expect(line).not.toHaveProperty("macro_indicator");
    expect(line).not.toHaveProperty("macro_year");
    expect(JSON.stringify(line)).not.toContain("Ivoire");
  });

  it("never emits the macro fields on another route", () => {
    const line = capture("/v1/dns", { country: "CI", indicator: "SL.UEM.TOTL.ZS", year: "2024" });
    expect(line).not.toHaveProperty("macro_country");
    expect(line).not.toHaveProperty("macro_indicator");
    expect(line).not.toHaveProperty("macro_year");
  });

  /** The hole the reviewer found: the shape test alone accepted a dot-separated string that is not a series id, so
   *  "john.smith.is.here" reached the log. The existing case above used a value with spaces, which is why it stayed
   *  green over the hole. This is the value that would have caught it. */
  it("drops a dot-separated indicator that is not in the World Bank catalog", () => {
    const line = capture("/v1/macro", { country: "CI", indicator: "john.smith.is.here", year: "2024" });
    expect(line).not.toHaveProperty("macro_indicator");
    expect(JSON.stringify(line)).not.toContain("john");
  });

  it("logs a catalog series id in the catalog's canonical upper case when the ask is lower case", () => {
    const line = capture("/v1/macro", { country: "CI", indicator: "sl.uem.totl.zs", year: "2024" });
    expect(line.macro_indicator).toBe("SL.UEM.TOTL.ZS");
  });
});
