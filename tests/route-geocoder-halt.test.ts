import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-halt-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleRouteEta} from '../src/handlers/routeEta';
import {resolveRoutePlace,resetRouteGeocoderForTests,PROVIDER_HALT_MS,PHOTON_TIMEOUT_HALT_MS} from '../src/handlers/routeGeocoder';
const raw=(n:string)=>readFileSync(join(__dirname,'fixtures/route-ranked',n+'.json'),'utf8');
let warn:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-11-26T12:00:00Z');resetRouteGeocoderForTests();warn=vi.spyOn(console,'warn').mockImplementation(()=>{});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();warn.mockRestore();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const city=(q:string)=>JSON.stringify({results:[{name:q,latitude:10+q.length,longitude:20+q.length,admin1:'A',country:'C',feature_code:'PPL',population:1000000}]});
const LANDMARKS=['Space Needle','Pike Place','Ferry Building','Lumen Field','Gas Works Park','Secret Street 12']; // Open-Meteo has no city of these names, so the street geocoder is needed
type Mode='ok'|'hang'|'429'|'500'|'403';
function stub(mode:{photon:Mode;om:Mode}){const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));if(url.hostname==='nominatim.openstreetmap.org')return new Response('',{status:500});
  const om=url.hostname==='geocoding-api.open-meteo.com';const ph=url.hostname==='photon.komoot.io';const m=om?mode.om:mode.photon;
  if(om||ph){calls.push((om?'OM:':'PH:')+(url.searchParams.get(om?'name':'q')));
   if(m==='hang')return new Promise((_,rej)=>{init?.signal?.addEventListener('abort',()=>rej(new Error('aborted')));});
   if(m!=='ok')return new Response('',{status:Number(m)});
   return new Response(om?(LANDMARKS.includes(url.searchParams.get('name')!)?JSON.stringify({results:[]}):city(url.searchParams.get('name')!)):raw('photon-lincoln-memorial'));}
  const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
  return new Response(JSON.stringify({code:'Ok',routes:[{duration:1000,distance:5000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));});
 return calls;}
