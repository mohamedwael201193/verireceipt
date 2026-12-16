import {answerDiagnostics} from "../src/core/answerClass";
import {afterEach, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
vi.mock('../src/core/storage', () => ({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {sha256Hex} from '../src/core/receipt';
import {handleEventOutcome} from '../src/handlers/eventOutcome';
import {candidateVerdict,electionWinner,electionQuestion} from '../src/handlers/eventWikipedia';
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
 expect(String(out.answer)).toContain('Single-source');expect(String(out.answer)).toContain('CC BY-SA 4.0');expect(f).toHaveBeenCalledTimes(3);
 const [r,e]=vi.mocked(saveReceipt).mock.calls[0];expect(r.raw_response_sha256).toBe(sha256Hex(e));
 const ev=JSON.parse(e);expect(ev.raw_bodies.summary).toBe(read('summary'));expect(ev.raw_bodies.search).toBe(read('search'));expect(ev.raw_bodies.primary).toBe(read('polymarket'));
});
it('supports who-won phrasing without changing named-event meaning',async()=>{
 stub();expect((await handleEventOutcome({event:'Who won the '+title+'?'})).winner).toBe('Joe Biden');
});
it.each(['Who won the '+title+' in Texas?','2020 United States presidential election and recount','United States presidential election','Will the Democratic candidate win the '+title+'?'])('refuses unsupported conditions or incomplete identity: %s',async(event)=>{
 stub();expect(await handleEventOutcome({event})).toMatchObject({outcome:'unresolved',resolved_yes:false});expect(saveReceipt).not.toHaveBeenCalled();
});
it('answers a yes/no question by comparing the named candidate with the winner the same body establishes',async()=>{
 stub();
 const no=await handleEventOutcome({event:'Did Donald Trump win the '+title+'?'});
 expect(no).toMatchObject({outcome:'no',resolved_yes:false,winner:'Joe Biden'});
 expect(String(no.answer)).toContain('resolved NO');
 const yes=await handleEventOutcome({event:'Did Joe Biden win the '+title+'?'});
 expect(yes).toMatchObject({outcome:'yes',resolved_yes:true,winner:'Joe Biden'});
 expect(String(yes.answer)).toContain('resolved YES');
 expect(saveReceipt).toHaveBeenCalledTimes(2);
 const [r,e]=vi.mocked(saveReceipt).mock.calls[0];expect(r.raw_response_sha256).toBe(sha256Hex(e));
});
it('compares surnames the way people ask, and refuses a shared surname with a different full name',async()=>{
 stub();
 const surnameOnly=await handleEventOutcome({event:'Did Biden win the '+title+'?'});
 expect(surnameOnly).toMatchObject({outcome:'yes',resolved_yes:true,winner:'Joe Biden'});
 const differentSurname=await handleEventOutcome({event:'Did Trump win the '+title+'?'});
 expect(differentSurname).toMatchObject({outcome:'no',resolved_yes:false,winner:'Joe Biden'});
 const middleInitial=await handleEventOutcome({event:'Did Joseph R. Biden win the '+title+'?'});
 expect(middleInitial).toMatchObject({outcome:'unresolved',resolved_yes:false});
 // Two answers, not three: the shared-surname case asserts nothing, so it writes no receipt.
 expect(saveReceipt).toHaveBeenCalledTimes(2);
});
it('candidateVerdict: same name yes, surname only yes, other surname no, same surname different name unresolved',()=>{
 expect(candidateVerdict('Joe Biden','Joe Biden')).toBe('yes');
 expect(candidateVerdict('Biden','Joe Biden')).toBe('yes');
 expect(candidateVerdict('Kamala Harris','Joe Biden')).toBe('no');
 expect(candidateVerdict('Donald Trump','Joe Biden')).toBe('no');
 expect(candidateVerdict('Joseph R. Biden','Joe Biden')).toBe('unresolved');
 expect(candidateVerdict('Donald J. Trump','Donald Trump')).toBe('unresolved');
 expect(candidateVerdict('','Joe Biden')).toBe('unresolved');
});
it('maps the question to the page it names, never to the page the search happened to return',()=>{
 expect(electionQuestion('Did Joe Biden win the 2020 US presidential election?')).toEqual({title:'2020 United States presidential election',candidate:'Joe Biden'});
 expect(electionQuestion('Will Donald Trump win the 2024 United States presidential election')).toEqual({title:'2024 United States presidential election',candidate:'Donald Trump'});
 for(const unsupported of ['Did the incumbent win the 2020 US presidential election?','Did Joe Biden win the 2020 Senate election?','Did Joe Biden win?','Did Joe Biden win the 2020 US presidential election in Texas?']) expect(electionQuestion(unsupported)).toBeNull();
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
