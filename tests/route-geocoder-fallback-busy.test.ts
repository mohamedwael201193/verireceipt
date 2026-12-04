import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-fb-busy-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {resolveRoutePlace,resetRouteGeocoderForTests} from '../src/handlers/routeGeocoder';
// REAL capture: https://nominatim.openstreetmap.org/search?q=Space%20Needle&format=jsonv2&limit=3, taken 2026-12-04 (2 rows). The handler asks with limit=10; a re-capture with limit=10 the same day returned the same two rows with a different place_id, so place_id is not an identity: the identity is osm_type + osm_id + coordinates.
const real=readFileSync(join(__dirname,'fixtures/route-ranked/nominatim-space-needle.json'),'utf8');
let warn:ReturnType<typeof vi.spyOn>,info:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-04T12:00:00Z');resetRouteGeocoderForTests();warn=vi.spyOn(console,'warn').mockImplementation(()=>{});info=vi.spyOn(console,'info').mockImplementation(()=>{});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();warn.mockRestore();info.mockRestore();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
function stub(photon:'429'|'hang'|'slow500'){const calls:{host:string;t:number}[]=[];const t0=Date.now();
 vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));calls.push({host:url.hostname,t:Date.now()-t0});
  if(url.hostname==='geocoding-api.open-meteo.com')return new Response(JSON.stringify({results:[]}));
  if(url.hostname==='photon.komoot.io'){if(photon==='hang')return new Promise((_,rej)=>{init?.signal?.addEventListener('abort',()=>rej(new Error('aborted')));});if(photon==='slow500'){await new Promise(r=>setTimeout(r,500));return new Response('',{status:500});}return new Response('',{status:429});}
  if(url.hostname==='nominatim.openstreetmap.org')return new Response(real);
  throw new Error('unexpected host');});
 return calls;}
const run=async<T>(p:Promise<T>,ms=8000)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
it('a fallback refused because its own start slot would not fit the budget says the queue is full, not that the geocoder is unreachable',async()=>{
 const calls=stub('slow500');
 const a:any=await run(resolveRoutePlace('Space Needle'),600);
 expect(a.ok).toBe(true);expect(a.v.hit.provider).toBe('Nominatim');
 const b:any=await run(resolveRoutePlace('Pike Place',Date.now()+2000),4000);
 expect(b.ok).toBe(false);expect(b.e.code).toBe('GEOCODER_BUSY');expect(b.e.status).toBeGreaterThanOrEqual(500);
 expect(calls.filter(c=>c.host==='nominatim.openstreetmap.org').length).toBe(1);
 expect(calls.filter(c=>c.host==='geocoding-api.open-meteo.com').length).toBe(2);
});
it('a fallback refused only because the budget is spent (no slot wait) stays the existing 502 GEOCODER_UNREACHABLE',async()=>{
 stub('hang');
 const a:any=await run(resolveRoutePlace('Space Needle',Date.now()+4200));
 expect(a.ok).toBe(false);expect(a.e.status).toBe(502);expect(a.e.code).toBe('GEOCODER_UNREACHABLE');
});
it('the busy fallback is logged as a closed outcome with no query, host or place text',async()=>{
 stub('slow500');await run(resolveRoutePlace('Space Needle'),600);await run(resolveRoutePlace('Pike Place',Date.now()+2000),4000);
 const lines=info.mock.calls.map((c:any[])=>String(c[0])).filter((l:string)=>l.includes('route_geocode_fallback'));
 expect(lines.length).toBe(2);const j=JSON.parse(lines[1]);
 expect(j.event).toBe('route_geocode_fallback');expect(j.provider).toBe('Nominatim');expect(j.nominatim).toBe('busy');expect(j.origin_or_dest).toBe('unknown');
 expect(Object.keys(j).sort()).toEqual(['event','nominatim','origin_or_dest','photon','provider']);
 expect(lines[1]).not.toMatch(/Pike|Space|nominatim\.openstreet|http/i);
});
