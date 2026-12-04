import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-refusal-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {resolveRoutePlace,resetRouteGeocoderForTests} from '../src/handlers/routeGeocoder';
let warn:ReturnType<typeof vi.spyOn>,info:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-04T12:00:00Z');resetRouteGeocoderForTests();warn=vi.spyOn(console,'warn').mockImplementation(()=>{});info=vi.spyOn(console,'info').mockImplementation(()=>{});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();warn.mockRestore();info.mockRestore();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const city=(q:string)=>JSON.stringify({results:[{name:q,latitude:10+q.length,longitude:20+q.length,admin1:'A',country:'C',feature_code:'PPL',population:1000000}]});
const calls:{host:string;t:number}[]=[];let t0=0;
function stub(){calls.length=0;t0=Date.now();vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));calls.push({host:url.hostname,t:Date.now()-t0});
 if(url.hostname==='geocoding-api.open-meteo.com')return new Response(city(url.searchParams.get('name')!));
 if(url.hostname==='photon.komoot.io')return new Response('',{status:500});
 if(url.hostname==='nominatim.openstreetmap.org')return new Response('[]');
 throw new Error('unexpected host');});}
const run=async<T>(p:Promise<T>,ms=8000)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
const refusals=()=>warn.mock.calls.map((c:any[])=>String(c[0])).filter((l:string)=>l.includes('route_geocode_queue_refused'));
it('a read refused for the queue logs one closed line: provider, wait bucket and remaining-budget bucket, never the query or host',async()=>{
 stub();const r:any=await run(resolveRoutePlace('Secret Street 12',Date.now()+1000));
 expect(r.ok).toBe(false);expect(r.e.code).toBe('GEOCODER_BUSY');
 const lines=refusals();expect(lines.length).toBe(1);const j=JSON.parse(lines[0]);
 expect(j).toEqual({event:'route_geocode_queue_refused',provider:'Open-Meteo',wait_ms_bucket:'none',remaining_ms_bucket:'1_2s'});
 expect(Object.keys(j).sort()).toEqual(['event','provider','remaining_ms_bucket','wait_ms_bucket']);
 expect(lines[0]).not.toMatch(/Secret|geocoding-api|komoot|nominatim\.openstreetmap|https?:/i);
});
it('a read refused behind an earlier read reports its wait as a bucket, not a number',async()=>{
 stub();await run(resolveRoutePlace('Aville',Date.now()+7000),100);
 const r:any=await run(resolveRoutePlace('Bville',Date.now()+1200),2000);
 expect(r.ok).toBe(false);expect(r.e.code).toBe('GEOCODER_BUSY');
 const j=JSON.parse(refusals().at(-1)!);
 expect(j.provider).toBe('Open-Meteo');expect(j.wait_ms_bucket).toBe('1_2s');expect(j.remaining_ms_bucket).toBe('1_2s');
});
it('no refusal line is logged for a read that is served, nor for one refused because its provider is halted',async()=>{
 stub();await run(resolveRoutePlace('Aville'));
 expect(refusals().length).toBe(0);
 vi.unstubAllGlobals();let om=0;
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='geocoding-api.open-meteo.com'){om++;return new Response('',{status:429});}
  if(url.hostname==='photon.komoot.io')return new Response('',{status:500});
  return new Response('[]');});
 await run(resolveRoutePlace('Bville'));expect(om).toBe(1);
 const before=refusals().length;
 await run(resolveRoutePlace('Cville'));expect(om).toBe(1);
 expect(refusals().length).toBe(before);
});
it('a place name is sent with single spaces, so spacing variants share one read and one cache entry',async()=>{
 stub();
 const a:any=await run(resolveRoutePlace('Space  Needle'),100);
 const b:any=await run(resolveRoutePlace(' Space Needle '),100);
 expect(a.ok).toBe(true);expect(b.ok).toBe(true);
 expect(calls.length).toBe(1);
 expect(calls[0].host).toBe('geocoding-api.open-meteo.com');
 expect(a.v.captures[0].url).toContain('name=Space%20Needle&');
 expect(b.v.captures[0].url).toBe(a.v.captures[0].url);
});
