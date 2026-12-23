// THE REQUEST PATH CARRIES ONE TIMEOUT, NOT THREE NUMBERS (2026-12-23). fetchNyisoRtLbmp defaults to timeoutMs =
// 120_000, an ingester budget. The post-close NYISO revalidation call site passed no timeout at all, so a hung MIS
// file on a dated ask held the request open for the ingester's two minutes and then answered a null. The constant
// existed and one call site used it, which is exactly why this looked done.
//
// The assertion is about the CALL SITE, not the constant: reverting the third argument makes this test hang past the
// window it measures, so a grep for GRID_NYISO_ONDEMAND_TIMEOUT_MS cannot pass it.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/storage', () => ({
  getGridPrice: vi.fn(async () => null),
  getGridRange: vi.fn(async () => ({ oldest: null, newest: null })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

import { getGridPrice } from '../src/core/storage';
import { GRID_NYISO_ONDEMAND_TIMEOUT_MS, handleGridPrice } from '../src/handlers/gridPrice';

/** An hour that closed long ago, so the cached row is not stale for ageing but does need revalidation. */
const HOUR = '2026-12-12T20:00:00.000Z';
const CACHED = {
  node_or_zone: 'N.Y.C.', interval_start: HOUR, lmp_usd_per_mwh: 31.15, market: 'NYISO',
  ingested_at: '2026-12-12T19:00:00.000Z', upstream_url: 'https://mis.nyiso.com/x.csv',
};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('the NYISO revalidation call site passes the request bound', () => {
  it('a hung MIS fetch on the revalidation path is cut at the scoped bound, not the ingester default', async () => {
    expect(GRID_NYISO_ONDEMAND_TIMEOUT_MS).toBe(20_000);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    vi.mocked(getGridPrice).mockResolvedValue(CACHED as never);
    const fetchMock = vi.fn((_url: unknown, init: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
      // A fetch that hangs until the caller's own abort fires: this is the shape the bound exists for.
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    vi.stubGlobal('fetch', fetchMock);

    let settled = false;
    const call = handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: HOUR })
      .then((r) => { settled = true; return r; }, (e) => { settled = true; throw e; });

    // One second inside the scoped bound: the request must still be open, and it must have tried.
    await vi.advanceTimersByTimeAsync(GRID_NYISO_ONDEMAND_TIMEOUT_MS - 1_000);
    expect(fetchMock).toHaveBeenCalled();
    expect(settled).toBe(false);

    // Two seconds past it: the request must be over. With the 120 s default this still has 99 seconds to run.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(true);
    await call.catch(() => undefined);
  });
});
