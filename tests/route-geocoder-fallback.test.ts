import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-fb-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {resolveRoutePlace,resetRouteGeocoderForTests,parseNominatim,nominatimCandidates,PROVIDER_HALT_MS,ROUTE_GEOCODER_ATTRIBUTION} from '../src/handlers/routeGeocoder';
// REAL capture: https://nominatim.openstreetmap.org/search?q=Space%20Needle&format=jsonv2&limit=3, taken 2026-12-04 (2 rows). The handler asks with limit=10; a re-capture with limit=10 the same day returned the same two rows with a different place_id, so place_id is not an identity: the identity is osm_type + osm_id + coordinates.
const real=readFileSync(join(__dirname,'fixtures/route-ranked/nominatim-space-needle.json'),'utf8');
const photonOk=readFileSync(join(__dirname,'fixtures/route-ranked/photon-lincoln-memorial.json'),'utf8');
let warn:ReturnType<typeof vi.spyOn>,info:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-04T12:00:00Z');resetRouteGeocoderForTests();warn=vi.spyOn(console,'warn').mockImplementation(()=>{});info=vi.spyOn(console,'info').mockImplementation(()=>{});});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();warn.mockRestore();info.mockRestore();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
type PM='fail'|'hang'|'500'|'429'|'ok'|'empty';type NM='ok'|'empty'|'500'|'429'|'hang'|'bad';
function stub(photon:PM,nom:NM,nomBody:string=real){const calls:{host:string;t:number}[]=[];const t0=Date.now();
 vi.stubGlobal('fetch',async(u:unknown,init?:any)=>{const url=new URL(String(u));calls.push({host:url.hostname,t:Date.now()-t0});
  const hang=()=>new Promise((_,rej)=>{init?.signal?.addEventListener('abort',()=>rej(new Error('aborted')));});
  if(url.hostname==='geocoding-api.open-meteo.com')return new Response(JSON.stringify({results:[]}));
  if(url.hostname==='photon.komoot.io'){if(photon==='fail')throw Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNRESET'}});if(photon==='hang')return hang();if(photon==='500'||photon==='429')return new Response('',{status:Number(photon)});return new Response(photon==='empty'?JSON.stringify({features:[]}):photonOk);}
  if(url.hostname==='nominatim.openstreetmap.org'){if(nom==='hang')return hang();if(nom==='500'||nom==='429')return new Response('',{status:Number(nom)});return new Response(nom==='empty'?'[]':nom==='bad'?JSON.stringify([{lat:'x',lon:'y',display_name:'Nowhere'}]):nomBody);}
  throw new Error('unexpected host');});
 return calls;}
const run=async<T>(p:Promise<T>,ms=8000)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
it('real Nominatim capture parses: first row is the Space Needle with real coordinates, candidates keep provider order',()=>{
 const h=parseNominatim(real)!;expect(h.provider).toBe('Nominatim');expect(h.latitude).toBeCloseTo(47.6205131,6);expect(h.longitude).toBeCloseTo(-122.3493036,6);expect(h.label).toContain('Space Needle');expect(h.count).toBe(2);
 const c=nominatimCandidates(real);expect(c.map(x=>x.rank)).toEqual([1,2]);expect(c.every(x=>x.provider==='Nominatim')).toBe(true);
});
it.each([['fail'],['500'],['429']] as const)('Photon %s after Open-Meteo no_result: the second street geocoder answers with the real place',async mode=>{
 const calls=stub(mode,'ok');const r:any=await run(resolveRoutePlace('Space Needle'));
 expect(r.ok).toBe(true);expect(r.v.hit.provider).toBe('Nominatim');expect(r.v.hit.latitude).toBeCloseTo(47.6205131,6);expect(calls.filter(c=>c.host==='nominatim.openstreetmap.org').length).toBe(1);
 expect(r.v.captures.at(-1).url).toContain('nominatim.openstreetmap.org/search');
});
it('a hung Photon still leaves the fallback room now that hosts are paced apart: Nominatim answers inside the default budget, and a fallback with no answer stays 502',async()=>{
 stub('hang','ok');const a:any=await run(resolveRoutePlace('Space Needle'));expect(a.ok).toBe(true);expect(a.v.hit.provider).toBe('Nominatim');
 resetRouteGeocoderForTests();stub('hang','empty');const b:any=await run(resolveRoutePlace('Space Needle'));expect(b.ok).toBe(false);expect(b.e.status).toBe(502);expect(b.e.code).toBe('GEOCODER_UNREACHABLE');
});
it('Photon answered (hit): Nominatim is never asked',async()=>{const calls=stub('ok','ok');const r:any=await run(resolveRoutePlace('Space Needle'));expect(r.ok).toBe(true);expect(r.v.hit.provider).toBe('Photon');expect(calls.some(c=>c.host==='nominatim.openstreetmap.org')).toBe(false);});
it('Photon answered with no result: still PLACE_NOT_FOUND 422 and Nominatim is never asked (it is for failures only)',async()=>{
 const calls=stub('empty','ok');const r:any=await run(resolveRoutePlace('Space Needle'));expect(r.ok).toBe(false);expect(r.e.status).toBe(422);expect(r.e.code).toBe('PLACE_NOT_FOUND');expect(calls.some(c=>c.host==='nominatim.openstreetmap.org')).toBe(false);
});
it.each([['empty'],['500'],['hang'],['bad']] as const)('Photon fails and Nominatim gives %s: the existing 502, no guessed location',async nm=>{
 stub('fail',nm);const r:any=await run(resolveRoutePlace('Space Needle'));expect(r.ok).toBe(false);expect(r.e.status).toBe(502);expect(r.e.code).toBe('GEOCODER_UNREACHABLE');
});
it('each host is paced on its own slot: Open-Meteo and Photon both start at once, and the fallback never waits behind either',async()=>{
 const calls=stub('fail','ok');await run(resolveRoutePlace('Space Needle'));
 const t=calls.map(c=>c.t);expect(t.length).toBe(3);expect(t[0]).toBe(0);expect(t[1]).toBe(0);expect(t[2]).toBe(0);
});
it('Nominatim reads are kept 1.1 s apart from each other, its own pacing',async()=>{
 const calls=stub('fail','ok');
 await run(resolveRoutePlace('Space Needle'));await run(resolveRoutePlace('Pike Place'),2000);
 const n=calls.filter(c=>c.host==='nominatim.openstreetmap.org').map(c=>c.t);
 expect(n.length).toBe(2);expect(n[1]-n[0]).toBeGreaterThanOrEqual(1100);
});
it('a Nominatim 429 halts Nominatim for 5 minutes only; Photon and Open-Meteo are unaffected, then it reads again',async()=>{
 const calls=stub('fail','429');await run(resolveRoutePlace('Space Needle'));const n=()=>calls.filter(c=>c.host==='nominatim.openstreetmap.org').length;expect(n()).toBe(1);
 await run(resolveRoutePlace('Pike Place'));expect(n()).toBe(1);
 await vi.advanceTimersByTimeAsync(PROVIDER_HALT_MS+1000);stub('fail','ok');const r:any=await run(resolveRoutePlace('Ferry Building'));expect(r.ok).toBe(true);expect(r.v.hit.provider).toBe('Nominatim');
});
it.each(['500','fail'] as const)('an Open-Meteo %s failure is the existing 502 and never asks the fallback',async mode=>{
 const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));calls.push(url.hostname);
  if(url.hostname==='geocoding-api.open-meteo.com'){if(mode==='fail')throw Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNRESET'}});return new Response('',{status:500});}
  throw new Error('unexpected host');});
 const r:any=await run(resolveRoutePlace('Space Needle'));
 expect(r.ok).toBe(false);expect(r.e.status).toBe(502);expect(r.e.code).toBe('GEOCODER_UNREACHABLE');
 expect(calls).toContain('geocoding-api.open-meteo.com');expect(calls).not.toContain('nominatim.openstreetmap.org');
});
it('after a fallback answer the next request is paced by its own host, never by the fallback read',async()=>{
 const calls:{host:string;t:number}[]=[];const t0=Date.now();
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));calls.push({host:url.hostname,t:Date.now()-t0});
  if(url.hostname==='geocoding-api.open-meteo.com')return new Response(JSON.stringify({results:[]}));
  if(url.hostname==='photon.komoot.io'){await new Promise(r=>setTimeout(r,500));return new Response('',{status:500});}
  if(url.hostname==='nominatim.openstreetmap.org')return new Response(real);
  throw new Error('unexpected host');});
 await run(resolveRoutePlace('Space Needle'),1000);
 const nm1=calls.find(c=>c.host==='nominatim.openstreetmap.org')!.t;expect(nm1).toBe(500);
 const before=calls.length;await run(resolveRoutePlace('Pike Place'),2000);
 const om2=calls.slice(before).find(c=>c.host==='geocoding-api.open-meteo.com')!.t;
 expect(om2).toBe(1100);
});
it('two fallback reads issued together are kept 1.1 s apart',async()=>{
 const nm:number[]=[];const zero=Date.now();let nmMode:'500'|'ok'='500';
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='geocoding-api.open-meteo.com')return new Response(JSON.stringify({results:[]}));
  if(url.hostname==='photon.komoot.io')return new Response('',{status:429});
  if(url.hostname==='nominatim.openstreetmap.org'){nm.push(Date.now()-zero);return nmMode==='500'?new Response('',{status:500}):new Response(real);}
  throw new Error('unexpected host');});
 await run(resolveRoutePlace('Space Needle'),1500);await run(resolveRoutePlace('Pike Place'),1500);
 nmMode='ok';
 const both=Promise.all([run(resolveRoutePlace('Space Needle'),3000),run(resolveRoutePlace('Pike Place'),3000)]);
 const rs:any[]=await both;
 expect(rs.every(r=>r.ok)).toBe(true);
 expect(nm.length).toBe(4);expect(Math.abs(nm[3]-nm[2])).toBeGreaterThanOrEqual(1100);
});
it('the fallback log line is a closed event with outcomes only, never the query, host or place text',async()=>{
 stub('fail','ok');await run(resolveRoutePlace('Space Needle'));
 const lines=info.mock.calls.map((c:any[])=>String(c[0])).filter((l:string)=>l.includes('route_geocode_fallback'));expect(lines.length).toBe(1);
 const j=JSON.parse(lines[0]);expect(j).toEqual({event:'route_geocode_fallback',provider:'Nominatim',photon:'other',nominatim:'hit',origin_or_dest:'unknown'});expect(lines[0]).not.toMatch(/Space|Needle|nominatim\.openstreet|http/i);
});

it('the disclosed attribution names the fallback source and its licence, and the answer keeps the raw Nominatim body',async()=>{
 expect(ROUTE_GEOCODER_ATTRIBUTION).toContain('Nominatim');expect(ROUTE_GEOCODER_ATTRIBUTION).toContain('OpenStreetMap contributors');expect(ROUTE_GEOCODER_ATTRIBUTION).toContain('ODbL 1.0');
 stub('fail','ok');const r:any=await run(resolveRoutePlace('Space Needle'));expect(r.ok).toBe(true);const cap=r.v.captures.at(-1);expect(cap.url).toContain('nominatim.openstreetmap.org');expect(cap.body).toBe(real);
});
