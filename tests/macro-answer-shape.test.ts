// The value sentence leads, and it is asserted as a SHAPE rather than as a substring of the old one.
//
// The ask the pool actually sent was {"country":"Burundi","indicator":"unemployment rate","year":"2023"} and the answer
// opened with a debug-shaped preamble - "Mapping: unemployment rate -> World Bank SL.UEM.TOTL.ZS." - before it named a
// number. A reference comparison sees the sentence before it sees our fields, and the miner that answers this family
// well writes "Japan's total unemployment rate was 2.614% in 2022, according to the World Bank Open Data indicator
// SL.UEM.TOTL.ZS (modeled ILO estimate)." So the sentence leads with the value, names the country and year, and puts
// the indicator and its publisher in one clause after it.
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { handleMacro, resetMacroCachesForTests } from "../src/handlers/macroEconomic";

const catalog = JSON.stringify([{}, [{ id: "BDI", iso2Code: "BI", name: "Burundi", region: { value: "Sub-Saharan Africa" } }]]);
function observation(indicatorId: string, value: string, year: string): string {
  return JSON.stringify([
    { page: 1, pages: 1, per_page: 100, total: 1 },
    [{ indicator: { id: indicatorId, value: "x" }, country: { id: "BI", value: "Burundi" }, countryiso3code: "BDI", date: year, value: Number(value), unit: "", obs_status: "", decimal: 3 }],
  ]);
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetMacroCachesForTests(); });

it("the Burundi ask produces the value sentence, with no Mapping preamble", async () => {
  vi.stubGlobal("fetch", async (url: unknown) =>
    new Response(String(url).includes("/indicator/") ? observation("SL.UEM.TOTL.ZS", "0.911", "2023") : catalog));
  const out = await handleMacro({ country: "BDI", indicator: "unemployment rate", year: "2023" });
  const answer = String(out.answer);
  // The shape, anchored: value first, country and year named, publisher and series in one clause after it.
  expect(answer).toMatch(/^Burundi's total unemployment rate was 0\.911 % of total labor force in 2023, according to World Bank Open Data indicator SL\.UEM\.TOTL\.ZS \(modeled ILO estimate\)\./);
  // And the defect that was there: no debug preamble in front of the number.
  expect(answer).not.toContain("Mapping:");
  expect(answer.indexOf("0.911")).toBeLessThan(answer.indexOf("World Bank Open Data indicator"));
});

it("a non-numeric indicator keeps the same shape", async () => {
  vi.stubGlobal("fetch", async (url: unknown) =>
    new Response(String(url).includes("/indicator/") ? observation("NY.GDP.MKTP.CD", "2637000000", "2023") : catalog));
  const out = await handleMacro({ country: "BDI", indicator: "gdp", year: "2023" });
  expect(String(out.answer)).toMatch(/^Burundi's gdp was 2637000000 current US dollars in 2023, according to World Bank Open Data indicator NY\.GDP\.MKTP\.CD\./);
});

it("a name ending in s takes the possessive without the doubled s", async () => {
  const catalogUS = JSON.stringify([{}, [{ id: "USA", iso2Code: "US", name: "United States", region: { value: "North America" } }]]);
  vi.stubGlobal("fetch", async (url: unknown) =>
    new Response(String(url).includes("/indicator/")
      ? JSON.stringify([{}, [{ indicator: { id: "NY.GDP.MKTP.CD" }, country: { id: "US", value: "United States" }, countryiso3code: "USA", date: "2023", value: 27360000000000, unit: "" }]])
      : catalogUS));
  const out = await handleMacro({ country: "USA", indicator: "gdp", year: "2023" });
  expect(String(out.answer)).toMatch(/^United States' gdp was/);
});
