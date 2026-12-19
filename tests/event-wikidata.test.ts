import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {handleEventOutcome,eventAskFingerprint} from '../src/handlers/eventOutcome';
import {eventBody} from '../src/handlers/eventSource';
import {wikidataTitle} from '../src/handlers/eventWikidata';
import {answerDiagnostics,sanitizeAnswerClass} from '../src/core/answerClass';
import {saveReceipt} from '../src/core/storage';
const event='Who won Example Championship 2020?',title='Example Championship 2020';
const claim=(v:any)=>({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:v}}});
// Deliberately synthetic unit records, not captures or evidence of a real result.
function entity(){return {id:'Q123',type:'item',labels:{en:{value:title}},claims:{P1346:[claim({id:'Q456'})],P585:[claim({time:'+2020-01-01T00:00:00Z'})]},sitelinks:{enwiki:{title,url:'https://en.wikipedia.org/wiki/Example_Championship_2020'}}};}
function setup(opts:{entity?:any;hits?:any[];summary?:string;statusAt?:string;market?:any}={}){
 const f=vi.fn(async(url:any)=>{
  const u=String(url);if(opts.statusAt&&u.includes(opts.statusAt))return new Response('outage',{status:503});
  const body=u.includes('polymarket')?{events:opts.market?[{markets:opts.market}]:[]}:u.includes('/search/page')?{pages:[]}:u.includes('wbsearchentities')?{search:opts.hits??[{id:'Q123',label:title}]}:u.includes('Q123.json')?{entities:{Q123:opts.entity??entity()}}:u.includes('Q456.json')?{entities:{Q456:{id:'Q456',type:'item',labels:{en:{value:'Example Winner'}}}}}:{type:'standard',title,extract:opts.summary??'Example Winner won the event.'};
  return new Response(JSON.stringify(body));
 });vi.stubGlobal('fetch',f);return f;
}
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();vi.useRealTimers();});
it('one exact completed item yields named winner and reference links, evidence and allowed metadata',async()=>{
 setup();const out=await handleEventOutcome({event});expect(out).toMatchObject({outcome:'yes',resolved_yes:true,winner:'Example Winner',resolved_at:'2020-01-01T00:00:00Z',sources:['https://www.wikidata.org/wiki/Q123','https://en.wikipedia.org/wiki/Example_Championship_2020']});
 expect(out.answer).toContain('single structured-data source (Wikidata), not independently corroborated');expect(answerDiagnostics('EVENT_OUTCOME_RESOLUTION_GENERAL',out).answerClass).toEqual({outcome:'yes',source:'wikidata',...eventAskFingerprint(event),event_class:'other'});
 const evidence=JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1]);expect(evidence.raw_bodies.entity).toContain('P1346');
 expect(sanitizeAnswerClass('EVENT_OUTCOME_RESOLUTION_GENERAL',{source:'untrusted',outcome:title})).toBeUndefined();
});
it.each(['2099-01-01T00:00:00Z',null])('future or absent completion date %s cannot assert winner',async(time)=>{const e=entity();e.claims.P585=time?[claim({time:'+'+time})]:[];setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_NOT_RESOLVED'});});
it('two exact events with potentially different winners are never selected',async()=>{const f=setup({hits:[{id:'Q123',label:title},{id:'Q789',label:title}]});const amb:any=await handleEventOutcome({event});expect(amb.reason_code).toBe('AMBIGUOUS_EVENT');expect(amb).toMatchObject({measured:false,outcome:null,winner:null,receipt_stored:false});expect(amb.receipt.quorum_votes).toBeNull();expect(f.mock.calls.some(([url])=>String(url).includes('EntityData'))).toBe(false);});
it('no P1346 or multiple distinct winners cannot assert outcome',async()=>{for(const winners of [[],[claim({id:'Q456'}),claim({id:'Q789'})]]){const e=entity();e.claims.P1346=winners;setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:winners.length?'MULTIPLE_EVENT_WINNERS':'EVENT_RECORD_INCOMPLETE'});}});
it('winner absent from summary has single-source disclosure, not agreement',async()=>{setup({summary:'The event took place.'});const out=await handleEventOutcome({event});expect(out.answer).toContain('single structured-data source (Wikidata), not independently corroborated');});
it.each(['polymarket','/search/page','wbsearchentities','Q123.json','Q456.json','/summary/'])('5xx from %s cannot become unresolved success',async(statusAt)=>{setup({statusAt});if(statusAt==='polymarket'||statusAt==='/search/page'){const out=await handleEventOutcome({event});expect(out.winner).toBe('Example Winner');expect(out.answer).toContain('unavailable');}else await expect(handleEventOutcome({event})).rejects.toMatchObject({status:502});});
it('all-source misses return truthful unresolved body and allowlisted none metadata',async()=>{setup({hits:[]});const out=await handleEventOutcome({event});expect(out).toMatchObject({outcome:'unresolved',resolved_yes:false,sources:[]});expect(out).not.toHaveProperty('winner');expect(out).not.toHaveProperty('receipt');expect(out.answer).toBe('No resolved Polymarket market, Wikipedia page or Wikidata record matched this event; nothing was inferred, outcome is unresolved.');expect(answerDiagnostics('EVENT_OUTCOME_RESOLUTION_GENERAL',out).answerClass).toEqual({outcome:'unresolved',source:'none',...eventAskFingerprint(event),event_class:'other',event_sources_tried:['polymarket','wikipedia','wikidata']});});
function refusalMarket(code:string){const m:any={question:event,closed:true,umaResolutionStatus:'resolved',outcomes:['Yes','No'],outcomePrices:['1','0'],slug:'example'};if(code==='NON_BINARY_MARKET')m.outcomes=['A','B'];if(code==='UNCLEAN_RESOLUTION')m.outcomePrices=['0.5','0.5'];if(code==='EVENT_NOT_RESOLVED')m.umaResolutionStatus='proposed';return m;}
it.each(['NON_BINARY_MARKET','UNCLEAN_RESOLUTION'])('matched market %s never becomes no-match unresolved',async(code)=>{const f=setup({market:[refusalMarket(code)]});await expect(handleEventOutcome({event})).rejects.toMatchObject({code});expect(f).toHaveBeenCalledTimes(1);});
// 2026-12-19: a refusal ON THE MARKET PATH is not a refusal of the question. The venue saying "not resolved" or
// "several markets match" says nothing about whether a named source can answer, so the named sources are tried and
// the answer says which path refused. Only when no source can answer does the market's refusal stand (next test).
it.each(['AMBIGUOUS_EVENT','EVENT_NOT_RESOLVED'])('matched market %s falls through to a named source and discloses it',async(code)=>{
 const m=refusalMarket(code);setup({market:code==='AMBIGUOUS_EVENT'?[m,m]:[m]});
 const out=await handleEventOutcome({event});
 expect(out).toMatchObject({outcome:'yes',winner:'Example Winner'});
 expect(String(out.answer)).toContain(`The Polymarket path could not answer this question (${code})`);
 expect(String(out.answer)).toContain('comes from a named source instead');
});
it.each(['AMBIGUOUS_EVENT','EVENT_NOT_RESOLVED'])('matched market %s still stands when no named source can answer',async(code)=>{
 const m=refusalMarket(code);setup({market:code==='AMBIGUOUS_EVENT'?[m,m]:[m],hits:[]});
 if(code==='AMBIGUOUS_EVENT'){const amb:any=await handleEventOutcome({event});expect(amb.reason_code).toBe('AMBIGUOUS_EVENT');expect(amb.measured).toBe(false);}
 else await expect(handleEventOutcome({event})).rejects.toMatchObject({code});
});
it('starts alone do not establish completion; a past end with past start does',async()=>{const e:any=entity();delete e.claims.P585;e.claims.P580=[claim({time:'+2019-12-01T00:00:00Z'})];setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_NOT_RESOLVED'});e.claims.P582=[claim({time:'+2020-01-01T00:00:00Z'})];setup({entity:e});expect((await handleEventOutcome({event})).winner).toBe('Example Winner');});
it('requires dated who-won shape and exact normalized search label',async()=>{expect(wikidataTitle('Did Example win in 2020?')).toBeNull();expect(wikidataTitle('Who won Example?')).toBeNull();expect(wikidataTitle('Winner of Super Bowl LVIII?')).toBe('Super Bowl LVIII');const f=setup({hits:[{id:'Q123',label:title+' in Spain'}]});expect((await handleEventOutcome({event})).outcome).toBe('unresolved');expect(f.mock.calls.some(([url])=>String(url).includes('EntityData'))).toBe(false);});
it('per-host deadline bounds a hung source and shares URL ownership after caller timeout',async()=>{
 vi.useFakeTimers();let release!:(r:Response)=>void;const f=vi.fn(()=>new Promise<Response>(r=>{release=r;}));vi.stubGlobal('fetch',f);
 const a=eventBody('https://www.wikidata.org/hung-test',Date.now()+2700).catch(e=>e),b=eventBody('https://www.wikidata.org/hung-test',Date.now()+2700).catch(e=>e);
 await vi.advanceTimersByTimeAsync(1201);expect((await a).status).toBe(502);expect((await b).status).toBe(502);expect(f).toHaveBeenCalledTimes(1);
 const c=eventBody('https://www.wikidata.org/hung-test',Date.now()+2700).catch(e=>e);await vi.advanceTimersByTimeAsync(1201);expect((await c).status).toBe(502);expect(f).toHaveBeenCalledTimes(1);release(new Response('{"events":[]}'));await vi.advanceTimersByTimeAsync(0);
});
it('shared total budget is under3s across sequential sources',async()=>{
 vi.useFakeTimers();const base=Date.now();setup();const original=globalThis.fetch;
 vi.stubGlobal('fetch',vi.fn(async(...args:any[])=>{await new Promise(r=>setTimeout(r,550));return (original as any)(...args);}));
 const pending=handleEventOutcome({event:'Who won Example Championship 2020?'}).catch(e=>e);await vi.advanceTimersByTimeAsync(2901);const out:any=await pending;expect(out.outcome).toBe('unresolved');expect(out.confidence).toBe(0);expect(String(out.answer)).toContain('No outcome is asserted');expect(Date.now()-base).toBeLessThan(3000);await vi.runAllTimersAsync();
});
it('replays real captured winner/end-date records without inferring from title',async()=>{
 const {readFileSync}=await import('node:fs');const fixture=(name:string)=>readFileSync('tests/fixtures/event-wikidata/'+name+'.json','utf8');
 vi.stubGlobal('fetch',async(url:any)=>{const u=String(url);return new Response(u.includes('polymarket')?'{"events":[]}':u.includes('/search/page')?'{"pages":[]}':u.includes('wbsearchentities')?fixture('search'):u.includes('Q284163.json')?fixture('event'):u.includes('Q79800.json')?fixture('winner'):fixture('summary'));});
 const out=await handleEventOutcome({event:'Who won 2022 FIFA World Cup?'});expect(out.winner).toBe('Argentina national football team');expect(out.resolved_at).toBe('2022-12-18T00:00:00Z');expect(out.sources).toEqual(['https://www.wikidata.org/wiki/Q284163','https://en.wikipedia.org/wiki/2022_FIFA_World_Cup']);
});
// Rewritten 2026-12-07: a malformed upstream body is a named limitation rather than a 5xx. The guard
// this test exists for is unchanged - it must never be reported as a clean no-match.
it('malformed upstream search JSON is a named limitation, never no-match unresolved',async()=>{setup();const real=globalThis.fetch;vi.stubGlobal('fetch',async(...args:any[])=>String(args[0]).includes('wbsearchentities')?new Response('{}'):(real as any)(...args));const out:any=await handleEventOutcome({event});expect(out.outcome).toBe('unresolved');expect(out.confidence).toBe(0);expect(String(out.answer)).toContain('No outcome is asserted');expect(String(out.answer)).toContain('Wikidata');expect(String(out.answer)).not.toContain('No resolved Polymarket market');});
it('per-read body deadline also covers an abort-ignoring response stream',async()=>{vi.useFakeTimers();let release!:()=>void;const f=vi.fn(async()=>new Response(new ReadableStream({start(c){release=()=>{c.enqueue(new TextEncoder().encode('{"events":[]}'));c.close();};}})));vi.stubGlobal('fetch',f);const pending=eventBody('https://www.wikidata.org/body-test',Date.now()+2700).catch(e=>e);await vi.advanceTimersByTimeAsync(1201);expect((await pending).status).toBe(502);const again=eventBody('https://www.wikidata.org/body-test',Date.now()+2700).catch(e=>e);await vi.advanceTimersByTimeAsync(1201);expect((await again).status).toBe(502);expect(f).toHaveBeenCalledTimes(1);release();await vi.advanceTimersByTimeAsync(0);});
it('receipt failure cannot become resolved or no-source unresolved',async()=>{setup();vi.mocked(saveReceipt).mockRejectedValueOnce(new Error('disk'));await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'RECEIPT_PERSIST_FAILED'});});
it('bounds retained URL flights until actual settlement, caller timeouts do not release capacity',async()=>{
 const {eventBody}=await import('../src/handlers/eventSource');vi.useFakeTimers();const releases:Array<(r:Response)=>void>=[];
 const f=vi.fn(()=>new Promise<Response>(r=>releases.push(r)));vi.stubGlobal('fetch',f);
 const pending=Array.from({length:32},(_,i)=>eventBody('https://www.wikidata.org/capacity-test/'+i,Date.now()+2700).catch(e=>e));await vi.advanceTimersByTimeAsync(0);expect(f).toHaveBeenCalledTimes(32);
 await expect(eventBody('https://www.wikidata.org/capacity-test/new',Date.now()+2700)).rejects.toMatchObject({code:'EVENT_SOURCE_CAPACITY'});
 await vi.advanceTimersByTimeAsync(1201);await Promise.all(pending);
 await expect(eventBody('https://www.wikidata.org/capacity-test/new',Date.now()+2700)).rejects.toMatchObject({code:'EVENT_SOURCE_CAPACITY'});
 releases[0](new Response('{}'));await vi.advanceTimersByTimeAsync(0);const next=eventBody('https://www.wikidata.org/capacity-test/new',Date.now()+2700);await vi.advanceTimersByTimeAsync(0);expect(f).toHaveBeenCalledTimes(33);
 for(const release of releases.slice(1))release(new Response('{}'));await vi.advanceTimersByTimeAsync(0);await next;
});
it('even a summary naming the winner as the loser never creates corroboration',async()=>{setup({summary:'Example Winner lost the event to another team.'});const out=await handleEventOutcome({event});expect(out.answer).toContain('single structured-data source (Wikidata), not independently corroborated');expect(out.source).toContain('reference link only');});
it('matched record missing English reference link is incomplete, not a miss',async()=>{const e:any=entity();delete e.sitelinks;setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_RECORD_INCOMPLETE'});});
it.each(['id','type','label'])('rejects wrong event entity %s binding',async(field)=>{const e:any=entity();if(field==='id')e.id='Q999';if(field==='type')e.type='property';if(field==='label')e.labels.en.value='Different Event 2020';setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_RECORD_INCOMPLETE'});});
it.each(['id','type','label'])('rejects wrong or absent winner entity %s binding',async(field)=>{setup();const real=globalThis.fetch;vi.stubGlobal('fetch',async(...args:any[])=>{if(!String(args[0]).includes('Q456.json'))return (real as any)(...args);const w:any={id:'Q456',type:'item',labels:{en:{value:'Example Winner'}}};if(field==='id')w.id='Q999';if(field==='type')w.type='property';if(field==='label')delete w.labels.en;return new Response(JSON.stringify({entities:{Q456:w}}));});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_RECORD_INCOMPLETE'});});
it.each(['winner','date'])('deprecated-only %s claim cannot establish a result',async(kind)=>{const e:any=entity();e.claims[kind==='winner'?'P1346':'P585'][0].rank='deprecated';setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:kind==='winner'?'EVENT_RECORD_INCOMPLETE':'EVENT_NOT_RESOLVED'});});
it.each(['winner','date'])('conflicting deprecated %s claim cannot override current claims',async(kind)=>{const e:any=entity();const c:any=claim(kind==='winner'?{id:'Q789'}:{time:'+2099-01-01T00:00:00Z'});c.rank='deprecated';e.claims[kind==='winner'?'P1346':'P585'].push(c);setup({entity:e});const out=await handleEventOutcome({event});expect(out.winner).toBe('Example Winner');expect(out.resolved_at).toBe('2020-01-01T00:00:00Z');});
it.each([undefined,'','   ','X'.repeat(201)])('missing blank or oversized English winner label is refused (%s)',async(label)=>{setup();const real=globalThis.fetch;vi.stubGlobal('fetch',async(...args:any[])=>String(args[0]).includes('Q456.json')?new Response(JSON.stringify({entities:{Q456:{id:'Q456',type:'item',labels:{en:{value:label}}}}})):(real as any)(...args));await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_RECORD_INCOMPLETE'});});
it.each(['https://example.org/wiki/Event','https://user:password@en.wikipedia.org/wiki/Event','https://en.wikipedia.org/not-wiki/Event','https://en.wikipedia.org.evil.invalid/wiki/Event'])('rejects unsafe reference origin/path %s',async(url)=>{const e=entity();e.sitelinks.enwiki.url=url;setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_RECORD_INCOMPLETE'});});
it.each(['P580','P582'])('past point with future same-year %s is not completed',async(property)=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));const e:any=entity();e.claims.P585=[claim({time:'+2026-01-01T00:00:00Z'})];e.claims[property]=[claim({time:'+2026-12-01T00:00:00Z'})];setup({entity:e});await expect(handleEventOutcome({event})).rejects.toMatchObject({code:'EVENT_NOT_RESOLVED'});});
// Rewritten 2026-12-07: the unreadable identifier is disclosed as a named limitation rather than a
// 5xx; what the test protects is that it is never served as an event miss.
it('invalid exact search identifier is a named limitation, not an event miss',async()=>{setup({hits:[{id:'P123',label:title}]});const out:any=await handleEventOutcome({event});expect(out.outcome).toBe('unresolved');expect(String(out.answer)).toContain('Wikidata');expect(String(out.answer)).not.toContain('No resolved Polymarket market');});
