// GRID request-path budget (2026-12-21): no fetch on a GRID request path may
// run on an ingester default.
//
// WHAT WAS WRONG: fetchCaisoDamLmp and fetchNyisoRtLbmp default to a 120 s
// budget because a background ingester may spend that long on a source. The
// handler's post-close revalidation calls passed NO budget, so they inherited
// it ON THE REQUEST PATH: a hung upstream could hold a scored GRID ask open
// for two minutes, which is the difference between a slow row and no row.
// MISO and ERCOT were bounded only by fetchText's own ingester default - the
// same class of accident, one default away from drifting.
//
// WHAT THIS PINS: every revalidation call site passes the single
// GRID_REQUEST_FETCH_TIMEOUT_MS, and a revalidation that hangs settles at
// that budget instead of the 120 s default. Remove the argument at any call
// site and the matching test here fails: the seam test sees the default, and
// the behavioural test never settles inside the budget.
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stored: { row: null as Record<string, unknown> | null },
  calls: {
    caiso: vi.fn(),
    miso: vi.fn(),
    ercot: vi.fn(),
    nyiso: vi.fn(),
  },
}));

vi.mock('../src/core/storage', () => ({
  getGridPrice: vi.fn(async () => h.stored.row),
  getGridRange: vi.fn(async () => ({ oldest: null, newest: null })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

vi.mock('../src/jobs/gridIngester', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/jobs/gridIngester')>();
  return {
    ...actual,
    fetchCaisoDamLmp: (...args: unknown[]) => h.calls.caiso(...args),
    fetchMisoDaLmp: (...args: unknown[]) => h.calls.miso(...args),
    fetchErcotDamSpp: (...args: unknown[]) => h.calls.ercot(...args),
    fetchNyisoRtLbmp: (...args: unknown[]) => h.calls.nyiso(...args),
  };
});

import { GRID_REQUEST_FETCH_TIMEOUT_MS, handleGridPrice } from '../src/handlers/gridPrice';

/** A settled hour (far past every provisional close) whose row was ingested
 *  BEFORE that close: needsGridRevalidation() is true, so the handler takes
 *  the post-close revalidation path for its market. */
const INTERVAL = '2026-09-13T14:00:00.000Z';
const INGESTED_BEFORE_CLOSE = '2026-09-13T15:00:00.000Z';

const CASES = [
  { market: 'CAISO', node: 'TH_SP15_GEN-APND', seam: 'caiso' as const },
  { market: 'MISO', node: 'ARKANSAS.HUB', seam: 'miso' as const },
  { market: 'ERCOT', node: 'HB_NORTH', seam: 'ercot' as const },
  { market: 'NYISO', node: 'ZONE_A', seam: 'nyiso' as const },
];

function seedRow(market: string): void {
  h.stored.row = {
    lmp_usd_per_mwh: 42.5,
    market,
    ingested_at: INGESTED_BEFORE_CLOSE,
    upstream_url: 'https://example.invalid/seed-' + market.toLowerCase(),
  };
}

afterEach(() => {
  h.stored.row = null;
  for (const fn of Object.values(h.calls)) fn.mockReset();
  vi.useRealTimers();
});

describe('GRID request path: the revalidation fetch carries the request budget', () => {
  it('the budget is a request budget, not an ingester one', () => {
    // A scored ask cannot wait two minutes for an answer.
    expect(GRID_REQUEST_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  for (const c of CASES) {
    it(c.market + ' revalidation is issued with the request budget, not the 120 s default', async () => {
      seedRow(c.market);
      h.calls[c.seam].mockResolvedValue(null);
      await handleGridPrice({ node_or_zone: c.node, interval_start: INTERVAL });
      expect(h.calls[c.seam]).toHaveBeenCalledTimes(1);
      const [node, interval, budget] = h.calls[c.seam].mock.calls[0];
      expect(node).toBe(c.node);
      expect(interval).toBe(INTERVAL);
      // The whole point: an explicit budget, not the callee's 120 s default.
      expect(budget).toBe(GRID_REQUEST_FETCH_TIMEOUT_MS);
    });
  }
});

describe('GRID request path: a hung revalidation settles at the request budget', () => {
  it('NYISO revalidation that hangs answers the disclosed limitation inside the budget', async () => {
    seedRow('NYISO');
    // A fake that honours the budget it is given, exactly like the real
    // fetchNyisoRtLbmp (which shares its budget across retries). If the
    // handler passed no budget, this would use 120 s and the test would
    // hang rather than settle after the request budget.
    h.calls.nyiso.mockImplementation(
      (_node: string, _interval: string, timeoutMs = 120_000) =>
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('upstream timed out')), timeoutMs)),
    );
    vi.useFakeTimers();
    const p = handleGridPrice({ node_or_zone: 'ZONE_A', interval_start: INTERVAL });
    await vi.advanceTimersByTimeAsync(GRID_REQUEST_FETCH_TIMEOUT_MS + 1_000);
    const res = (await p) as Record<string, unknown>;
    expect(h.calls.nyiso).toHaveBeenCalledTimes(1);
    // Failed revalidation: the cached price is served but never labelled
    // verified / 1.0, and the answer says the re-check did not confirm it.
    expect(res.lmp_usd_per_mwh).toBe(42.5);
    expect(res.verdict).toBe('unverified');
    expect(res.confidence).toBe(0.5);
  });
});
