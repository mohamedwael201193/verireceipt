// 2026-12-21: every named-year United States series answered no_data with "no data published for the requested
// observation", and the publisher had published it. src/handlers/macroEconomic.ts built /country/US/ from the 2-letter
// code, and the World Bank serves that path as a ONE-ROW series (2025 only) while /country/USA/ serves all 66 rows.
// Measured live: /country/US/ total 1, /country/USA/ total 66 with 2023 = 27,811,517,000,000.
//
// It was US-only - CN, GB, EG, JP and DE answer 66 rows on either spelling - which is why it survived: an unqualified
// latest ask reads correctly off that single 2025 row, and only a named year bites.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => {}), storageBackend: () => 'postgres' }));
import { handleMacro, resetMacroCachesForTests } from '../src/handlers/macroEconomic';

const CAT = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
/** The USA GDP series in the publisher's own shape, trimmed to the rows that matter here. */
// The publisher returns [meta, rows], not [meta, row, row, ...] - a flat array is what made the first version of this
// fixture fail, and it is the same shape the handler's own parser requires (data[1] must be the array).
const USA_ROWS = [['2025', 30769700000000], ['2024', 29298013000000], ['2023', 27811517000000], ['2022', 26054614000000]]
  .map(([date, value]) => ({
    indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
    country: { id: 'US', value: 'United States' }, countryiso3code: 'USA', date, value, unit: '', obs_status: '', decimal: 0,
  }));
const USA_SERIES = JSON.stringify([{ page: 1, pages: 1, per_page: 100, total: USA_ROWS.length }, USA_ROWS]);
afterEach(() => { vi.unstubAllGlobals(); resetMacroCachesForTests(); });

function drive(country: string, year?: string) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (u: unknown) => {
    urls.push(String(u));
    return new Response(String(u).includes('/indicator/') ? USA_SERIES : CAT);
  });
  return { urls, run: () => handleMacro(year === undefined ? { indicator: 'gdp', country } : { indicator: 'gdp', country, year }) };
}

describe('the United States resolves by its ISO3 code', () => {
  it('a named-year US GDP ask asks /country/USA/ and answers the published figure', async () => {
    const { urls, run } = drive('United States', '2023');
    const out = (await run()) as Record<string, unknown>;
    const series = urls.filter((u) => u.includes('/indicator/'));
    expect(series).toHaveLength(1);
    expect(series[0]).toContain('/country/USA/');
    expect(series[0]).not.toContain('/country/US/');
    expect(out.verdict).toBe('verified');
    expect(String(out.answer)).toContain('27811517000000');
    expect(String(out.answer)).not.toContain('no data published');
  });

  it('the same ask under "USA" and "United States of America" also asks /country/USA/', async () => {
    for (const name of ['USA', 'United States of America']) {
      resetMacroCachesForTests(); // the observation cache is keyed by URL: without this the second name is served from the first
      const { urls, run } = drive(name, '2023');
      await run();
      expect(urls.filter((u) => u.includes('/indicator/'))[0], name).toContain('/country/USA/');
    }
  });

  it('a latest US ask is unchanged in substance: it still reads the 2025 row', async () => {
    const { run } = drive('United States');
    const out = (await run()) as Record<string, unknown>;
    expect(String(out.answer)).toContain('30769700000000');
  });

  it('an aggregate still uses its catalog id, never an ISO3 country code', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: unknown) => {
      urls.push(String(u));
      return new Response(String(u).includes('/indicator/') ? USA_SERIES : CAT);
    });
    const out = (await handleMacro({ indicator: 'gdp', country: 'World', year: '2023' })) as Record<string, unknown>;
    const series = urls.filter((u) => u.includes('/indicator/'));
    if (series.length) expect(series[0]).toContain('/country/WLD/');
    expect(String(out.answer)).toContain('World Bank aggregate');
  });
});
