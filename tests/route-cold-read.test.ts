import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {COLD_START_READ_MS,markProvidersColdForTests,resetRouteGeocoderForTests,resolveRoutePlace} from '../src/handlers/routeGeocoder';
// Real capture: the street geocoder body already recorded for the route-ranked fixture.
const raw=(n:string)=>readFileSync(join(__dirname,'fixtures/route-ranked',n+'.json'),'utf8');
// Names the city index has no city for, so the street geocoder is the one that has to answer.
const LANDMARKS=['Space Needle','Pike Place'];
// SYNTHETIC, labelled: a city index body, only its timing matters here.
const city=(q:string)=>JSON.stringify({results:[{name:q,latitude:10+q.length,longitude:20+q.length,admin1:'A',country:'C',feature_code:'PPL',population:1000000}]});
let warn:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-05T00:55:00Z');resetRouteGeocoderForTests();warn=vi.spyOn(console,'warn').mockImplementation(()=>{});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();warn.mockRestore();});
// Every geocoder answer takes `delayMs` of wall clock, and drops out when the read aborts at its own timeout.
function stub(d:{om:number;ph:number}){const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));
  if(url.hostname==='nominatim.openstreetmap.org')return new Response('',{status:500});
  const om=url.hostname==='geocoding-api.open-meteo.com';const ph=url.hostname==='photon.komoot.io';
  if(om||ph){calls.push((om?'OM:':'PH:')+(url.searchParams.get(om?'name':'q')));
   const q=url.searchParams.get(om?'name':'q')!;
   const body=om?(LANDMARKS.includes(q)?JSON.stringify({results:[]}):city(q)):raw('photon-lincoln-memorial');
   await new Promise<void>((res,rej)=>{const t=setTimeout(res,om?d.om:d.ph);init?.signal?.addEventListener('abort',()=>{clearTimeout(t);rej(new Error('aborted'));});});
   return new Response(body);}
  const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
  return new Response(JSON.stringify({code:'Ok',routes:[{duration:1000,distance:5000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));});
 return calls;}
const run=async<T>(p:Promise<T>,ms=8000)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
const failures=(prov:string)=>warn.mock.calls.map((c:any[])=>String(c[0])).filter((l:string)=>l.includes('route_geocoder_read_failed')&&l.includes('"provider":"'+prov+'"')).map((l:string)=>JSON.parse(l));
const omFailures=()=>warn.mock.calls.map((c:any[])=>String(c[0])).filter((l:string)=>l.includes('route_geocoder_read_failed')&&l.includes('"provider":"Open-Meteo"')).map((l:string)=>JSON.parse(l));
// The production failure: an instance ~4 s old, first geocoder read paying DNS and TLS, aborted at the steady-state
// 1200 ms and answered 502 GEOCODER_UNREACHABLE after 1542 ms.
it('the first read of a host after boot may use the cold allowance, so a slow cold connect still answers',async()=>{
 markProvidersColdForTests();stub({om:2000,ph:100});
 const r:any=await run(resolveRoutePlace('Aville'));
 expect(r.ok).toBe(true);
 expect(omFailures().length).toBe(0);
});
it('steady state is unchanged: the same 2 s read on a warm host still times out at 1200 ms',async()=>{
 stub({om:2000,ph:100}); // resetRouteGeocoderForTests has left every host warm
 const r:any=await run(resolveRoutePlace('Bville'));
 const fails=omFailures();
 expect(fails.length).toBe(1);
 expect(fails[0].timeout).toBe(true);
 expect(fails[0].elapsed_ms).toBeGreaterThanOrEqual(1200);
 expect(fails[0].elapsed_ms).toBeLessThan(1500);
 void r;
});
it('the cold allowance never outlives the request deadline',async()=>{
 markProvidersColdForTests();stub({om:2000,ph:100});
 const r:any=await run(resolveRoutePlace('Aville',Date.now()+1500),4000);
 // The read cannot use the 2500 ms allowance past the deadline: it fails inside the 1500 ms this request has left.
 const fails=omFailures();
 expect(fails.length).toBe(1);
 expect(fails[0].timeout).toBe(true);
 expect(fails[0].elapsed_ms).toBeLessThanOrEqual(1500);
 expect(fails[0].elapsed_ms).toBeLessThan(COLD_START_READ_MS);
 void r;
});
it('only the first read of a host is cold: a later slow read is back on the steady-state timeout',async()=>{
 markProvidersColdForTests();stub({om:2000,ph:100});
 await run(resolveRoutePlace('Aville'));
 expect(omFailures().length).toBe(0);
 await run(resolveRoutePlace('Cville'));
 expect(omFailures().length).toBe(1);
});

// A cold host must never lose room it already had: Photon's own timeout is longer than the cold value, so the cold
// value is a floor there. At 61ce58a a 3 s first Photon read answered; the allowance must not cut it to 2500.
it("a cold host keeps its own longer timeout: a 3 s first street-geocoder read still answers",async()=>{
 markProvidersColdForTests();stub({om:100,ph:3000});
 const r:any=await run(resolveRoutePlace('Space Needle'));
 expect(r.ok).toBe(true);
 expect(failures('Photon').length).toBe(0);
});
// The incident's first read never completed, so the host was still cold for the read after it (2193 ms, fine).
it('a cold read that fails leaves the host cold, so the next read still gets the allowance',async()=>{
 markProvidersColdForTests();stub({om:3000,ph:100});
 const first:any=await run(resolveRoutePlace('Aville'));
 expect(first.ok).toBe(false);
 expect(omFailures().length).toBe(1);
 stub({om:2000,ph:100});
 const second:any=await run(resolveRoutePlace('Dville'));
 expect(second.ok).toBe(true);
 expect(omFailures().length).toBe(1); // the 2 s read was still allowed the cold floor; nothing new failed
});
