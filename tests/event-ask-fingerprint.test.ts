import {afterEach,expect,it,vi} from 'vitest';
import {eventAskFingerprint,handleEventOutcome,INTENT} from '../src/handlers/eventOutcome';
import {answerDiagnostics} from '../src/core/answerClass';

// The log carries no ask text, by design (tests/refusal-academic-sports-vendor.test.ts asserts it). That leaves every
// unresolved event answer indistinguishable from the next one, which is exactly what made the 2026-12-19 EVENT_OUTCOME
// floor unreadable: req-ky answered outcome=unresolved source=none event_class=other and there was no way to tell
// whether it was the same ask as the one before it. These tests pin the replacement: a hash of the NORMALISED ask,
// so the same event asked twice fingerprints the same, plus a length bucket, so a long ask and a short one differ
// without either being readable.

it('the same event asked twice, differently cased and spaced, fingerprints the same',()=>{
  const a=eventAskFingerprint("Will Harry Kane finish in the top 3 of the 2026 Ballon d'Or?");
  const b=eventAskFingerprint("  will   HARRY kane finish in the top 3 of the 2026 ballon d'or?  ");
  expect(a.event_ask_sha12).toMatch(/^[0-9a-f]{12}$/);
  expect(b).toEqual(a);
});

it('a different event fingerprints differently',()=>{
  expect(eventAskFingerprint('NBA finals winner').event_ask_sha12)
    .not.toBe(eventAskFingerprint('World Cup final winner').event_ask_sha12);
});

it('the length bucket separates a short ask from a long one',()=>{
  expect(eventAskFingerprint('a'.repeat(5)).event_ask_len_bucket).toBe('1-16');
  expect(eventAskFingerprint('a'.repeat(40)).event_ask_len_bucket).toBe('17-64');
  expect(eventAskFingerprint('a'.repeat(100)).event_ask_len_bucket).toBe('65-256');
  expect(eventAskFingerprint('a'.repeat(300)).event_ask_len_bucket).toBe('>256');
});

it('an absent ask has no fingerprint rather than an empty-ask one',()=>{
  expect(eventAskFingerprint(undefined)).toEqual({});
  expect(eventAskFingerprint('   ')).toEqual({});
});

// Every source is stubbed to answer "nothing matched", the same hermetic shape tests/event-wikidata.test.ts uses.
// Nothing here may reach the internet: the Polymarket venue throttles this egress, and a throttled read turns the
// answer into a named limitation, event_sources_tried never emits, and a logging change looks like a regression.
function stubAllMiss(){
  vi.stubGlobal('fetch',vi.fn(async(url:unknown)=>{
    const u=String(url);
    const body=u.includes('polymarket')?{events:[]}:u.includes('/search/page')?{pages:[]}:u.includes('wbsearchentities')?{search:[]}:{type:'standard',title:'',extract:''};
    return new Response(JSON.stringify(body));
  }));
}
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

it('the fingerprint rides the answer class and never the text',async()=>{
  stubAllMiss();
  const log=vi.spyOn(console,'info').mockImplementation(()=>{});
  try{
    const ask='Zq9Fingerprint Wombats cup final';
    const r=await handleEventOutcome({event:ask}).catch(e=>e);
    const cls=answerDiagnostics(INTENT,r).answerClass as Record<string,unknown>;
    expect(cls.event_ask_sha12).toBe(eventAskFingerprint(ask).event_ask_sha12);
    expect(cls.event_ask_len_bucket).toBe('17-64');
    expect(JSON.stringify(answerDiagnostics(INTENT,r))).not.toContain('Zq9Fingerprint');
  }finally{log.mockRestore();}
});

it('an all-source miss names the sources it tried, as names not counts',async()=>{
  stubAllMiss();
  const ask='Zq9NoSuchEvent cup final';
  const r=await handleEventOutcome({event:ask}).catch(e=>e);
  const cls=answerDiagnostics(INTENT,r).answerClass as Record<string,unknown>;
  // This ask names no dated title and opens with no who-won phrasing, so only Polymarket is ever read: the named
  // sources refuse its shape before any request goes out, and the list says so instead of naming them as misses.
  expect(cls.event_sources_tried).toEqual(['polymarket']);
  expect(cls.event_shape_refused).toEqual(['wikipedia','wikidata']);
});