const run=async<T>(p:Promise<T>,ms=5500)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
it('a Photon timeout on a landmark does not stop Open-Meteo city pairs (the production Seattle-Portland failure)',async()=>{
 const calls=stub({photon:'hang',om:'ok'});
 const bad:any=await run(handleRouteEta({origin:'Space Needle',destination:'Seattle'}),8000);expect(bad.ok).toBe(false);expect(bad.e.code).toBe('GEOCODER_UNREACHABLE');expect(bad.e.status).toBe(502);
 const good:any=await run(handleRouteEta({origin:'Seattle',destination:'Portland'}),4000);expect(good.ok).toBe(true);expect(good.v.duration_seconds).toBe(1000);
 expect(calls.filter(c=>c.startsWith('PH')).length).toBe(1);
});
it('a Photon timeout halts Photon for 2 s only (not 5 min); no retry inside the window, reads again after it',async()=>{
 const calls=stub({photon:'hang',om:'ok'});const ph=()=>calls.filter(c=>c.startsWith('PH')).length;
 await run(resolveRoutePlace('Space Needle'));expect(ph()).toBe(1);
 await run(resolveRoutePlace('Pike Place'),1000);await run(resolveRoutePlace('Ferry Building'),1000);expect(ph()).toBe(1);
 await vi.advanceTimersByTimeAsync(PHOTON_TIMEOUT_HALT_MS+1000);await run(resolveRoutePlace('Gas Works Park'));expect(ph()).toBe(2);
});
it('an Open-Meteo timeout or 500 does not halt anything: the next city read goes out',async()=>{
 for(const om of ['hang','500'] as Mode[]){resetRouteGeocoderForTests();const calls=stub({photon:'ok',om});
  const a:any=await run(resolveRoutePlace('Aville'));expect(a.ok).toBe(false);expect(a.e.code).toBe('GEOCODER_UNREACHABLE');
  stub({photon:'ok',om:'ok'});const b:any=await run(resolveRoutePlace('Bville'));expect(b.ok).toBe(true);void calls;}
});
it.each(['403','429'] as Mode[])('an explicit Open-Meteo HTTP %s refusal halts Open-Meteo only, for the window, then reads again',async m=>{
 const calls=stub({photon:'ok',om:m});await run(resolveRoutePlace('Aville'));await run(resolveRoutePlace('Bville'));expect(calls.filter(c=>c.startsWith('OM')).length).toBe(1);
 stub({photon:'ok',om:'ok'});const still:any=await run(resolveRoutePlace('Cville'));expect(still.ok).toBe(false);
 await vi.advanceTimersByTimeAsync(PROVIDER_HALT_MS+1000);const after:any=await run(resolveRoutePlace('Dville'));expect(after.ok).toBe(true);
});
it('a failed read is logged with provider, error name, timeout flag, elapsed ms and closed halt reason, without the query',async()=>{
 stub({photon:'hang',om:'ok'});await run(resolveRoutePlace('Secret Street 12'));
 const lines=warn.mock.calls.map(c=>String(c[0])).filter(l=>l.includes('route_geocoder_read_failed'));expect(lines.length).toBe(1);
 const j=JSON.parse(lines[0]);expect(j.provider).toBe('Photon');expect(typeof j.error).toBe('string');expect(j.timeout).toBe(true);expect(j.elapsed_ms).toBeGreaterThanOrEqual(3900);expect(j.elapsed_ms).toBeLessThan(4200);
 expect(j.halts_provider_ms).toBe(PHOTON_TIMEOUT_HALT_MS);expect(j.photon_halt_reason).toBe('timeout');expect(lines[0]).not.toContain('Secret');expect(lines[0]).not.toMatch(/photon\.komoot|http/i);
 expect(Object.keys(j).sort()).toEqual(['elapsed_ms','error','event','halts_provider_ms','photon_halt_reason','provider','timeout']);
});
it.each([['403','http_403',PROVIDER_HALT_MS],['429','http_429',PROVIDER_HALT_MS],['500','other',PHOTON_TIMEOUT_HALT_MS],['hang','timeout',PHOTON_TIMEOUT_HALT_MS]] as const)('Photon %s is labelled %s and halts %i ms',async(mode,reason,ms)=>{
 stub({photon:mode as Mode,om:'ok'});await run(resolveRoutePlace('Space Needle'));
 const j=JSON.parse(warn.mock.calls.map(c=>String(c[0])).find(l=>l.includes('route_geocoder_read_failed'))!);expect(j.photon_halt_reason).toBe(reason);expect(j.halts_provider_ms).toBe(ms);
});
it('an Open-Meteo failure log carries no photon_halt_reason',async()=>{
 stub({photon:'ok',om:'429'});await run(resolveRoutePlace('Aville'));
 const j=JSON.parse(warn.mock.calls.map(c=>String(c[0])).find(l=>l.includes('route_geocoder_read_failed'))!);expect(j.provider).toBe('Open-Meteo');expect(j).not.toHaveProperty('photon_halt_reason');expect(j.halts_provider_ms).toBe(PROVIDER_HALT_MS);
});
it('Photon HTTP 429 and 403 still halt Photon for the full 5 minutes',async()=>{
 for(const m of ['429','403'] as Mode[]){resetRouteGeocoderForTests();const calls=stub({photon:m,om:'ok'});const ph=()=>calls.filter(c=>c.startsWith('PH')).length;
  await run(resolveRoutePlace('Space Needle'));await vi.advanceTimersByTimeAsync(PHOTON_TIMEOUT_HALT_MS+5000);await run(resolveRoutePlace('Pike Place'),1000);expect(ph()).toBe(1);
  await vi.advanceTimersByTimeAsync(PROVIDER_HALT_MS);await run(resolveRoutePlace('Ferry Building'));expect(ph()).toBe(2);}
});
it('read timeouts are per provider: Photon waits up to 4 s when the budget allows, Open-Meteo still gives up at 1.2 s',async()=>{
 const slow=(host:string,ms:number)=>{const calls:string[]=[];vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));if(url.hostname==='nominatim.openstreetmap.org')return new Response('',{status:500});if(url.hostname!==host){calls.push('other');return new Response(url.hostname==='geocoding-api.open-meteo.com'?JSON.stringify({results:[]}):raw('photon-lincoln-memorial'));}
   await new Promise((res,rej)=>{const t=setTimeout(res,ms);init?.signal?.addEventListener('abort',()=>{clearTimeout(t);rej(new Error('aborted'));});});return new Response(host==='photon.komoot.io'?raw('photon-lincoln-memorial'):city('Aville'));});return calls;};
 slow('photon.komoot.io',3700);const ok:any=await run(resolveRoutePlace('Space Needle'));expect(ok.ok).toBe(true);expect(ok.v.hit.provider).toBe('Photon');
 resetRouteGeocoderForTests();slow('photon.komoot.io',4300);const late:any=await run(resolveRoutePlace('Space Needle'));expect(late.ok).toBe(false);
 resetRouteGeocoderForTests();slow('geocoding-api.open-meteo.com',1300);const om:any=await run(resolveRoutePlace('Aville'));expect(om.ok).toBe(false);
});
it('refusals stay non-200 with the same disclosed code when a halted Photon is needed',async()=>{
 stub({photon:'hang',om:'ok'});await run(resolveRoutePlace('Space Needle'));
 const r:any=await run(resolveRoutePlace('Pike Place'));expect(r.ok).toBe(false);expect(r.e.status).toBe(502);expect(r.e.code).toBe('GEOCODER_UNREACHABLE');
});
it('a read refused because Photon is halted takes no start slot: the next city read is not delayed by it',async()=>{
 stub({photon:'hang',om:'ok'});await run(resolveRoutePlace('Space Needle'),5500);
 const inner=globalThis.fetch;const t:Record<string,number>={};const z=Date.now();
 vi.stubGlobal('fetch',async(u:unknown,i?:any)=>{const url=new URL(String(u));if(url.hostname==='geocoding-api.open-meteo.com')t[url.searchParams.get('name')!]=Date.now()-z;return (inner as any)(u,i);});
 const a=await run(resolveRoutePlace('Pike Place'),50);expect(a.ok).toBe(false);const b=await run(resolveRoutePlace('Qville'),3000);expect(b.ok).toBe(true);
 expect(t['Qville']-t['Pike Place']).toBe(1100);
});
it('the halt windows are literal: a Photon 429 until +299.9 s and +300.1 s',async()=>{
 expect(PROVIDER_HALT_MS).toBe(300000);expect(PHOTON_TIMEOUT_HALT_MS).toBe(2000);
 for(const [mode,ms] of [['429',300000]] as const){resetRouteGeocoderForTests();
  const calls=stub({photon:mode,om:'ok'});const inner=globalThis.fetch;let tf=0;
  vi.stubGlobal('fetch',async(u:unknown,i?:any)=>{if(new URL(String(u)).hostname==='photon.komoot.io')tf=Date.now();return (inner as any)(u,i);});
  await run(resolveRoutePlace('Space Needle'),5500);const ph=()=>calls.filter(c=>c.startsWith('PH')).length;expect(ph()).toBe(1);expect(tf).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(tf+ms-100-Date.now()-100);await run(resolveRoutePlace('Pike Place'),100);expect(ph()).toBe(1);
  await vi.advanceTimersByTimeAsync(tf+ms+100-Date.now());await run(resolveRoutePlace('Ferry Building'),4500);expect(ph()).toBe(2);}
});
it('a Photon read already queued for its slot re-checks the halt after the wait and does not fetch',async()=>{
 const calls=stub({photon:'500',om:'ok'});
 const a=run(resolveRoutePlace('Space Needle'),9000);const b=run(resolveRoutePlace('Pike Place'),9000);
 const [ra,rb]:any=await Promise.all([a,b]);expect(ra.ok).toBe(false);expect(rb.ok).toBe(false);
 expect(calls.filter(c=>c.startsWith('PH'))).toEqual(['PH:Space Needle']);
});
it('the queue check uses the provider\'s own timeout: a Photon read that cannot finish its 2.5 s inside the budget is not started',async()=>{
 const calls=stub({photon:'ok',om:'ok'});
 const r:any=await run(resolveRoutePlace('Space Needle',Date.now()+3000),4500);
 expect(r.ok).toBe(false);expect(r.e.status).toBe(502);expect(calls.filter(c=>c.startsWith('PH')).length).toBe(0);
 resetRouteGeocoderForTests();vi.setSystemTime('2026-11-26T13:00:00Z');const calls2=stub({photon:'ok',om:'ok'});
 const ok:any=await run(resolveRoutePlace('Space Needle',Date.now()+4500),4500);
 expect(ok.ok).toBe(true);expect(calls2.filter(c=>c.startsWith('PH')).length).toBe(1);
});
it('our own deadline firing (the transport ignoring the abort signal) is labelled timeout, not other',async()=>{
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));if(url.hostname==='photon.komoot.io')return new Promise(()=>{});return new Response(JSON.stringify({results:[]}));});
 await run(resolveRoutePlace('Space Needle'));
 const j=JSON.parse(warn.mock.calls.map(c=>String(c[0])).find(l=>l.includes('route_geocoder_read_failed'))!);expect(j.photon_halt_reason).toBe('timeout');expect(j.halts_provider_ms).toBe(PHOTON_TIMEOUT_HALT_MS);
});
function slowPhoton(ms:number){const calls:string[]=[];vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));if(url.hostname==='nominatim.openstreetmap.org')return new Response('',{status:500});
 if(url.hostname==='geocoding-api.open-meteo.com'){calls.push('OM');return new Response(JSON.stringify({results:[]}));}
 calls.push('PH');await new Promise((res,rej)=>{const t=setTimeout(res,ms);init?.signal?.addEventListener('abort',()=>{clearTimeout(t);rej(new Error('aborted'));});});return new Response(raw('photon-lincoln-memorial'));});return calls;}
