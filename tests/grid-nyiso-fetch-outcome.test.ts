// THE FETCH TYPES ITS OUTCOME (reviewer, 23 Dec 2026).
//
// A miss has to say WHY it is a miss. "MIS does not publish that date", "the file was read and carries no row for that
// interval" and "the fetch failed" are three different facts about three different parties, and a bare null cannot tell
// them apart - so a handler that answers an ask ends up reconstructing the reason from an error message's text, or from
// nothing at all. The distinction is made at the ingester, where the evidence is, and these cases pin it there.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/storage', () => ({
  getGridPrice: vi.fn(async () => null),
  getGridRange: vi.fn(async () => ({ oldest: null, newest: null })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

import { fetchNyisoRtLbmp, MIS_PUBLISHED_WINDOW_DAYS } from '../src/jobs/gridIngester';

const DAY = 86_400_000;
const HEADER =
  '"Time Stamp","Name","PTID","LBMP ($/MWHr)","Marginal Cost Losses ($/MWHr)","Marginal Cost Congestion ($/MWHr)"';
/** 12/12/2026 15:00 EST = 2026-12-12T20:00:00Z. */
const HOUR = '2026-12-12T20:00:00.000Z';

function row(wall: string, lbmp: string): string {
  return `"${wall}","N.Y.C.",61761,${lbmp},1.79,0.00`;
}

/** A CSV body built here, so its own shape is asserted before anything is asserted about the fetch's behaviour. */
function body(rows: string[]): string {
  const text = [HEADER, ...rows].join('\n') + '\n';
  const lines = text.trimEnd().split('\n');
  expect(lines.length).toBe(rows.length + 1);
  expect(lines[0]).toBe(HEADER);
  return text;
}

function stubMIS(status: number, text = 'not found'): void {
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    if (!String(url).includes('realtime_zone.csv')) throw new Error('unexpected upstream ' + String(url));
    return new Response(text, { status });
  }));
}

function hoursAgo(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, '.000Z');
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("a live NYISO dated fetch says which kind of outcome it had", () => {
  it("types a 404 outside the published window as not_published, not a bare null", async () => {
    stubMIS(404);
    const outcome = await fetchNyisoRtLbmp('N.Y.C.', hoursAgo(MIS_PUBLISHED_WINDOW_DAYS + 1));
    expect(outcome.kind).toBe('not_published');
  });

  it("types a file that was read and carries no row for the interval as no_row_in_file", async () => {
    stubMIS(200, body([row('12/12/2026 09:00:00', '31.87')]));
    const outcome = await fetchNyisoRtLbmp('N.Y.C.', HOUR);
    expect(outcome.kind).toBe('no_row_in_file');
  });

  it("types a row it actually found, and carries the price", async () => {
    stubMIS(200, body([row('12/12/2026 15:00:00', '28.75')]));
    const outcome = await fetchNyisoRtLbmp('N.Y.C.', HOUR);
    expect(outcome.kind).toBe('row');
    expect(outcome.kind === 'row' ? outcome.lmp : null).toBe(28.75);
  });

  it("still throws for a 404 inside the published window, because that is a fault and not a coverage fact", async () => {
    stubMIS(404);
    await expect(fetchNyisoRtLbmp('N.Y.C.', hoursAgo(2))).rejects.toThrow(/HTTP 404/);
  });
});
