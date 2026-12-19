// A REFUSAL ON THE MARKET PATH IS NOT A REFUSAL OF THE QUESTION (2026-12-19).
//
// The live service showed it on df51a8a: "2020 U.S. presidential election" answered 422 EVENT_NOT_RESOLVED because the
// market it matched was closed without a UMA resolution, and "2020 US presidential election" answered an unmeasured
// ambiguity, while the same phrasings resolved through Wikipedia with a receipt and a verified verdict. The market path
// is tried first; when it REFUSES, the named sources now get their turn, and the refusal stands only when they cannot
// answer either.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => {}) }));
import { handleEventOutcome } from '../src/handlers/eventOutcome';

const event = 'Who won Example Championship 2020?';
const title = 'Example Championship 2020';
const claim = (v: any) => ({ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: v } } });
function entity() {
  return { id: 'Q123', type: 'item', labels: { en: { value: title } }, claims: { P1346: [claim({ id: 'Q456' })], P585: [claim({ time: '+2020-01-01T00:00:00Z' })] }, sitelinks: { enwiki: { title, url: 'https://en.wikipedia.org/wiki/Example_Championship_2020' } } };
}
/** `resolvedMarket` gives a market that answers cleanly; `refusingMarket` gives one the market path must refuse. */
function refusingMarket(code: 'EVENT_NOT_RESOLVED' | 'AMBIGUOUS_EVENT') {
  return { question: event, closed: true, umaResolutionStatus: code === 'EVENT_NOT_RESOLVED' ? 'proposed' : 'resolved', outcomes: ['Yes', 'No'], outcomePrices: ['1', '0'], slug: 'example' } as any;
}
function resolvedMarket() {
  return { question: event, closed: true, umaResolutionStatus: 'resolved', outcomes: ['Yes', 'No'], outcomePrices: ['1', '0'], slug: 'example' } as any;
}
function setup(opts: { markets?: any[]; namedSourcesAnswer?: boolean }) {
  const f = vi.fn(async (url: any) => {
    const u = String(url);
    const body = u.includes('polymarket')
      ? { events: opts.markets ? [{ markets: opts.markets }] : [] }
      : opts.namedSourcesAnswer === false
        ? u.includes('/search/page') ? { pages: [] } : u.includes('wbsearchentities') ? { search: [] } : { type: 'standard', title, extract: 'nothing here' }
        : u.includes('/search/page') ? { pages: [] }
          : u.includes('wbsearchentities') ? { search: [{ id: 'Q123', label: title }] }
            : u.includes('Q123.json') ? { entities: { Q123: entity() } }
              : u.includes('Q456.json') ? { entities: { Q456: { id: 'Q456', type: 'item', labels: { en: { value: 'Example Winner' } } } } }
                : { type: 'standard', title, extract: 'Example Winner won the event.' };
    return new Response(JSON.stringify(body));
  });
  vi.stubGlobal('fetch', f);
  return f;
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each(['EVENT_NOT_RESOLVED', 'AMBIGUOUS_EVENT'] as const)('a market %s falls through to a named source and names the path that refused', async (code) => {
  setup({ markets: code === 'AMBIGUOUS_EVENT' ? [refusingMarket(code), refusingMarket(code)] : [refusingMarket(code)] });
  const out = await handleEventOutcome({ event });
  expect(out).toMatchObject({ outcome: 'yes', resolved_yes: true, winner: 'Example Winner' });
  expect(String(out.answer)).toContain(`The Polymarket path could not answer this question (${code})`);
  expect(String(out.answer)).toContain('comes from a named source instead');
});

it('the market answer still wins when the market answers, with no fallback note', async () => {
  setup({ markets: [resolvedMarket()] });
  const out = await handleEventOutcome({ event });
  expect(out).toMatchObject({ outcome: 'yes', winner: 'Yes' });
  expect(String(out.answer)).toContain('resolved YES on Polymarket');
  expect(String(out.answer)).not.toContain('The Polymarket path could not answer');
});

it('the refusal stands when no named source can answer, and it is the market refusal, not a no-match', async () => {
  setup({ markets: [refusingMarket('EVENT_NOT_RESOLVED')], namedSourcesAnswer: false });
  await expect(handleEventOutcome({ event })).rejects.toMatchObject({ code: 'EVENT_NOT_RESOLVED' });
});

it('an ambiguity stands as the unmeasured answer when no named source can answer', async () => {
  setup({ markets: [refusingMarket('AMBIGUOUS_EVENT'), refusingMarket('AMBIGUOUS_EVENT')], namedSourcesAnswer: false });
  const out: any = await handleEventOutcome({ event });
  expect(out.reason_code).toBe('AMBIGUOUS_EVENT');
  expect(out.measured).toBe(false);
  expect(out.winner).toBeNull();
});
