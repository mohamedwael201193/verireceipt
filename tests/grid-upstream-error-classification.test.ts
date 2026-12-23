// AN OUT-OF-ARCHIVE DATE IS NOT A HOST FAILURE (reviewer finding, 22 Dec 2026).
//
// The handler recorded GRID_CACHE_MISS against the zone's upstream whenever a live fetch had been ATTEMPTED and the row
// was still missing - including when the source had answered correctly with a 404 for a date it does not publish. MIS
// keeps roughly the last ten days of dated realtime_zone CSVs, so every ask for an older day stamped last_err on
// mis.nyiso.com, and /health is a surface both the pool and the reviewers read. A false health signal, not a functional
// fault - but the kind that makes every later diagnosis wrong.
//
// The two cases below are the pair that matters: a 404 records nothing, a 500 records.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/storage', () => ({
  getGridPrice: vi.fn(async () => null),
  getGridRange: vi.fn(async () => ({ oldest: null, newest: null })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

import { handleGridPrice } from '../src/handlers/gridPrice';
import { fetchNyisoRtLbmp } from '../src/jobs/gridIngester';
import { getUpstreamsSnapshot, resetUpstreamsForTests } from '../src/core/upstreams';

/** An hour well outside MIS's published window, which is what makes the dated file 404. */
const OLD_HOUR = '2026-11-01T00:00:00.000Z';

function stubMIS(status: number): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (url: unknown) => {
    if (!String(url).includes('realtime_zone.csv')) throw new Error('unexpected upstream ' + String(url));
    return new Response('not found', { status });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** The NYISO record as /health reads it: the snapshot is keyed by the short upstream name. */
function nyisoEntry(): { last_error?: string | null; last_err?: string | null } | undefined {
  const snapshot = getUpstreamsSnapshot() as unknown as Record<string, { last_error?: string | null; last_err?: string | null }>;
  return snapshot.nyiso;
}

afterEach(() => { vi.unstubAllGlobals(); resetUpstreamsForTests(); });

describe("a GRID live fetch records an upstream error only when the host actually failed", () => {
  it("does not stamp last_err when the dated file is a 404, because that date is not published", async () => {
    resetUpstreamsForTests();
    stubMIS(404);
    const answer = await handleGridPrice({ iso: 'NYISO', node_or_zone: 'N.Y.C.', interval_start: OLD_HOUR });
    // The answer itself is unchanged: a miss is still a disclosed miss with no price, not a refusal and not a guess.
    expect(answer.lmp_usd_per_mwh ?? null).toBeNull();
    expect(String(answer.status ?? '')).toBe('unverified');
    expect(nyisoEntry()?.last_error ?? null).toBeNull();
  });

  it("DOES stamp last_err when the host answers 500, so a real outage still reaches /health", async () => {
    resetUpstreamsForTests();
    stubMIS(500);
    await handleGridPrice({ iso: 'NYISO', node_or_zone: 'N.Y.C.', interval_start: OLD_HOUR });
    expect(nyisoEntry()?.last_error).toBe('GRID_CACHE_MISS');
  });
});

// THE SECOND PASS ON THE SAME FINDING (reviewer, 22 Dec). Classifying a 404 by status code alone traded a false positive
// for a false negative: if MIS renamed the dated path, every ask would 404, the answer would be a disclosed miss with no
// price, and /health would say nothing was wrong. So a 404 only means "not published" when the date is outside the
// window MIS actually keeps, and a 404 inside it is a fault that stamps. The boundary is the measured minimum, and both
// sides of it are asserted here rather than described in a comment.
import { MIS_PUBLISHED_WINDOW_DAYS } from '../src/jobs/gridIngester';

const DAY = 86_400_000;
/** An interval `days` old, on the hour. */
function hoursAgo(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, '.000Z');
}

describe("a 404 inside the published window is a fault, not a coverage fact", () => {
  it("stamps last_err for a 404 two days back, where MIS definitely publishes", async () => {
    resetUpstreamsForTests();
    stubMIS(404);
    await handleGridPrice({ iso: 'NYISO', node_or_zone: 'N.Y.C.', interval_start: hoursAgo(2) });
    expect(nyisoEntry()?.last_error).toBe('GRID_CACHE_MISS');
  });

  it("does not stamp for a 404 one day past the window", async () => {
    resetUpstreamsForTests();
    stubMIS(404);
    await handleGridPrice({ iso: 'NYISO', node_or_zone: 'N.Y.C.', interval_start: hoursAgo(MIS_PUBLISHED_WINDOW_DAYS + 1) });
    expect(nyisoEntry()?.last_error ?? null).toBeNull();
  });

  it("stamps at the boundary itself, one day inside the window", async () => {
    resetUpstreamsForTests();
    stubMIS(404);
    // The boundary day is treated as INSIDE the window, so a 404 there is a fault. The asymmetry is deliberate: a stamp
    // on a host that was right is recoverable, silence about a broken path is not.
    await handleGridPrice({ iso: 'NYISO', node_or_zone: 'N.Y.C.', interval_start: hoursAgo(MIS_PUBLISHED_WINDOW_DAYS) });
    expect(nyisoEntry()?.last_error).toBe('GRID_CACHE_MISS');
  });
});

// THE OTHER SIDE OF THE SAME COIN (reviewer, 22 Dec). Tomorrow's dated file 404s today, so a FUTURE interval is as
// unpublished as an ancient one and the guard should be total rather than partial.
//
// This case calls the EXPORTED fetchNyisoRtLbmp directly, on purpose. Through the handler it cannot be reached: gridPrice
// substitutes the latest finished interval before any live fetch, so a future startMs never arrives here, and a handler-
// level test would be asserting the substitution rather than the clause. A guard that only covers the paths a handler
// happens to take is a guard that is wrong the first time something else calls the function - which is exactly why the
// exported surface is what gets tested.
describe("a future date is unpublished too", () => {
  it("returns a miss instead of throwing, for a 404 on an interval in the future", async () => {
    stubMIS(404);
    const tomorrow = new Date(Date.now() + DAY).toISOString().replace(/\.\d{3}Z$/, '.000Z');
    // The interval is built here, so assert it is in the future before asserting what the fetch does with it.
    expect(Date.parse(tomorrow)).toBeGreaterThan(Date.now());
    // A miss, not a throw - and since the fetch types its outcome, the miss says which kind it is.
    await expect(fetchNyisoRtLbmp('N.Y.C.', tomorrow, 5000)).resolves.toMatchObject({ kind: 'not_published' });
  });
});
