vi.mock('../src/handlers/slaSourceCache',()=>({readSlaBody:async(url:string,_host:string,ua:string)=>{const cap=(globalThis as {__slaCapacityFor?:string}).__slaCapacityFor;if(cap&&(cap==='all'||url.includes(cap)))throw Object.assign(new Error('queue'),{code:'STATUSPAGE_CAPACITY'});const r=await fetch(url,{headers:{'User-Agent':ua}});if(!r.ok)throw new Error('source unavailable');return {url,raw:await r.text(),fetchedAt:new Date().toISOString()};}}));
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
vi.mock('../src/core/storage',async original=>({...await original<typeof import('../src/core/storage')>(),saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {sha256Hex} from '../src/core/receipt';
import {handleSlaCompliance} from '../src/handlers/slaCompliance';
import {buildServer} from '../src/server';
const summary=readFileSync(join(__dirname,'fixtures/sla-resolution/github-summary.json'),'utf8');
const incidents=readFileSync(join(__dirname,'fixtures/sla-compliance/github-incidents.json'),'utf8');
// THE NETWORK GUARD (2026-12-19). This file used to let some cases call githubstatus.com for real: the eight-spelling
// loop below had no stub and no fake clock, so it made eight HTTPS requests per run and asserted on a path that degrades
// to period "30" with STATUSPAGE_MALFORMED whenever the network hiccuped. A test that reaches the internet is a test
// that fails for reasons nobody can reproduce. This stub is installed for every case; a case that needs a body
// overrides it, and a case that forgets now fails loudly instead of quietly going out.
const NETWORK_REACHED = () => { throw new Error('a test in this file reached the network'); };
beforeEach(()=>{vi.stubGlobal('fetch', NETWORK_REACHED);});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.clearAllMocks();delete (globalThis as {__slaCapacityFor?:string}).__slaCapacityFor;});
it.each(['2026-13','last month','nonsense','91d','0d','999999 days'])('free string %s is 200 with unknown nulls and no guessed fetch',async(period)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);const app=buildServer();
 try {
 const r=await app.inject({method:'GET',url:'/v1/sla-compliance?service=github&period='+encodeURIComponent(period)});
 expect(r.statusCode).toBe(200);const out=r.json();expect(out.status).toBe('unknown');expect(out.period).toBe(period);
 expect(out.uptime_pct).toBeNull();expect(out.sla_target_pct).toBeNull();expect(out.compliant).toBeNull();expect(out.confidence).toBe(0);expect(f).not.toHaveBeenCalled();
 const [receipt,evidence]=vi.mocked(saveReceipt).mock.calls[0];expect(receipt.raw_response_sha256).toBe(sha256Hex(evidence));expect(JSON.parse(evidence).period_days).toBeNull();
 }finally{await app.close();}
});
it.each(['30d','last 30 days','30 days','the past 30 days'])('resolved period %s uses only the captured source window',async(period)=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 const out=await handleSlaCompliance({service:'github',period});expect(out.period).toBe('30d');expect(out.status).toBe('found');expect(out.uptime_pct).toBe(99.3056);
});
it('missing period answers with the measured-nothing envelope, not a 400',async()=>{const out=await handleSlaCompliance({service:'github'});expect(out.reason_code).toBe('MISSING_PARAM');expect(out.measured).toBe(false);expect(out.uptime_pct).toBeNull();expect(out.compliant).toBeNull();});
it('missing service answers with the measured-nothing envelope and names the accepted services',async()=>{const out=await handleSlaCompliance({period:'30'});expect(out.reason_code).toBe('MISSING_PARAM');expect(String(out.reason)).toContain('github');});
it('a bare number is a day count, and every accepted spelling gives the same window',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 const f=vi.fn(async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 vi.stubGlobal('fetch',f);
 for(const p of ['30','30d','30 days','last 30 days','last 30','p30','p30d','P30D']){
  const out=await handleSlaCompliance({service:'github',period:p});
  expect(out.period,p).toBe('30d');
  // Resolved, not degraded: the window is the captured one, so a network hiccup can no longer move this assertion.
  expect(out.status,p).toBe('found');
  expect(out.uptime_pct,p).toBe(99.3056);
 }
});
it('every period name the answer advertises is a name the handler reads',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 const missing=await handleSlaCompliance({service:'github'});
 expect(missing.accepted_names).toEqual(['period','window','days']);
 expect(String(missing.reason)).toContain('p30');expect(String(missing.reason)).toContain('last 30');
 for(const name of ['period','window','days']){
  const out=await handleSlaCompliance({service:'github',[name]:'30'});
  expect(out.reason_code,name).toBeUndefined();expect(out.status,name).toBe('found');expect(out.period,name).toBe('30d');expect(out.uptime_pct,name).toBe(99.3056);
 }
});
it('an empty service name falls through to the url alias instead of answering missing',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 const out=await handleSlaCompliance({service:'',url:'https://www.githubstatus.com/',period:'30'});
 expect(out.reason_code).toBeUndefined();expect(out.status).toBe('found');expect(out.service).toBe('https://www.githubstatus.com');
});
it('a credential or token in a url-form service never reaches the answer or the evidence',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleSlaCompliance({service:'',url:'https://svc:tok-4f2a@www.githubstatus.com/?token=tok-4f2a',period:'30'});
 const served=JSON.stringify(out);
 expect(served).not.toContain('tok-4f2a');
 expect(served).not.toContain('svc:');
 expect(String(out.answer)).toContain('https://www.githubstatus.com');
 const [,evidence]=vi.mocked(saveReceipt).mock.calls[0];
 expect(String(evidence)).not.toContain('tok-4f2a');
 expect(f).not.toHaveBeenCalled();
});
it('a long url-form service is accepted and echoed as its origin without a port',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 // A pasted browser URL is long by nature: it answers, it is never INVALID_SERVICE.
 const long='https://github.com/'+'a'.repeat(60);
 const out=await handleSlaCompliance({url:long,period:'30'});
 expect(out.reason_code).toBeUndefined();expect(out.status).toBe('not_found');expect(out.measured).not.toBe(true);
 expect(out.service).toBe('https://github.com');
 expect(String(out.answer)).toContain('uptime over the requested period is not measured here');
 const ported=await handleSlaCompliance({service:'',url:'https://www.githubstatus.com:8443/',period:'30'});
 expect(ported.reason_code).toBeUndefined();
 expect(ported.service).toBe('https://www.githubstatus.com');
 expect(JSON.stringify(ported)).not.toContain(':8443');
});
it('evidence that cannot be stored answers 200 with no value claimed, never a 5xx',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 vi.mocked(saveReceipt).mockRejectedValueOnce(Error('disk'));
 const out=await handleSlaCompliance({service:'github',period:'30'});
 expect(out.reason_code).toBe('RECEIPT_PERSIST_FAILED');expect(out.status).toBe('unavailable');
 expect(out.uptime_pct).toBeNull();expect(out.sla_target_pct).toBeNull();expect(out.compliant).toBeNull();
 expect(out.verdict).toBe('unverified');expect(out.confidence).toBe(0);expect(out.measured).toBe(false);
 expect(String(out.answer)).toContain('could not be stored as evidence');
});
it('a binding-check whose evidence cannot be stored names that, never a measurement',async()=>{
 vi.mocked(saveReceipt).mockRejectedValueOnce(Error('disk'));
 const out=await handleSlaCompliance({service:'github',period:'nonsense'});
 expect(out.reason_code).toBe('RECEIPT_PERSIST_FAILED');expect(out.status).toBe('unavailable');
 expect(out.measured).toBe(false);expect(out.uptime_pct).toBeNull();expect(out.compliant).toBeNull();
 expect(String(out.answer)).toContain('the binding-check evidence could not be stored');
 expect(String(out.answer)).not.toContain('the measurement could not be stored');
});
it('a read held back by our own pacing queue does not blame the source',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 (globalThis as {__slaCapacityFor?:string}).__slaCapacityFor='all';
 const out=await handleSlaCompliance({service:'github',period:'30'});
 expect(out.reason_code).toBe('STATUSPAGE_CAPACITY');expect(out.measured).toBe(false);expect(out.uptime_pct).toBeNull();
 expect(String(out.answer)).toContain('held back by our own pacing queue');
 expect(String(out.answer)).not.toContain('statuspage incident source could not be read');
});
it('a pacing hold on the incidents page read is named as ours, not as the source',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 (globalThis as {__slaCapacityFor?:string}).__slaCapacityFor='incidents.json';
 const out=await handleSlaCompliance({service:'github',period:'30'});
 expect(out.reason_code).toBe('STATUSPAGE_CAPACITY');expect(out.measured).toBe(false);expect(out.uptime_pct).toBeNull();
 expect(String(out.answer)).toContain('held back by our own pacing queue');
 expect(String(out.answer)).not.toContain('the statuspage incident source could not be read');
});
it('a pacing hold on the history read does not blame the vendor history page',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async(url:unknown)=>new Response(String(url).includes('summary.json')?summary:String(url).includes('&page=1')?incidents:JSON.stringify({incidents:[]})));
 (globalThis as {__slaCapacityFor?:string}).__slaCapacityFor='history.json';
 const out=await handleSlaCompliance({service:'github',period:'2026-10'});
 expect(out.reason_code).toBeUndefined();expect(out.uptime_pct).toBeNull();expect(out.status).toBe('unknown');expect(out.verdict).toBe('unverified');expect(out.confidence).toBe(0);
 expect(String(out.answer)).toContain('held back by our own pacing queue');
 expect(String(out.answer)).not.toContain('the vendor history page could not be read');
});
it('an unbound service says the period was not measured and claims no verdict',async()=>{
 const out=await handleSlaCompliance({service:'acme-internal',period:'30'});
 expect(out.answer).toContain('uptime over the requested period is not measured here');
 expect(out.answer).toContain('Unknown is not zero and not fully operational');
 expect(out.verdict).toBe('unverified');expect(out.confidence).toBe(0);
 expect(out.uptime_pct).toBeNull();expect(out.sla_target_pct).toBeNull();expect(out.compliant).toBeNull();
});
it('unknown service and calendar period remain not_found without arithmetic',async()=>{const f=vi.fn();vi.stubGlobal('fetch',f);const out=await handleSlaCompliance({service:'unbound service',period:'2026-10'});expect(out.status).toBe('not_found');expect(out.uptime_pct).toBeNull();expect(f).not.toHaveBeenCalled();});

// THE DEGRADATION IS COVERED, NOT MERELY AVOIDED, AND IT IS SPELLING-DEPENDENT (19 Dec: reconciled).
// When the source cannot be read the handler never resolves the window, so out.period ECHOES THE RAW INPUT rather than
// normalising it: "30" answers "30", "30d" answers "30d", "30 days" answers "30 days". That is why two people driving
// the same handler reported different periods - they drove different spellings. The assertion is per-spelling for
// exactly that reason, and it pins the behaviour that actually happens instead of one reading of it.
it.each(['30','30d','30 days','last 30 days','last 30','p30','p30d','P30D'])('an unread source with period %s echoes the raw input and measures nothing',async(period)=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
 vi.stubGlobal('fetch',async()=>{throw new Error('source down');});
 const out:any=await handleSlaCompliance({service:'github',period});
 expect(out.period).toBe(period);
 expect(out.reason_code).toBe('STATUSPAGE_MALFORMED');
 expect(out.status).toBe('unavailable');
 expect(out.uptime_pct).toBeNull();
 expect(out.compliant).toBeNull();
});
