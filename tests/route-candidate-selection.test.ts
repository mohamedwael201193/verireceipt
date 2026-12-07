import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-candidate-selection-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleRouteEta,chooseClosestPair,askedPlaceNames,dominantCandidate} from '../src/handlers/routeEta';
import {resetRouteGeocoderForTests,foldPlaceName,type RouteCandidate} from '../src/handlers/routeGeocoder';
// Every geocoder body in this file is a live capture taken on 2026-12-07 from the provider named in the fixture file name
// (tests/fixtures/route-geocode/). The JFK and Empire State Building street bodies are the ones stored in the two live
// receipts already used by tests/route-eta-closest-pair.test.ts. The OSRM body is SYNTHETIC: it echoes the requested
// coordinates as snapped points, so only the choice of endpoints is under test. The centroid read answers an empty array,
// which is a null and not a guess, so each side keeps the point its own geocoder gave it.
const geo=(n:string)=>readFileSync(join(__dirname,'fixtures/route-geocode',n+'.json'),'utf8');
const pairFx=(n:string)=>JSON.parse(readFileSync(join(__dirname,'fixtures/route-eta-pair',n+'.json'),'utf8')) as {geocoders:{url:string;raw_body:string}[]};
const photonFrom=(receipt:string,q:string)=>{const g=pairFx(receipt).geocoders.find(x=>x.url.includes('photon.komoot.io')&&x.url.includes(encodeURIComponent(q)));if(!g)throw new Error('no recorded Photon body for '+q+' in '+receipt);return g.raw_body;};
const OM=new Map<string,string>([
 ['Austin',geo('om-austin')],['Austin, TX',geo('om-austin-tx')],['Dallas',geo('om-dallas')],['Dallas, TX',geo('om-dallas-tx')],
 ['Springfield',geo('om-springfield')],['Chicago',geo('om-chicago')],
 ['Kerman',geo('om-kerman')],['Fresno',geo('om-fresno')],
 ['Kerman, CA',geo('om-kerman-comma-ca')],['Fresno, CA',geo('om-fresno-comma-ca')],
 ['Kerman CA',geo('om-kerman-ca-noComma')],['Fresno CA',geo('om-fresno-ca-noComma')],
 ['Munich',geo('om-munich')],['Berlin',geo('om-berlin')],
 ['Paris',geo('om-paris')],['London',geo('om-london')],['Nashville',geo('om-nashville')],['Lebanon',geo('om-lebanon')],
 ['Washington',geo('om-washington')],['Alexandria',geo('om-alexandria')],
 ['Empire State Building',geo('om-empire-state')],['JFK Airport',geo('om-jfk-airport')],
]);
const PH=new Map<string,string>([
 ['Kerman CA',geo('photon-kerman-ca')],['Fresno CA',geo('photon-fresno-ca')],
 ['Empire State Building',photonFrom('jfk','Empire State Building')],['JFK Airport',photonFrom('jfk','JFK Airport')],
]);
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-07T05:30:00Z');resetRouteGeocoderForTests();});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();vi.useRealTimers();resetRouteGeocoderForTests();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
function stub(){const calls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));
  if(url.hostname==='router.project-osrm.org'){calls.push('OSRM');const mm=/driving\/([^;]+);([^?]+)\?/.exec(url.pathname+'?')!;const [a,b]=[mm[1],mm[2]].map(x=>x.split(',').map(Number));
   return new Response(JSON.stringify({code:'Ok',routes:[{duration:900,distance:7000}],waypoints:[{location:a,distance:1},{location:b,distance:1}]}));}
  if(url.hostname==='nominatim.openstreetmap.org'){calls.push('NOM');return new Response('[]');}
  if(url.hostname==='photon.komoot.io'){const q=url.searchParams.get('q')!;calls.push('PH:'+q);const b=PH.get(q);if(b===undefined)throw new Error('no recorded Photon body for '+q);return new Response(b);}
  const n=url.searchParams.get('name')!;calls.push('OM:'+n);const b=OM.get(n);if(b===undefined)throw new Error('no recorded Open-Meteo body for '+n);return new Response(b);});
 return calls;}
const run=async(q:Record<string,string>)=>{const p=handleRouteEta(q).then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(20000);return p;};
const km=(a:number[],b:number[])=>{const r=Math.PI/180,x=Math.sin((b[0]-a[0])*r/2)**2+Math.cos(a[0]*r)*Math.cos(b[0]*r)*Math.sin((b[1]-a[1])*r/2)**2;return 6371*2*Math.atan2(Math.sqrt(x),Math.sqrt(x<1?1-x:0));};
const coords=(v:any)=>[v.origin,v.destination].map((s:string)=>s.split(',').map(Number));
const cand=(lat:number,lon:number,label:string,rank:number,provider:string,population?:number):RouteCandidate=>({latitude:lat,longitude:lon,label,rank,provider,...(population?{population}:{})});
const side=(candidates:RouteCandidate[],head:string,lat=0,lon=0)=>({lat,lon,label:'L',selection:'S',geocoders:[],candidates,count:candidates.length,provider:'Open-Meteo',head});

