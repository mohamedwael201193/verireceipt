// THE FULL SEC TITLE + TICKER SCAN — moved out of the default suite on 2026-12-20.
//
// Why it moved: in the default suite it never finished. At base 768e1df `vitest run tests/filings-a1r8.test.ts` exits
// 124 at the two-minute ceiling, and the proof that it was working rather than stuck was its own prune counter climbing
// (evidence_prune, unpinned_bytes 6,426,289 -> 6,427,146 in one second). A test that cannot complete is worse than one
// that fails, because nobody sees it; a longer timeout only makes the suite slower without making the signal better, and
// its runtime is set by the SEC's server rather than by this repo.
//
// So the full scan is SCHEDULED, not merely available: `npm run test:live` runs this file, and a nightly wake
// (03:15Z) runs that command and reports pass or fail. A bounded live sample of the same list stays in the default
// suite (tests/filings-a1r8.test.ts, "decision 4, bounded live sample"), so an ordinary run still exercises the misread
// logic against real data.
//
// What this file proves: every distinct SEC title, asked three ways, resolves to its own CIK and form, and every
// distinct ticker asked alone and with "filings" resolves to the first entry carrying it — or is 422 AMBIGUOUS_ENTITY
// when two filers share the key. Submissions responses are stubbed (empty-but-valid for exactly the CIK asked) so the
// scan measures resolution and never hammers SEC; the ticker list is the real company_tickers.json.
import { describe, it, expect, beforeAll } from 'vitest';
import { scanAllTitles } from '../tests/helpers/filingsTitleScan';

const TEST_UA =
  (process.env.SEC_USER_AGENT_LIVE ?? process.env.SEC_USER_AGENT ?? '').trim() ||
  'VeriReceipt-Test/2.0 (test-only; set SEC_USER_AGENT_LIVE="Name contact@email" for live runs)';

describe('A1 r8 LIVE full scan (real SEC company_tickers.json, submissions stubbed)', () => {
  // The handler reads the contact address from SEC_USER_AGENT; without it every query refuses with
  // SEC_USER_AGENT_MISSING and the scan "finishes" in seconds with every query failed. Set it, and print progress so a
  // run that is advancing is distinguishable from one that is stuck - that distinction is what the hang cost us.
  beforeAll(() => {
    process.env.SEC_USER_AGENT = TEST_UA;
  });

  it('decision 4: the full SEC title + ticker scan has zero misreads', async () => {
    const res = await fetch('https://www.sec.gov/files/company_tickers.json', {
      headers: { 'User-Agent': TEST_UA },
    });
    expect(res.ok).toBe(true);
    const tickers = (await res.json()) as Record<string, { cik_str: number; ticker: string; title: string }>;
    const r = await scanAllTitles(tickers, '2023', (done) => console.log(`LIVE FULL title scan progress: ${done} titles`));
    console.log(
      `LIVE FULL title scan: entries=${Object.keys(tickers).length} titles=${r.titles} queries=${r.queries} ambiguous=${r.ambiguousTitles} failures=${r.failures.length}`,
    );
    if (r.failures.length) console.log(`first failures: ${JSON.stringify(r.failures.slice(0, 5))}`);
    expect(r.failures).toEqual([]);
    expect(r.fedregCalls).toBe(0);
    expect(r.titles).toBeGreaterThan(5000);
    // A scan that quietly stopped early would pass the assertions above: pin the work.
    expect(r.queries).toBeGreaterThan(20000);
  }, 1_800_000);
});
