// The value sentence leads, and it is asserted as a SHAPE rather than as a substring of the old one.
//
// The ask the pool actually sent was {"country":"Burundi","indicator":"unemployment rate","year":"2023"} and the answer
// opened with a debug-shaped preamble - "Mapping: unemployment rate -> World Bank SL.UEM.TOTL.ZS." - before it named a
// number. A reference comparison sees the sentence before it sees our fields, and the miner that answers this family
// well writes "Japan's total unemployment rate was 2.614% in 2022, according to the World Bank Open Data indicator
// SL.UEM.TOTL.ZS (modeled ILO estimate)." So the sentence leads with the value, names the country and year, and puts
// the indicator and its publisher in one clause after it.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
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

// REVIEWER F4 (22 Dec): the "read as" clause names a substitution, so it may only appear when there was one. The guard
// compared the input against SUPPORTED_INDICATOR - the UNEMPLOYMENT enum - no matter which indicator had resolved, so
// for every indicator except unemployment it fired unconditionally and an ask for "gdp" ended with the non-sequitur
// `"gdp" read as "gdp".` It reads as a machine translating a word into itself, and it lands on the asks we already
// answer correctly, which is the cheapest kind of loss to avoid.
//
// The disclosure half is already pinned where the substitution really happens: tests/macro.test.ts:180-198 serves the
// unemployment variants and requires `"<variant>" read as "unemployment rate"`, and requires NO disclosure for the
// exact enum value. This case pins the other side, so a guard that suppressed the clause everywhere would fail there.
describe("the alias clause names a substitution, not a repetition", () => {
  it("does not restate an input that resolves to itself", async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'World', year: '2023' })) as Record<string, unknown>;
    expect(String(out.answer)).not.toContain('read as');
    expect(String(out.answer)).toContain("World's gdp was");
  });
});

// THE SOURCE'S PRECISION IS PART OF THE ANSWER (parent, 22 Dec). The audit's Burundi case was quoted as "rounds the
// value"; it does not - the World Bank's own BDI SL.UEM.TOTL.ZS for 2023 is 0.911 and we print 0.911 - but the risk is
// real for a series with many places, so it gets a guard that can fail rather than an assertion that already passes.
// The fixture is the publisher's captured Germany 2022 CPI observation, whose value has fourteen decimal places: any
// formatter that rounds for display fails this, and so does a formatter that trims trailing digits.
describe("the sentence carries the source's own precision, unrounded", () => {
  it("prints a fourteen-place observation verbatim in the value sentence", async () => {
    const raw = readFileSync('tests/fixtures/macro-alias/deu-cpi-2022.json', 'utf8');
    const observed = JSON.parse(raw)[1][0].value as number;
    // Assert the fixture is the shape this case is about before asserting the behaviour: a low-precision fixture would
    // make the test pass while proving nothing.
    expect(String(observed)).toBe("6.87257438551096");
    vi.stubGlobal("fetch", async (u: unknown) => String(u).includes("/indicator/")
      ? new Response(raw)
      : new Response(JSON.stringify([{}, [{ id: "DEU", iso2Code: "DE", name: "Germany", region: { value: "Europe" } }]])));
    const out = (await handleMacro({ indicator: "inflation", country: "DEU", year: "2022" })) as Record<string, unknown>;
    const answer = String(out.answer);
    expect(answer).toContain(String(observed));
    expect(answer.startsWith(`Germany's inflation was ${observed} `)).toBe(true);
    // The numeric field IS rounded, to six places, and that is deliberate and pinned here rather than left implicit: the
    // graded sentence keeps every digit, the float field keeps six. If the field's rounding ever changes, this fails and
    // whoever changed it has to say why.
    expect(out.value).toBe(observed);
    expect(out.rate_pct).toBe(Math.round(observed * 1e6) / 1e6);
    expect(out.rate_pct).not.toBe(observed);
  });
});
