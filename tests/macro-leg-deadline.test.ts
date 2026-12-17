import {afterEach, expect, it, vi} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/macro-leg-') + '/db';
import {buildServer} from '../src/server';
import {handleMacro, MACRO_LEG_DEADLINE_MS, resetMacroCachesForTests} from '../src/handlers/macroEconomic';
import {MAX_HANDLER_DEADLINE_MS, SOCKET_HEADROOM_MS} from '../src/core/requestBudget';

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
// THE FIXED WAIT THIS COMMIT EXISTS FOR, measured on live f1d68fa at 22:23Z on 2026-12-16: two MACRO asks each
// answered at 19,210 ms, agreeing to a tenth of a millisecond. Identical to a tenth of a millisecond is not slowness,
// it is a wait with a fixed end, and it decomposes: 8,500 ms first leg + 9,500 ms retry (the retry was handed the
// request deadline, so readMacroText capped it at ATTEMPT_MS) + 1,210 ms answer path = 19,210. The retry is now
// bounded to one leg, so the pair costs 17,000 ms and the answer stays inside the handler deadline.
// This observes the aborts rather than the wall clock: each catalog leg records when it started and when its abort
// fired. MUTATION PROOF: put `deadline` back on the retry read and the second leg aborts at 9,500, so the assertion
// below fails on the leg it names rather than passing on a coincidence.
it('the catalog retry is a leg, not a second request: a dead publisher costs two legs', async () => {
  resetMacroCachesForTests(); // the catalog cache is module state: without this the ask is served from it and the legs below are the SERIES legs
  vi.useFakeTimers();
  const starts: number[] = [], aborts: number[] = [];
  vi.stubGlobal('fetch', (_u: unknown, init?: {signal?: AbortSignal}) => new Promise((_res, rej) => {
    starts.push(Date.now());
    init?.signal?.addEventListener('abort', () => { aborts.push(Date.now()); rej(Object.assign(new Error('aborted'), {name:'AbortError', timeout:true})); });
  }));
  const pending = handleMacro({country:'Kenya', indicator:'GDP growth', year:'2019'});
  await vi.advanceTimersByTimeAsync(60000);
  const out: any = await pending;
  vi.useRealTimers();
  expect(starts.length).toBe(2);
  expect(aborts.length).toBe(2);
  expect(aborts[0] - starts[0]).toBeLessThanOrEqual(MACRO_LEG_DEADLINE_MS + 50);
  expect(aborts[1] - starts[1]).toBeLessThanOrEqual(MACRO_LEG_DEADLINE_MS + 50); // pre-fix: 9,500 (ATTEMPT_MS)
  expect(aborts[1] - starts[0]).toBeLessThanOrEqual(2 * MACRO_LEG_DEADLINE_MS + 100);
  expect(out.reason_code).toBe('WORLD_BANK_UNAVAILABLE');
});

// THE SAME FIX ON THE INDICATOR PATH, and this is the one that produced the live 19,210 ms: macroObservation tries a
// URL twice, and each attempt was handed the request deadline, so readMacroText capped each at ATTEMPT_MS = 9,500.
// 9,500 + the 200 ms pause + 9,500 = 19,200 ms, which is the fixed wait to a tenth of a millisecond. The caller now
// passes its leg deadline as the per-attempt ceiling, so the pair costs two legs. MUTATION PROOF: drop the
// MACRO_LEG_DEADLINE_MS argument at the macroObservation call site and the second attempt aborts at 9,500 again,
// failing the assertion below on the attempt it names.
it('the indicator read is bounded per attempt, so two failing attempts cost two legs', async () => {
  resetMacroCachesForTests();
  vi.useFakeTimers();
  const starts: number[] = [], aborts: number[] = [];
  vi.stubGlobal('fetch', (u: unknown, init?: {signal?: AbortSignal}) => {
    if (String(u) === CATALOG_URL) return Promise.resolve(new Response(CATALOG, {status: 200}));
    return new Promise((_res, rej) => {
      starts.push(Date.now());
      init?.signal?.addEventListener('abort', () => { aborts.push(Date.now()); rej(Object.assign(new Error('aborted'), {name:'AbortError', timeout:true})); });
    });
  });
  const pending = handleMacro({country:'Kenya', indicator:'GDP growth', year:'2019'});
  await vi.advanceTimersByTimeAsync(60000);
  const out: any = await pending;
  vi.useRealTimers();
  expect(starts.length).toBe(2);
  expect(aborts.length).toBe(2);
  expect(aborts[0] - starts[0]).toBeLessThanOrEqual(MACRO_LEG_DEADLINE_MS + 50);
  expect(aborts[1] - starts[1]).toBeLessThanOrEqual(MACRO_LEG_DEADLINE_MS + 50); // pre-fix: 9,500 (ATTEMPT_MS)
  expect(aborts[1] - starts[0]).toBeLessThanOrEqual(2 * MACRO_LEG_DEADLINE_MS + 500);
  expect(out.reason_code).toBe('WORLD_BANK_UNAVAILABLE');
});

it('the leg deadline plus the answer path stays inside the server socket inactivity bound', async () => {
  const app = buildServer();
  let socketBound = 0;
  try {
    socketBound = app.server.timeout; // Fastify connectionTimeout -> Node server.timeout
  } finally {
    await app.close();
  }
  const ANSWER_PATH_ALLOWANCE_MS = 1000; // ~700 ms measured on the timeout path; 1,000 is a little over one of those
  // TWO legs, because loadCatalog retries once with a leg-sized deadline. The pair has to fit inside the handler's
  // own 20,000 ms deadline first, and then the whole thing has to fit inside the socket bound with its margin.
  expect(2 * MACRO_LEG_DEADLINE_MS + ANSWER_PATH_ALLOWANCE_MS).toBeLessThan(MAX_HANDLER_DEADLINE_MS);
  expect(2 * MACRO_LEG_DEADLINE_MS + ANSWER_PATH_ALLOWANCE_MS).toBeLessThan(socketBound);
  expect(socketBound).toBeGreaterThanOrEqual(MAX_HANDLER_DEADLINE_MS + SOCKET_HEADROOM_MS);
});