// --- the name a person reads out of a location string, and the one row the provider's own population prefers ---
it('reads the asked place name the way a person does: the whole string, the part before a comma, and the name left after a trailing region or country token',()=>{
 const cands=[{label:'Fresno, California, United States'}];
 for(const q of ['Fresno','Fresno CA','Fresno, CA','Fresno, California, United States'])expect(askedPlaceNames(q,cands).map(foldPlaceName)).toContain('fresno');
 expect(askedPlaceNames('Austin TX',[{label:'Austin, Texas, United States'}]).map(foldPlaceName)).toContain('austin');
 expect(askedPlaceNames('Austin, PA',[{label:'Austin, Pennsylvania, United States'}]).map(foldPlaceName)).toContain('austin');
 expect(askedPlaceNames('',cands)).toEqual([]);
});
it('reads "Austin, PA" as Austin: a trailing comma is punctuation, not part of the name',()=>{
 const names=askedPlaceNames('Austin, PA',[{label:'Austin, Pennsylvania, United States'}]);
 expect(names).not.toContain('Austin,');
 expect(names.map(n=>n.toLowerCase())).toContain('austin');
 // the same reader on the forms the intent actually receives
 expect(askedPlaceNames('Kerman, CA',[{label:'Kerman, California, United States'}]).map(n=>n.toLowerCase())).toContain('kerman');
});
it('prefers the row the provider makes unambiguously the largest, and prefers nothing when there is no such row',()=>{
 const tx=cand(30.26715,-97.74306,'Austin, Texas, United States',1,'Open-Meteo',974447),pa=cand(41.4,-79.9,'Austin, Pennsylvania, United States',5,'Open-Meteo',550);
 expect(dominantCandidate([pa,tx])?.label).toContain('Texas');
 expect(dominantCandidate([cand(0,0,'A',1,'Open-Meteo',500),cand(1,1,'B',2,'Open-Meteo',500)])).toBeUndefined(); // a tie is not dominance
 expect(dominantCandidate([cand(0,0,'A',1,'Open-Meteo',170188),cand(1,1,'B',2,'Open-Meteo',154341)])).toBeUndefined(); // 1.1x is not dominance
 expect(dominantCandidate([cand(0,0,'A',1,'Photon'),cand(1,1,'B',2,'Photon')])).toBeUndefined(); // no population published, nothing to prefer
});
it('same name in two regions with nothing to prefer: distance decides, and the answer says the name decided the field',()=>{
 const o=side([cand(42.10148,-72.58981,'Springfield, Massachusetts, United States',1,'Open-Meteo'),cand(39.80172,-89.64371,'Springfield, Illinois, United States',2,'Open-Meteo')],'Springfield');
 const d=side([cand(41.87811,-87.6298,'Chicago, Illinois, United States',1,'Open-Meteo')],'Chicago',41.87811,-87.6298);
 const r=chooseClosestPair(o,d);
 expect(r.o.label).toContain('Springfield, Illinois');
 expect(r.o.selection).toContain('2 origin candidates carry a name read from "Springfield"');
});

