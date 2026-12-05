import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-ambiguous-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleRouteEta} from '../src/handlers/routeEta';
import {getReceiptEvidence} from '../src/core/storage';
import {cityRowsAreSmallPlaces,resetRouteGeocoderForTests,resolveRoutePlace} from '../src/handlers/routeGeocoder';
// Real captures: the two city-geocoder bodies from the live 2026-12-05 02:31 EET Times Square to Central Park
// receipt (the answer that sent the destination to Central Park, New Jersey, 178.1 km away), and the street
// geocoder's own captures for the same two names. See tests/fixtures/route-ambiguous/NOTE.md.
const fx=(n:string)=>readFileSync(join(__dirname,'fixtures/route-ambiguous',n+'.json'),'utf8');
const OM_TIMES=fx('open-meteo-times-square'),OM_CENTRAL=fx('open-meteo-central-park');
const PH_TIMES=fx('photon-times-square'),PH_CENTRAL=fx('photon-central-park');
const OM_HIGHLAND=fx('open-meteo-highland-park'),PH_HIGHLAND=fx('photon-highland-park');
// SYNTHETIC, labelled: a city index body whose rows are large cities, to show the prominence rule does not fire.
const OM_BIG_CITIES=JSON.stringify({results:[
 {name:'Springfield',latitude:42.1015,longitude:-72.5898,country:'United States',admin1:'Massachusetts',country_code:'US',feature_code:'PPL',population:155929},
 {name:'Springfield',latitude:39.8017,longitude:-89.6437,country:'United States',admin1:'Illinois',country_code:'US',feature_code:'PPL',population:114394}]});
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-05T00:31:00Z');resetRouteGeocoderForTests();});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();resetRouteGeocoderForTests();});
afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
function stub(over:Record<string,string>={}){
 const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='router.project-osrm.org'){calls.push('OSRM');const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
   return new Response(JSON.stringify({code:'Ok',routes:[{duration:900,distance:7000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));}
  const key=url.hostname.startsWith('photon')?'PH:'+url.searchParams.get('q'):'OM:'+url.searchParams.get('name');
  calls.push(key);
  const body=over[key]??({'PH:Central Park':PH_CENTRAL,'PH:Times Square':PH_TIMES,'OM:Central Park':OM_CENTRAL,'OM:Times Square':OM_TIMES} as Record<string,string>)[key];
  if(body===undefined)throw new Error('no recorded body for '+key);
  return new Response(body);});
 return calls;
}
const run=async(q:Record<string,string>)=>{const p=handleRouteEta(q).then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(20000);return p;};

it('a landmark name the city index only knows as small places resolves to the street geocoder rank-1 feature',async()=>{
 const calls=stub();
 const r=await run({origin:'Times Square',destination:'Central Park'});
 expect(r.ok).toBe(true);
 const out=(r as any).v;
 const [lat,lon]=String(out.destination).split(',').map(Number);
 // The real Central Park, New York: 40.78, -73.96, about 5 km from Times Square. Not New Jersey at 178 km.
 expect(lat).toBeGreaterThan(40.7);expect(lat).toBeLessThan(40.85);
 expect(lon).toBeGreaterThan(-74.0);expect(lon).toBeLessThan(-73.9);
 expect(String(out.answer_detail)).toContain('Central Park');
 expect(String(out.answer_detail)).not.toContain('New Jersey');
 // The street geocoder was asked for the ambiguous name, and the disclosure says why the rank-1 row won.
 expect(calls).toContain('PH:Central Park');
 expect(String(out.answer_detail)).toContain("the street geocoder's own rank-1 row was preferred because the city index held only small places for that name");
 expect(String(out.answer_detail)).toContain('not confirmed unique');
});

it('every alternative the geocoders returned is still in the receipt',async()=>{
 stub();
 const r=await run({origin:'Times Square',destination:'Central Park'});
 const out=(r as any).v;
 const ev=JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
 const bodies=ev.geocoders.map((g:any)=>g.raw_body).join('\n');
 // The rows that lost are still there: the small New Jersey place and the New York park.
 expect(bodies).toContain('New Jersey');
 expect(bodies).toContain('"name":"Central Park"');
 expect(ev.geocoders).toHaveLength(3);
 expect(String(ev.destination_selection)).toContain("street geocoder's own rank-1 row was preferred");
});

it('a name whose city rows are real cities keeps the closest-pair rule and never asks the street geocoder',async()=>{
 const calls=stub({'OM:Springfield':OM_BIG_CITIES});
 const r=await run({origin:'Springfield',destination:'39.8017,-89.6437'});
 expect(r.ok).toBe(true);
 expect(calls.some((c)=>c.startsWith('PH:'))).toBe(false);
 const out=(r as any).v;
 expect(String(out.answer_detail)).toContain('closest pair');
 expect(String(out.answer_detail)).not.toContain('street geocoder');
});

