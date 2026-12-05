import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {readFileSync,mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH=mkdtempSync('/tmp/filings-esef-')+'/receipts.sqlite';
process.env.SEC_USER_AGENT='VeriReceipt-Test tests@example.invalid';
import {handleFilings,__clearTickersCacheForTests} from '../src/handlers/filings';
import {fetchEsef,parseEsefEntities,matchEsefEntity,parseEsefFilings,esefInPeriod,esefEntitiesUrl,esefFilingsUrl} from '../src/handlers/filingsEsef';
import {getReceiptEvidence,getReceiptPageEvidence} from '../src/core/storage';
// REAL BYTES: tests/fixtures/esef/*.json are raw GET responses from filings.xbrl.org captured 2026-12-03 (Maersk entities, Maersk filings, a zero-hit entity search), byte for byte.
// INJECTED: fetch returns those bytes per URL; "now" is fixed to 2026-12-03 (Date only). SEC side reuses the repo's SEC fixtures (empty Atom search, one-line tickers map); the Tesla case uses the existing synthetic submission stub from filings-sec-search.test.ts.
const fx=(n:string)=>readFileSync(`tests/fixtures/esef/${n}.json`,'utf8');
const maerskE=fx('entities-maersk'),maerskF=fx('filings-maersk'),northE=fx('entities-northstar');
const emptyAtom=readFileSync('tests/fixtures/filings-search/empty.xml','utf8'),knownAtom=readFileSync('tests/fixtures/filings-search/known.xml','utf8');
const tickers={'0':{cik_str:320193,ticker:'AAPL',title:'Apple Inc.'}};
const tesla={cik:'1318605',name:'Tesla, Inc.',filings:{recent:{accessionNumber:[],filingDate:[],form:[],primaryDocument:[]},files:[]}};
const LEI='254900BLYIXBFFRLUJ90';
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-03T04:00:00Z'));});
afterEach(()=>{vi.useRealTimers();__clearTickersCacheForTests();vi.restoreAllMocks();});
function transport(o:{entities?:string|(()=>Response);filings?:string;atom?:string}={}){
 const calls:string[]=[];
 const fetchImpl=vi.fn(async(u:any)=>{const url=String(u);calls.push(url);
  if(url.includes('company_tickers'))return new Response(JSON.stringify(tickers));
  if(url.includes('browse-edgar'))return new Response(o.atom??emptyAtom);
  if(url.includes('filings.xbrl.org/api/entities?')){const e=o.entities??maerskE;return typeof e==='function'?e():new Response(e);}
  if(url.includes('filings.xbrl.org/api/entities/'))return new Response(o.filings??maerskF);
  return new Response(JSON.stringify(tesla));}) as any;
 return {fetchImpl,calls,esef:()=>calls.filter(c=>c.includes('filings.xbrl.org'))};
}
it('parser and matcher on the real fixtures',()=>{
 const hits=parseEsefEntities(maerskE)!;expect(hits.map(h=>h.name)).toEqual(['Maersk A/S','Maersk Product Tankers A/S','MAERSK TANKERS A/S']);
 expect(matchEsefEntity(hits,'Maersk A/S')).toEqual({kind:'matched',hit:{name:'Maersk A/S',lei:LEI}});
 expect(matchEsefEntity(hits,'maersk a/s')).toMatchObject({kind:'matched'});
 expect(matchEsefEntity(hits,'Maersk')).toEqual({kind:'ambiguous'});
 expect(matchEsefEntity(parseEsefEntities(northE)!,'Northstar Capital Holdings Ltd')).toEqual({kind:'none'});
 const f=parseEsefFilings(maerskF)!;expect(f).toHaveLength(4);expect(f[0]).toMatchObject({period_end:'2025-12-31',date_added:'2026-06-02 13:09:33.058060'});
 expect(f[0].report_url.startsWith('https://filings.xbrl.org/'+LEI)).toBe(true);expect(f[0].sha256).toMatch(/^[0-9a-f]{64}$/);
 expect(esefInPeriod(f,'2025-12-03','2026-12-03').map(x=>x.date_added.slice(0,10))).toEqual(['2026-06-02']);
 expect(esefInPeriod(f,'2024-05-29','2025-05-27').map(x=>x.date_added.slice(0,10))).toEqual(['2025-05-27','2024-05-29']);
 expect(parseEsefEntities('<html>')).toBeNull();expect(parseEsefFilings('{"data":[{"attributes":{}}]}')).toBeNull();
});
it('SYNTHETIC EDIT: two exact name hits are ambiguous',()=>{
 const hits=parseEsefEntities(maerskE)!;expect(matchEsefEntity([hits[0],{...hits[0],lei:'254900X3FCSJDSFQJE50'}],'Maersk A/S')).toEqual({kind:'ambiguous'});
});
it('urls: host pinned, filter encoded, wildcard characters in the name are not passed through',()=>{
 const u=esefEntitiesUrl('Maersk A/S');expect(u.startsWith('https://filings.xbrl.org/api/entities?filter=')).toBe(true);expect(u).toContain('page%5Bsize%5D=5');expect(u).not.toContain('[');
 expect(decodeURIComponent(u)).toContain('"val":"%Maersk A/S%"');expect(decodeURIComponent(esefEntitiesUrl('a%_b'))).toContain('"val":"%a b%"');
 expect(esefFilingsUrl(LEI)).toBe(`https://filings.xbrl.org/api/entities/${LEI}/filings?page%5Bsize%5D=100&sort=-date_added`);
});
it('Maersk A/S last 12 months: count 1, LEI, scope, receipt over the raw filings bytes, entities raw stored, sequential calls',async()=>{
 const t=transport();const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 const out:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:t.fetchImpl});
 expect(out).toMatchObject({entity:'Maersk A/S',lei:LEI,data_status:'ok',filing_count:1,verdict:'verified',confidence:1,source:'filings.xbrl.org',resolution_scope:'XBRL International ESEF index; annual reports only; not all filings'});
 expect(out.filings).toHaveLength(1);expect(out.filings[0]).toMatchObject({period_end:'2025-12-31',date_added:'2026-06-02 13:09:33.058060'});
 expect(out.answer).toBe('Maersk A/S (LEI 254900BLYIXBFFRLUJ90): 1 ESEF annual report filed in '+out.answer.split(' filed in ')[1].split(' per the')[0]+' per the XBRL International filings index; annual reports only.');
 expect(t.esef()).toHaveLength(2);expect(t.esef()[0]).toContain('/api/entities?');expect(t.esef()[1]).toContain(`/api/entities/${LEI}/filings`);
 const ev=await getReceiptEvidence(out.receipt.receipt_id);expect(ev.evidence!.toString()).toBe(maerskF);
 expect(JSON.stringify(out)).toContain(out.receipt.raw_response_sha256);
 expect(log.mock.calls.map(c=>String(c[0])).filter(s=>s.includes('filings_esef_resolution'))).toEqual(['{"event":"filings_esef_resolution","outcome":"matched"}']);
});
it('a window ending before the first filing gives 0 with data_status ok',async()=>{
 const out:any=await handleFilings({entity:'Maersk A/S',period:'2022-01-01..2023-01-01'},{fetchImpl:transport().fetchImpl});
 expect(out).toMatchObject({data_status:'ok',filing_count:0,filings:[],verdict:'verified'});expect(out.answer).toContain('no ESEF annual reports filed');
 const o2:any=await handleFilings({entity:'Maersk A/S',period:'2025-01-01..2025-05-26'},{fetchImpl:transport().fetchImpl});expect(o2.filing_count).toBe(0);
 const o3:any=await handleFilings({entity:'Maersk A/S',period:'2025-01-01..2025-05-27'},{fetchImpl:transport().fetchImpl});expect(o3.filing_count).toBe(1);
});
it('"Maersk" alone is AMBIGUOUS_ENTITY and the filings call is never made',async()=>{
 const t=transport();const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 await expect(handleFilings({entity:'Maersk',period:'last 12 months'},{fetchImpl:t.fetchImpl})).rejects.toMatchObject({code:'AMBIGUOUS_ENTITY'});
 expect(t.esef()).toHaveLength(1);
 expect(log.mock.calls.map(c=>String(c[0]))).toContain('{"event":"filings_esef_resolution","outcome":"ambiguous"}');
});
it('Northstar Capital Holdings Ltd (zero hits) keeps today\'s SEC no_data answer',async()=>{
 const t=transport({entities:northE});vi.spyOn(console,'log').mockImplementation(()=>{});
 const out:any=await handleFilings({entity:'Northstar Capital Holdings Ltd',period:'last 12 months'},{fetchImpl:t.fetchImpl});
 expect(out.verdict).toBe('no_data');expect(out.data_status).toBe('no_data');expect(out.answer).toContain('SEC EDGAR company search found no matching legal entity');expect(t.esef()).toHaveLength(1);
});
it('429, 403, timeout, redirect, non-JSON and oversize are ESEF_UNAVAILABLE, one call, no retry',async()=>{
 vi.spyOn(console,'log').mockImplementation(()=>{});
 const cases:Array<()=>Response>=[()=>new Response(maerskE,{status:429}),()=>new Response(maerskE,{status:403}),()=>{throw new TypeError('redirect mode is set to error');},()=>new Response('<html>blocked</html>'),()=>new Response(maerskE+' '.repeat(1_000_001))];
 for(const c of cases){const t=transport({entities:c});const out:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:t.fetchImpl});expect(out.verdict).toBe('no_data');expect(out.filing_count??null).toBeNull();expect(String(out.answer)).toMatch(/No filing count (was measured|is asserted)/);expect(t.esef()).toHaveLength(1);}
});
it('a hung index times out as ESEF_UNAVAILABLE',async()=>{
 vi.useRealTimers();vi.spyOn(console,'log').mockImplementation(()=>{});
 const t=transport({entities:(()=>new Promise<Response>(()=>{})) as any});
 const o:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:t.fetchImpl});expect(o.verdict).toBe('no_data');expect(o.filing_count??null).toBeNull();expect(String(o.answer)).toMatch(/No filing count (was measured|is asserted)/);
},10000);
it('a bad filings response after a match is ESEF_UNAVAILABLE',async()=>{
 vi.spyOn(console,'log').mockImplementation(()=>{});
 const o:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:transport({filings:'{"nope":1}'}).fetchImpl});expect(o.verdict).toBe('no_data');expect(o.filing_count??null).toBeNull();expect(String(o.answer)).toMatch(/No filing count (was measured|is asserted)/);
});
it('receipt store failure keeps RECEIPT_STORE_FAILED',async()=>{
 const o:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:transport().fetchImpl,saveReceiptImpl:async()=>{throw new Error('x');}});expect(o.verdict).toBe('no_data');expect(o.filing_count??null).toBeNull();expect(String(o.answer)).toContain('could not be stored as a receipt');
});
it('an SEC-resolved entity never calls the ESEF branch',async()=>{
 const t=transport({atom:knownAtom});vi.spyOn(console,'log').mockImplementation(()=>{});
 const out:any=await handleFilings({entity:'The Tesla Incorporated',period:'2026'},{fetchImpl:t.fetchImpl});
 expect(out.source).toBe('SEC EDGAR Submissions API');expect(t.esef()).toHaveLength(0);
});
it('a named form with an unresolved name never calls ESEF, in the entity or in form_type',async()=>{
 vi.spyOn(console,'log').mockImplementation(()=>{});
 for(const q of [{entity:'Maersk A/S 10-K',period:'last 12 months'},{entity:'Maersk A/S',period:'last 12 months',form_type:'10-K'},{entity:'Maersk A/S',period:'last 12 months',form_type:'8-K'}]){
  const t=transport();await handleFilings(q as any,{fetchImpl:t.fetchImpl}).catch(()=>{});expect(t.esef(),JSON.stringify(q)).toHaveLength(0);}
});
it('a fiscal period is refused exactly as before, with no ESEF call',async()=>{
 const t=transport();await expect(handleFilings({entity:'Maersk A/S',period:'fiscal 2025'},{fetchImpl:t.fetchImpl})).rejects.toMatchObject({code:'FISCAL_PERIOD_UNSUPPORTED'});expect(t.esef()).toHaveLength(0);
});
it('logs are closed labels only: no entity text, LEI or URL',async()=>{
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:transport().fetchImpl});
 const rows=log.mock.calls.map(c=>String(c[0])).filter(s=>s.includes('filings_esef_resolution')).join('');expect(rows).not.toMatch(/Maersk|2549|http/i);
});
it('SYNTHETIC reorder: filings are listed newest first whatever the index order',()=>{
 const f=parseEsefFilings(maerskF)!;expect(esefInPeriod([...f].reverse(),'2000-01-01','2030-01-01').map(x=>x.date_added.slice(0,4))).toEqual(['2026','2025','2024','2023']);
});
it('the entities raw bytes are stored as page 0 of the receipt evidence',async()=>{
 const out:any=await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:transport().fetchImpl});
 const ev=await getReceiptPageEvidence(out.receipt.receipt_id,0);expect(ev.evidence!.toString()).toBe(maerskE);
});
it('requests refuse redirects and carry the JSON:API accept header',async()=>{
 const t=transport();await handleFilings({entity:'Maersk A/S',period:'last 12 months'},{fetchImpl:t.fetchImpl});
 const inits=t.fetchImpl.mock.calls.filter((c:any[])=>String(c[0]).includes('filings.xbrl.org')).map((c:any[])=>c[1]);
 expect(inits).toHaveLength(2);for(const i of inits){expect(i.redirect).toBe('error');expect(i.headers.Accept).toBe('application/vnd.api+json');}
});
it('fetchEsef refuses any other host without a request, and a response from another host',async()=>{
 const f=vi.fn(async()=>new Response('{}'));await expect(fetchEsef(f as any,'https://example.invalid/api/entities')).rejects.toMatchObject({code:'ESEF_UNAVAILABLE'});expect(f).not.toHaveBeenCalled();
 const r=new Response('{}');Object.defineProperty(r,'url',{value:'https://example.invalid/x'});await expect(fetchEsef((async()=>r) as any,'https://filings.xbrl.org/api/entities?x=1')).rejects.toMatchObject({code:'ESEF_UNAVAILABLE'});
});
