import {afterEach, expect, it, vi} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/macro-leg-') + '/db';
import {handleMacro} from '../src/handlers/macroEconomic';

const CATALOG_URL = 'https://api.worldbank.org/v2/country?format=json&per_page=400';
const CATALOG = JSON.stringify([{page:1},[{id:'KEN', iso2Code:'KE', name:'Kenya', region:{value:'Sub-Saharan Africa'}}]]);

afterEach(() => vi.unstubAllGlobals());

// The defect this pins, measured on live 4a280d9 at 08:19Z on 2026-12-16: a cold macro ask whose publisher leg
// did not answer produced an HTML 502 and no JSON at all. The leg deadline was 9,500 ms and the answer path after
// it (persisted-series read, answer, receipt) took about 0.7 s, so the answer landed at ~10.2 s - past the 10,000 ms
// socket inactivity timer in src/server.ts - and the fronting proxy answered HTML instead of us. Vanuatu answered
// 200 at 10.06 s; Lesotho died at 10.20 s; Aruba at 10.22 s.
it('a publisher leg that does not answer returns a JSON unverified answer naming the wait, never an unreachable claim', async () => {
  vi.stubGlobal('fetch', async (u: unknown) => {
    const s = String(u);
    if (s === CATALOG_URL) return new Response(CATALOG, {status: 200});
    // The indicator leg: the leg deadline fires and the abort surfaces as a timeout-class error.
    throw Object.assign(new Error('the operation was aborted'), {name: 'AbortError', timeout: true});
  });
  const out: any = await handleMacro({country: 'Kenya', indicator: 'GDP growth', year: '2019'});
  const text = JSON.stringify(out);
  expect(out.reason_code).toBe('WORLD_BANK_UNAVAILABLE');
  expect(out.rate_pct ?? null).toBeNull();
  expect(text).toContain('did not answer within 8500 ms');
  expect(text).not.toContain('is unreachable');
});
