import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {handleEventOutcome,INTENT} from '../src/handlers/eventOutcome';
import {answerDiagnostics} from '../src/core/answerClass';

// WHAT WAS ASKED, NOT WHAT WAS HOPED (2026-12-19). The all-miss answer used to name three sources for every miss,
// and the reviewer measured one venue being asked for most asks: namedEvent() refuses a leading "Will/Did" or an
// undated ask before any read, and wikidataTitle() accepts only "who won <year> <title>". These tests run the six
// shapes the reviewer measured against a stub that answers "nothing matched" from every source, record every URL
// fetched, and require the names to equal the sources actually read.

function stub(){
  const urls:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(u:unknown)=>{
    const url=String(u);urls.push(url);
    const body=url.includes('polymarket')?{events:[]}:url.includes('/search/page')?{pages:[]}:url.includes('wbsearchentities')?{search:[]}:{type:'standard',title:'',extract:''};
    return new Response(JSON.stringify(body));
  }));
  return urls;
}
function sourcesRead(urls:string[]):string[]{
  return [...new Set(urls.map(u=>{const h=new URL(u).host;return h.includes('polymarket')?'polymarket':h.includes('wikidata')?'wikidata':'wikipedia';}))].sort();
}
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});

const SHAPES=[
  ['Zq9NoSuchEvent cup final',['polymarket']],
  ['Zq9NoSuchEvent 2020 presidential election',['polymarket','wikipedia']],
  ['Will Zq9 win the 2031 cup final?',['polymarket']],
  ['Who will win the 2026 Ballon d Or',['polymarket','wikipedia']],
  ['Will the incumbent party win the 2028 United States presidential election',['polymarket']],
  ['Did the Lakers win on 2026-12-05',['polymarket']],
] as const;

it.each(SHAPES)('the names reported for %s are the sources actually read',async(ask,expected)=>{
  const urls=stub();
  const r=await handleEventOutcome({event:ask});
  const cls=answerDiagnostics(INTENT,r).answerClass as Record<string,unknown>;
  expect(sourcesRead(urls)).toEqual([...expected].sort());
  expect(cls.event_sources_tried).toEqual(sourcesRead(urls));
});

it('an ask no named source will search is not described as three sources missing',async()=>{
  stub();
  const r=await handleEventOutcome({event:'Will the incumbent party win the 2028 United States presidential election'});
  const cls=answerDiagnostics(INTENT,r).answerClass as Record<string,unknown>;
  expect(cls.event_sources_tried).toEqual(['polymarket']);
  expect(cls.event_shape_refused).toEqual(['wikipedia','wikidata']);
  const answer=String(r.answer);
  // The sentence names what was asked and says plainly that the other two were not searched.
  expect(answer).toContain('No resolved Polymarket market matched this event');
  expect(answer).toContain('Wikipedia and Wikidata were not searched');
  expect(answer).not.toContain('Wikipedia page or Wikidata record matched');
});

it('an ask every source was asked keeps the full sentence',async()=>{
  stub();
  const r=await handleEventOutcome({event:'Who won the 2024 United States presidential election?'});
  const cls=answerDiagnostics(INTENT,r).answerClass as Record<string,unknown>;
  expect(cls.event_sources_tried).toEqual(['polymarket','wikipedia','wikidata']);
  expect(cls).not.toHaveProperty('event_shape_refused');
  expect(String(r.answer)).toBe('No resolved Polymarket market, Wikipedia page or Wikidata record matched this event; nothing was inferred, outcome is unresolved.');
});