it('cityRowsAreSmallPlaces reads the provider population and feature codes, not the name',()=>{
 expect(cityRowsAreSmallPlaces(OM_CENTRAL)).toBe(true);
 // Times Square's second row is a mountain, not a populated place, so the rule does not fire for that name.
 expect(cityRowsAreSmallPlaces(OM_TIMES)).toBe(false);
 expect(cityRowsAreSmallPlaces(OM_BIG_CITIES)).toBe(false);
 expect(cityRowsAreSmallPlaces(JSON.stringify({results:[]}))).toBe(false);
 expect(cityRowsAreSmallPlaces(JSON.stringify({results:[{name:'X',latitude:1,longitude:1,feature_code:'ADM1',population:9000000}]}))).toBe(false);
});

it('the street geocoder rank-1 row is marked prominent only for the ambiguous small-place case',async()=>{
 stub();
 const resolved=await resolveRoutePlace('Central Park');
 const marked=resolved.candidates.filter((c)=>c.prominent);
 expect(marked).toHaveLength(1);
 expect(marked[0].provider).toBe('Photon');
 expect(marked[0].rank).toBe(1);
 expect(marked[0].label).toContain('Central Park');
 expect(resolved.captures).toHaveLength(2);
});

it('a refused street read leaves the city rows standing and says nothing about prominence',async()=>{
 const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='router.project-osrm.org'){calls.push('OSRM');const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
   return new Response(JSON.stringify({code:'Ok',routes:[{duration:900,distance:7000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));}
  if(url.hostname.startsWith('photon')){calls.push('PH');return new Response('',{status:429});}
  calls.push('OM');return new Response(url.searchParams.get('name')==='Central Park'?OM_CENTRAL:OM_TIMES);});
 const p=handleRouteEta({origin:'Times Square',destination:'Central Park'}).then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));
 await vi.advanceTimersByTimeAsync(20000);
 const r=await p;
 expect(r.ok).toBe(true);
 const out=(r as any).v;
 expect(calls).toContain('PH');
 expect(String(out.answer_detail)).not.toContain("street geocoder's own rank-1 row was preferred");
 expect(String(out.answer_detail)).toContain('closest pair');
});

it('a name that is also a real town keeps proximity: Highland Park in Illinois does not win over one in New Jersey',async()=>{
 const calls=stub({'OM:Highland Park':OM_HIGHLAND,'PH:Highland Park':PH_HIGHLAND});
 const r=await run({origin:'Highland Park',destination:'40.2171,-74.7429'});
 expect(r.ok).toBe(true);
 const out=(r as any).v;
 const [lat,lon]=String(out.origin).split(',').map(Number);
 // The New Jersey Highland Park, about 3 km from Trenton. Not Illinois, 1,129 km away.
 expect(lat).toBeGreaterThan(40.4);expect(lat).toBeLessThan(40.55);
 expect(lon).toBeGreaterThan(-74.5);expect(lon).toBeLessThan(-74.35);
 expect(String(out.answer_detail)).not.toContain("street geocoder's own rank-1 row was preferred");
 expect(calls).toContain('PH:Highland Park');
});

it('the extra street read is bounded by the request deadline, not by a fresh one',async()=>{
 const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='router.project-osrm.org'){const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
   return new Response(JSON.stringify({code:'Ok',routes:[{duration:900,distance:7000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));}
  if(url.hostname.startsWith('photon')){calls.push('PH');
   return new Promise<Response>((resolve)=>setTimeout(()=>resolve(new Response(PH_CENTRAL)),3000));}
  calls.push('OM');return new Response(url.searchParams.get('name')==='Central Park'?OM_CENTRAL:OM_TIMES);});
 const p=resolveRoutePlace('Central Park',Date.now()+2000).then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));
 await vi.advanceTimersByTimeAsync(20000);
 const r=await p;
 expect(r.ok).toBe(true);
 const v=(r as any).v;
 // Two seconds of request budget cannot hold the street read, so it is refused and nothing is marked. A fresh
 // 60 s allowance would have waited the three seconds and marked the park, which is the mutant this pins.
 expect(v.candidates.some((c:any)=>c.prominent)).toBe(false);
 void calls;
});

it('a street body with no usable row is logged as no result, never as a hit',async()=>{
 const info=vi.spyOn(console,'info').mockImplementation(()=>{});
 stub({'PH:Central Park':'{"features":[]}'});
 const resolved=await resolveRoutePlace('Central Park');
 expect(resolved.candidates.some((c)=>c.prominent)).toBe(false);
 const line=info.mock.calls.map((c)=>String(c[0])).find((t)=>t.includes('route_geocode_outcome')&&t.includes('no_result'));
 expect(line).toBeTruthy();
 expect(line).toContain('"photon":"no_result"');
 expect(line).not.toContain('"photon":"hit"');
 info.mockRestore();
});
