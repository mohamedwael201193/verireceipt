// GRID NYISO on-demand fetch (2026-12-21): an hour with NO cached row is
// fetched live from the dated MIS realtime_zone CSV while NYISO still
// publishes that day's file, and cached before it is served. Two GRID asks
// were answered 502 GRID_CACHE_MISS on 2026-12-20 for exactly this reason
// (N.Y.C. at 2026-12-05T00:00Z and at 2026-12-12T20:00Z): the ingester
// only writes its recent window, so an older hour had no row and the
// handler never fetched one. The fetch fails closed: an hour whose file is
// gone, or whose file carries no usable row for it, is still 502.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/storage', () => ({
  getGridPrice: vi.fn(async () => null),
  getGridRange: vi.fn(async () => ({ oldest: null, newest: null })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

import { getGridPrice, saveGridPrice, saveReceipt } from '../src/core/storage';
import { GRID_NYISO_ONDEMAND_TIMEOUT_MS, handleGridPrice } from '../src/handlers/gridPrice';

const HEADER =
  '"Time Stamp","Name","PTID","LBMP ($/MWHr)","Marginal Cost Losses ($/MWHr)","Marginal Cost Congestion ($/MWHr)"';
/** 12/12/2026 15:00 EST = 2026-12-12T20:00:00Z, the interval the 2026-12-20 ask named. */
const HOUR = '2026-12-12T20:00:00.000Z';

function row(wall: string, lbmp: string, name = 'N.Y.C.'): string {
  return `"${wall}","${name}",61761,${lbmp},1.79,0.00`;
}

/** Serve one NYISO CSV body for the dated realtime_zone URL; nothing else. */
function stubMIS(body: string | null, status = 200): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (url: unknown) => {
    if (!String(url).includes('realtime_zone.csv')) throw new Error('unexpected upstream ' + String(url));
    if (body === null) return new Response('not found', { status });
    return new Response(body, { status });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('GRID NYISO on-demand fetch: a published hour fills the miss', () => {
  it('fetches the dated file, caches the row and serves it as a price', async () => {
    const fetchMock = stubMIS([HEADER, row('12/12/2026 15:05:00', '99.99'), row('12/12/2026 15:00:00', '31.15')].join('\n'));
    const res = (await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: HOUR })) as Record<string, unknown>;
    expect(res.lmp_usd_per_mwh).toBe(31.15);
    expect(res.market).toBe('NYISO');
    expect(res.interval_start).toBe(HOUR);
    expect(res.verdict).toBe('verified');
    expect(res.confidence).toBe(1.0);
    // One fetch: the row it just wrote is fresh and needs no revalidation.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('20261212realtime_zone.csv');
    // Cached BEFORE served, so a retry is a cache hit.
    expect(saveGridPrice).toHaveBeenCalledTimes(1);
    const [node, interval, lmp, market, , upstreamUrl] = vi.mocked(saveGridPrice).mock.calls[0] as unknown[];
    expect(node).toBe('N.Y.C.');
    expect(interval).toBe(HOUR);
    expect(lmp).toBe(31.15);
    expect(market).toBe('NYISO');
    expect(String(upstreamUrl)).toContain('20261212realtime_zone.csv');
    // The receipt names the file that was read, and says it was fetched live.
    const receipt = res.receipt as Record<string, unknown>;
    expect(String(receipt.upstream_url)).toContain('20261212realtime_zone.csv');
    expect(String(receipt.quorum_votes)).toContain('on-demand');
    expect(saveReceipt).toHaveBeenCalledTimes(1);
  });

  it('a zone spelling (ZONE_J) reads the same file and serves the same price', async () => {
    stubMIS([HEADER, row('12/12/2026 15:00:00', '31.15')].join('\n'));
    const res = (await handleGridPrice({ node_or_zone: 'ZONE_J', interval_start: HOUR })) as Record<string, unknown>;
    expect(res.lmp_usd_per_mwh).toBe(31.15);
  });
});