// --- end to end on the recorded bodies ---
it('AFTER: "Austin" resolves to Austin, Texas, not the town of 550 in Pennsylvania',async()=>{
 stub();const r:any=await run({origin:'Austin',destination:'Dallas'});expect(r.ok).toBe(true);
 expect(r.v.origin).toBe('30.26715,-97.74306');expect(r.v.destination).toBe('32.78306,-96.80667');
 const a=String(r.v.answer_detail);expect(a).toContain('Austin, Texas');expect(a).not.toContain('Pennsylvania');
 expect(a).toContain('the origin is the one candidate the provider\'s own population makes unambiguously the largest (974447)');
 expect(km(coords(r.v)[0],coords(r.v)[1])).toBeLessThan(320);
});
it('AFTER: the state-qualified form "Austin, TX" lands on the same point, so qualifying the state cannot change the answer',async()=>{
 stub();const r:any=await run({origin:'Austin, TX',destination:'Dallas, TX'});expect(r.ok).toBe(true);
 expect(r.v.origin).toBe('30.26715,-97.74306');expect(r.v.destination).toBe('32.78306,-96.80667');
 expect(String(r.v.answer_detail)).toContain('Austin, Texas');
});
it('AFTER: "Springfield" is decided by distance among the five rows that carry the name, and says so',async()=>{
 stub();const r:any=await run({origin:'Springfield',destination:'Chicago'});expect(r.ok).toBe(true);
 const [o,d]=coords(r.v);expect(km(o,d)).toBeLessThan(400);expect(km(o,d)).toBeGreaterThan(200);
 const a=String(r.v.answer_detail);
 expect(a).toContain('Springfield, Illinois');expect(a).not.toContain('Springfield, Missouri');expect(a).not.toContain('Springfield, Massachusetts');
 expect(a).toContain('5 origin candidates carry a name read from "Springfield", so distance decided among them');
 expect(a).toContain('chose the closest pair among 5 x 1 candidates');
});
it('AFTER: "Kerman, CA" resolves to the town, not the management area 30 km away',async()=>{
 stub();const r:any=await run({origin:'Kerman, CA',destination:'Fresno, CA'});expect(r.ok).toBe(true);
 const [o,d]=coords(r.v);expect(km(o,d)).toBeLessThan(40);
 const a=String(r.v.answer_detail);
 expect(a).toContain('Kerman, California');expect(a).not.toContain('Kerman Management Area');expect(a).not.toContain('Tranquillity');
 expect(a).toContain('unambiguously the largest (14475)');
});
it('AFTER: "Munich, Germany" resolves to Munich in Bavaria, not to the village of Münichham',async()=>{
 stub();const r:any=await run({origin:'Munich, Germany',destination:'Berlin, Germany'});expect(r.ok).toBe(true);
 const [o,d]=coords(r.v);expect(km(o,d)).toBeGreaterThan(480);expect(km(o,d)).toBeLessThan(530);
 const a=String(r.v.answer_detail);expect(a).toContain('Munich, Bavaria');expect(a).not.toContain('Münichham');
});
// This case already resolved correctly before the selection fix: it pins the path a state token without a comma takes (the
// city index answers nothing for it and the street geocoder answers), so a later change cannot silently move that path.
it('the path "Kerman CA" takes without a comma: the city index answers nothing, the street geocoder answers, and both towns still resolve',async()=>{
 const calls=stub();const r:any=await run({origin:'Kerman CA',destination:'Fresno CA'});expect(r.ok).toBe(true);
 expect(calls).toContain('OM:Kerman CA');expect(calls).toContain('PH:Kerman CA');expect(calls).toContain('PH:Fresno CA');
 const [o,d]=coords(r.v);expect(km(o,d)).toBeLessThan(40);
 const a=String(r.v.answer_detail);
 expect(a).toContain('Kerman');expect(a).toContain('Photon');expect(a).not.toContain('Tranquillity');expect(a).not.toContain('Management Area');
});
it('NEGATIVE: when no candidate carries the asked name, the answer still gives the distance disclosure and both coordinate sets',async()=>{
 stub();const r:any=await run({origin:'Empire State Building',destination:'JFK Airport'});expect(r.ok).toBe(true);
 const [o,d]=coords(r.v);expect(km(o,d)).toBeLessThan(25);
 const a=String(r.v.answer_detail);
 expect(a).toContain('no destination candidate carries a name read from "JFK Airport" and none is unambiguously the largest by the provider\'s own population, so distance decided among 5');
 expect(a).toContain('great-circle');expect(a).toContain('not confirmed unique');
 const [olat,olon]=String(r.v.origin).split(','),[dlat,dlon]=String(r.v.destination).split(',');
 expect(a).toContain('('+olat+', '+olon+')');expect(a).toContain('('+dlat+', '+dlon+')');
});

// The three live regressions the reviewer found, from the live geocoder bodies captured 2026-12-07. Each one asserted the
// wrong place under the first candidate-selection patch: a country row winning a city's question, and dominance running
// before the name check. Real timers here: the stubbed reads resolve immediately and there is nothing to advance.
const runLive=async(q:Record<string,string>)=>{vi.useRealTimers();try{return await handleRouteEta(q) as any;}finally{vi.useFakeTimers();}};
it('REGRESSION Paris to London: a legitimate border crossing is not turned into two Texas towns',async()=>{
 const v=await runLive({origin:'Paris',destination:'London'});
 expect(v.reason_code).toBeUndefined();
 expect(String(v.answer)).toContain('Paris, Île-de-France Region, France');
 expect(String(v.answer)).toContain('London, England, United Kingdom'); // not London, Ontario or a Texas town
});
it('REGRESSION Nashville to Lebanon: the country row never competes, so the destination is Lebanon, Tennessee',async()=>{
 const v=await runLive({origin:'Nashville',destination:'Lebanon'});
 expect(v.reason_code).toBeUndefined();
 expect(String(v.answer)).toContain('Lebanon, Tennessee'); // 48 km from Nashville, not the country and not Pennsylvania
});
it('REGRESSION Washington to Alexandria: the preference keeps Egypt out, so the destination is Alexandria, Virginia',async()=>{
 const v=await runLive({origin:'Washington',destination:'Alexandria'});
 expect(v.reason_code).toBeUndefined();
 expect(String(v.answer)).toContain('Alexandria, Virginia'); // not Alexandria, Egypt
});
