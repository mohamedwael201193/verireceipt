import {afterEach, expect, it, vi} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/macro-leg-') + '/db';
import {buildServer} from '../src/server';
import {handleMacro, MACRO_LEG_DEADLINE_MS} from '../src/handlers/macroEconomic';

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

// The property the commit exists for, asserted against the built server rather than as text: the leg has to end
// early enough that the answer path still lands inside the socket inactivity bound. This catches both directions -
// raising the leg, and the day someone LOWERS the socket timer - and it fails on the pre-fix server (10,000 ms
// socket against 8,500 + 1,500 = 10,000: an equal deadline races the destroy), which is what it is for.
// NOTE ON SHAPE: the assertion runs OUTSIDE any try/finally that returns. A `return` inside `finally` discards a
// pending throw, so a guard written that way cannot fire - verified by mutation, not by reading it.
it('the leg deadline plus the answer path stays inside the server socket inactivity bound', async () => {
  const app = buildServer();
  let socketBound = 0;
  try {
    socketBound = app.server.timeout; // Fastify connectionTimeout -> Node server.timeout
  } finally {
    await app.close();
  }
  const ANSWER_PATH_ALLOWANCE_MS = 1000; // ~700 ms measured on the timeout path; 1,000 is a little over one of those, leaving ~500 ms of true slack under a 10,000 ms socket
  expect(MACRO_LEG_DEADLINE_MS + ANSWER_PATH_ALLOWANCE_MS).toBeLessThan(socketBound);
});