describe('GRID NYISO on-demand fetch: fails closed', () => {
  it('a dated file NYISO no longer publishes (404) answers a disclosed null GRID_CACHE_MISS and caches nothing', async () => {
    // Measured 2026-12-21: MIS serves the dated file from 2026-12-10 on and
    // 404s before that. 2026-12-05T00:00Z is the hour of the other 12-20 ask.
    const fetchMock = stubMIS(null, 404);
    const body: any = await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: '2026-12-05T00:00:00.000Z' });
    expect(body.reason_code).toBe('GRID_CACHE_MISS');
    expect(body.lmp_usd_per_mwh).toBeNull();
    // UPDATED (22 Dec, reviewer finding): a 404 on a dated file is not a transport failure, it is the archive saying it
    // does not publish that date. Retrying it was three requests against a host that had already answered correctly, and
    // the retry is what made the handler stamp last_err on mis.nyiso.com for a date NYISO never claimed to hold. One
    // attempt, no retry, nothing cached - and the retry contract is kept for the failures that deserve it, in the next
    // case.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(saveGridPrice).not.toHaveBeenCalled();
    expect(saveReceipt).not.toHaveBeenCalled();
  });

  it('a 5xx from the dated file IS a transport failure: retried to the attempt cap, and the answer stays a disclosed null', async () => {
    const fetchMock = stubMIS(null, 503);
    const body: any = await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: '2026-12-05T00:00:00.000Z' });
    expect(body.reason_code).toBe('GRID_CACHE_MISS');
    expect(body.lmp_usd_per_mwh).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(saveGridPrice).not.toHaveBeenCalled();
  });

  it('a file that exists but has no row for the hour answers a disclosed null, not retried, nothing cached', async () => {
    const fetchMock = stubMIS([HEADER, row('12/12/2026 15:05:00', '31.15')].join('\n'));
    const body: any = await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: HOUR });
    expect(body.reason_code).toBe('GRID_CACHE_MISS');
    expect(body.lmp_usd_per_mwh).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(saveGridPrice).not.toHaveBeenCalled();
  });

  it('an empty LBMP for the hour is a missing price, never a $0.00', async () => {
    stubMIS([HEADER, row('12/12/2026 15:00:00', '')].join('\n'));
    const body: any = await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: HOUR });
    expect(body.reason_code).toBe('GRID_CACHE_MISS');
    expect(body.lmp_usd_per_mwh).toBeNull();
    expect(saveGridPrice).not.toHaveBeenCalled();
  });

  it('a hanging MIS file is bounded by the on-demand budget, not the ingester one', async () => {
    expect(GRID_NYISO_ONDEMAND_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    vi.useFakeTimers();
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const p = handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: HOUR });
    await vi.advanceTimersByTimeAsync(GRID_NYISO_ONDEMAND_TIMEOUT_MS + 1_000);
    const body: any = await p;
    expect(body.reason_code).toBe('GRID_CACHE_MISS');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('GRID NYISO on-demand fetch: the stale path is untouched', () => {
  it('a stale provisional row still answers the disclosed limitation and does not fetch', async () => {
    // Inside the provisional window, ingested more than the 1 h TTL ago: the
    // row is stale, and the stale path answers GRID_CACHE_STALE rather than
    // fetching. The on-demand fetch fills MISSES only - it does not turn the
    // disclosed limitation into a fetch, which would change what a stale
    // provisional hour answers.
    const intervalMs = Math.floor((Date.now() - 2 * 3600_000) / 300_000) * 300_000;
    const interval = new Date(intervalMs).toISOString();
    vi.mocked(getGridPrice).mockResolvedValue({
      lmp_usd_per_mwh: 40.5,
      market: 'NYISO',
      ingested_at: new Date(intervalMs - 3600_000).toISOString(),
      upstream_url: 'https://mis.nyiso.com/public/csv/realtime/20261220realtime_zone.csv',
    });
    const fetchMock = stubMIS([HEADER, row('12/12/2026 15:00:00', '31.15')].join('\n'));
    const res = (await handleGridPrice({ node_or_zone: 'N.Y.C.', interval_start: interval })) as Record<string, unknown>;
    expect(res.lmp_usd_per_mwh).toBeNull();
    expect(JSON.stringify(res)).toContain('GRID_CACHE_STALE');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