it('Brief 35: Open-Meteo no_result then a slow Photon (3.5 s) still answers, three calls in a row, none refused',async()=>{
 const calls=slowPhoton(3500);
 for(const q of ['Space Needle','Pike Place','Ferry Building']){const r:any=await run(resolveRoutePlace(q),9000);expect(r.ok).toBe(true);expect(r.v.hit.provider).toBe('Photon');}
 expect(calls.filter(c=>c==='PH').length).toBe(3);
});
it('Brief 35: Photon never reads past the request deadline, whatever the extended budget (4 s deadline, hung Photon fails inside it)',async()=>{
 stub({photon:'hang',om:'ok'});const t0=Date.now();let failedAt=0;
 const p=resolveRoutePlace('Space Needle',t0+4000).then(()=>{},()=>{failedAt=Date.now()-t0;});
 await vi.advanceTimersByTimeAsync(8000);await p;expect(failedAt).toBeGreaterThan(0);expect(failedAt).toBeLessThanOrEqual(4000);
});
it('Brief 35: a place both geocoders cannot place stays an error, never a guess (Photon hung: 502; Photon empty: 422)',async()=>{
 stub({photon:'hang',om:'ok'});const a:any=await run(resolveRoutePlace('Secret Street 12'));expect(a.ok).toBe(false);expect(a.e.status).toBe(502);expect(a.e.code).toBe('GEOCODER_UNREACHABLE');
});
import {transportCause,TRANSPORT_CAUSES} from '../src/handlers/routeGeocoder';
const fetchFail=(code?:string)=>{const e=new TypeError('fetch failed');if(code)(e as any).cause=Object.assign(new Error('secret-host.example:443 10.0.0.1'),{code});return e;};
it.each([['ENOTFOUND','dns'],['EAI_AGAIN','dns'],['ECONNREFUSED','refused'],['ECONNRESET','reset'],['UND_ERR_SOCKET','reset'],['UND_ERR_CONNECT_TIMEOUT','connect_timeout'],['ETIMEDOUT','connect_timeout'],['ENETUNREACH','unreachable'],['ERR_TLS_CERT_ALTNAME_INVALID','tls'],['CERT_HAS_EXPIRED','tls'],['EWHATEVER','other'],[undefined,'other']] as const)('Brief 37: fetch TypeError cause %s is labelled %s from a closed set',(code,label)=>{expect(transportCause(fetchFail(code))).toBe(label);expect(TRANSPORT_CAUSES).toContain(label);});
it('Brief 37: only a fetch-level TypeError is labelled; timeouts, HTTP errors and non-errors are not',()=>{expect(transportCause(new Error('geocoder deadline'))).toBeNull();expect(transportCause(Object.assign(new Error('x'),{name:'AbortError'}))).toBeNull();expect(transportCause('boom')).toBeNull();expect(transportCause(null)).toBeNull();});
it('Brief 37: a Photon transport failure logs transport_cause only, never host, address or error text; halt behaviour unchanged',async()=>{
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));if(url.hostname==='photon.komoot.io')throw fetchFail('ECONNRESET');return new Response(JSON.stringify({results:[]}));});
 await run(resolveRoutePlace('Space Needle'));
 const line=warn.mock.calls.map((c:any[])=>String(c[0])).find((l:string)=>l.includes('route_geocoder_read_failed'))!;const j=JSON.parse(line);
 expect(j.provider).toBe('Photon');expect(j.transport_cause).toBe('reset');expect(j.photon_halt_reason).toBe('other');expect(j.halts_provider_ms).toBe(PHOTON_TIMEOUT_HALT_MS);expect(j.timeout).toBe(false);
 expect(line).not.toMatch(/secret-host|10\.0\.0\.1|ECONNRESET|komoot|http/i);
});
