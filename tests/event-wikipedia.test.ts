import {answerDiagnostics} from "../src/core/answerClass";
import {afterEach, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
vi.mock('../src/core/storage', () => ({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {sha256Hex} from '../src/core/receipt';
import {handleEventOutcome} from '../src/handlers/eventOutcome';
import {electionWinner} from '../src/handlers/eventWikipedia';
const read=(name:string)=>readFileSync(join(__dirname,'fixtures/event-wikipedia',name+'.json'),'utf8');
const title='2020 United States presidential election';
const summary=JSON.parse(read('summary'));
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});
function stub() {
 const f=vi.fn(async(url:unknown)=>new Response(String(url).includes('polymarket')?read('polymarket'):String(url).includes('wbsearchentities')?JSON.stringify({search:[]}):String(url).includes('/search/')?read('search'):read('summary')));
 vi.stubGlobal('fetch',f);return f;
}
it('real captured no-match falls back to explicit Wikipedia winner and preserves all bodies and digest',async()=>{
 const f=stub(); const out=await handleEventOutcome({event:title});
 expect(answerDiagnostics('EVENT_OUTCOME_RESOLUTION_GENERAL',out).answerClass).toEqual({outcome:'yes',source:'wikipedia',event_class:'election'});expect(out.winner).toBe('Joe Biden');expect(out.outcome).toBe('yes');expect(out.resolved_at).toBeNull();
 // 2026-12-19: the answer string is the reference-shaped sentence now. The single-source disclosure and the licence
 // line are not lost - they moved out of the SENTENCE, not out of the answer: the body's `source` still says
 // single-source, and the receipt still pins the policy and the attribution.
 expect(String(out.answer)).toMatch(/^Joe Biden won the 2020 United States [Pp]residential [Ee]lection, per Wikipedia, read live at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\.$/);
 expect(String(out.source)).toContain('single-source Wikipedia');
 expect(f).toHaveBeenCalledTimes(3);
 const [r,e]=vi.mocked(saveReceipt).mock.calls[0];expect(r.raw_response_sha256).toBe(sha256Hex(e));
 const ev=JSON.parse(e);
 expect(String(ev.source_policy)).toContain('Single-source Wikipedia summary');
 expect(String(ev.attribution)).toContain('CC BY-SA 4.0');
 expect(ev.raw_bodies.summary).toBe(read('summary'));expect(ev.raw_bodies.search).toBe(read('search'));expect(ev.raw_bodies.primary).toBe(read('polymarket'));
});
it('resolves the node prose form whose capitalisation the gate used to reject',async()=>{
 // The node asks "Resolve official outcome for the US Presidential Election held on November 3, 2020".
 // namedEvent moves the year to the front and keeps the asker's capitalisation, so the expected title is
 // "2020 United States Presidential Election" - which the old case-sensitive gate refused as unsupported
 // even though the sentence it threw claimed only past-year elections were out of scope.
 stub();
 const out=await handleEventOutcome({event:'Resolve official outcome for the US Presidential Election held on November 3, 2020'});
 expect(out.winner).toBe('Joe Biden');
 expect(out.outcome).toBe('yes');
 // The same question with the dotted spelling the node also sends.
 const dotted=await handleEventOutcome({event:'Resolve official outcome for the U.S. Presidential Election held on November 3, 2020'});
 expect(dotted.winner).toBe('Joe Biden');
 expect(dotted.outcome).toBe('yes');
 expect(answerDiagnostics('EVENT_OUTCOME_RESOLUTION_GENERAL',out).answerClass).toEqual({outcome:'yes',source:'wikipedia',event_class:'election'});
});
it('accepts every spelling of the country token, and refuses the questions that must stay refused',()=>{
 // "U.S." lowercased to "u.s." and \bus\b could not fire across the dots, so it collapsed to "u s" and was refused;
 // "USA" stayed "usa" and was refused. Both are the same election as "US", and a refusal on a legitimate spelling
 // costs what the capital P cost.
 for(const t of ['2020 U.S. presidential election','2020 U.S.A. presidential election','2020 USA presidential election','2020 US presidential election'])
  expect(electionWinner(summary,t).winner).toBe('Joe Biden');
 // The refusals that must survive the wider token: a different office, a plural, and a different year.
 for(const t of ['2020 United States Senate election','2020 United States presidential elections','2016 United States presidential election'])
  expect(()=>electionWinner(summary,t)).toThrow();
 // A name that merely contains those letters is not the country token.
 expect(()=>electionWinner(summary,'2020 Russia presidential election')).toThrow();
});
it('the gate accepts every capitalisation of a supported title and still refuses a future year',()=>{
 for(const t of ['2020 United States presidential election','2020 United States Presidential Election','2020 united states presidential election','2020 US presidential election'])
  expect(electionWinner(summary,t).winner).toBe('Joe Biden');
 for(const t of ['2028 United States presidential election','2028 United States Presidential Election'])
  expect(()=>electionWinner(summary,t)).toThrow();
});
it('supports who-won phrasing without changing named-event meaning',async()=>{
 stub();expect((await handleEventOutcome({event:'Who won the '+title+'?'})).winner).toBe('Joe Biden');
});
it.each(['Did Donald Trump win the '+title+'?','Who won the '+title+' in Texas?','2020 United States presidential election and recount','United States presidential election'])('refuses unsupported conditions or incomplete identity: %s',async(event)=>{
 stub();expect(await handleEventOutcome({event})).toMatchObject({outcome:'unresolved',resolved_yes:false});expect(saveReceipt).not.toHaveBeenCalled();
});
it('refuses missing, negated, prospective or contradictory winner evidence',()=>{
 for(const changed of [
  {...summary,extract:'No outcome has been determined.'},
  {...summary,extract:summary.extract.replace(' defeated ',' did not defeat ')},
  {...summary,extract:summary.extract.replace(' defeated ',' would have defeated ')},
  {...summary,description:'Election of Donald Trump'},
  {...summary,title:'2020 United States presidential election in Texas'},
  {...summary,type:'disambiguation'},
 ])expect(()=>electionWinner(changed,title)).toThrow();
});
it('refuses a generic sports summary with no explicit winner rather than use article title as result',()=>{
 expect(()=>electionWinner({...summary,title:'2022 FIFA World Cup',description:'Association football tournament',extract:'The tournament took place in Qatar.'},'2022 FIFA World Cup')).toThrow();
});
it('rejects duplicate exact search identities and no exact match',async()=>{
 for(const pages of [[{title,key:'x'},{title,key:'y'}],[{title:title+' in Texas',key:'x'}]]) {
  vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('polymarket')?read('polymarket'):JSON.stringify({pages})));
  expect(await handleEventOutcome({event:title})).toMatchObject({outcome:'unresolved',resolved_yes:false});
 }
 expect(saveReceipt).not.toHaveBeenCalled();
});
it('refuses future elections and unsupported event families even if a supplied summary looks resolved',()=>{
 for(const name of ['2028 United States presidential election','2026 United States presidential election','2020 fictional election'])expect(()=>electionWinner({...summary,title:name},name)).toThrow();
});
it('persistence failure cannot return a successful fallback',async()=>{
 stub();vi.mocked(saveReceipt).mockRejectedValueOnce(new Error('storage failure'));
 await expect(handleEventOutcome({event:title})).rejects.toMatchObject({code:'RECEIPT_PERSIST_FAILED'});
});
it.each([[2024,'Donald Trump'],[2016,'Donald Trump'],[2012,'Barack Obama']])('recognizes real captured %s election description while requiring the result sentence',async(year,winner)=>{
 const captured=readFileSync(join(__dirname,'fixtures/event-wikipedia','summary-'+year+'.json'),'utf8');
 const j=JSON.parse(captured);expect(electionWinner(j,j.title).winner).toBe(winner);
 expect(()=>electionWinner({...j,extract:'The election was held in the United States.'},j.title)).toThrow();
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('polymarket')?JSON.stringify({events:[]}):String(url).includes('/search/')?JSON.stringify({pages:[{title:j.title,key:j.title.replace(/ /g,'_')}]}):captured));
 const out=await handleEventOutcome({event:'Who won the '+year+' US presidential election?'});expect(out.winner).toBe(winner);
 expect(JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1]).raw_bodies.summary).toBe(captured);
});
