import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/route-geocoder-qualifier-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleRouteEta,chooseClosestPair} from '../src/handlers/routeEta';
import {getReceiptEvidence} from '../src/core/storage';
import {resolveRoutePlace,resetRouteGeocoderForTests} from '../src/handlers/routeGeocoder';
const raw=(n:string)=>readFileSync(join(__dirname,'fixtures/route-ranked',n+'.json'),'utf8');
// Real Open-Meteo captures (see om-comma-captured-at.txt): the bare names London and Cairo, the whole string "London, UK" (no results),
// a park as rank 1 (Lincoln Memorial) and an empty Photon collection.
let info:string[],calls:string[];
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime('2026-12-01T16:20:00Z');resetRouteGeocoderForTests();info=[];calls=[];vi.spyOn(console,'warn').mockImplementation(()=>{});vi.spyOn(console,'info').mockImplementation((m:unknown)=>{info.push(String(m));});});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();vi.useRealTimers();resetRouteGeocoderForTests();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const lines=()=>info.map(l=>JSON.parse(l)).filter(o=>o.event==='route_geocode_outcome');
const run=async<T>(p:Promise<T>,ms=6000)=>{const s=p.then(v=>({ok:true as const,v}),e=>({ok:false as const,e}));await vi.advanceTimersByTimeAsync(ms);return s;};
function net(om:Record<string,string>,whole:string=raw('om-london-uk-whole')){vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));if(url.hostname==='photon.komoot.io'){calls.push('photon');return new Response(raw('negative'));}const name=url.searchParams.get('name')!;calls.push('om:'+name);return new Response(om[name]??whole);});}
it('"London, UK" (whole string has no result in the real capture) resolves from the bare name with the UK qualifier, one Open-Meteo read, no Photon',async()=>{
 net({London:raw('om-london-head')});
 const r:any=await run(resolveRoutePlace('London, UK',undefined,'origin'));
 expect(r.ok).toBe(true);expect(r.v.hit.provider).toBe('Open-Meteo');expect(r.v.hit.label).toContain('England');expect(r.v.hit.latitude).toBeCloseTo(51.5,0);expect(r.v.hit.count).toBe(JSON.parse(raw('om-london-head')).results.length);expect(r.v.hit.qualified).toEqual({providerRank:1,qualifier:'UK',head:'London'});
 expect(calls).toEqual(['om:London']);
 expect(lines()).toEqual([{event:'route_geocode_outcome',open_meteo:'hit',photon:'not_asked',origin_or_dest:'origin',qualifier_matched:true}]);
 expect(r.v.captures.map((c:any)=>new URL(c.url).searchParams.get('name'))).toEqual(['London']);
 expect(r.v.candidates.length).toBeGreaterThan(0);expect(r.v.candidates.every((c:any)=>c.label.endsWith('United Kingdom'))).toBe(true);
});
it('the qualifier picks the matching country, not the first row: Cairo, Egypt vs Cairo, Illinois, case-insensitive',async()=>{
 net({Cairo:raw('om-cairo-head')});
 const eg:any=await run(resolveRoutePlace('Cairo, egypt'));expect(eg.ok).toBe(true);expect(eg.v.hit.label).toContain('Egypt');expect(eg.v.hit.longitude).toBeCloseTo(31.2,0);
 resetRouteGeocoderForTests();calls.length=0;
 const il:any=await run(resolveRoutePlace('Cairo, ILLINOIS'));expect(il.ok).toBe(true);expect(il.v.hit.label).toContain('Illinois');expect(il.v.hit.longitude).toBeLessThan(-80);
 expect(il.v.candidates.every((c:any)=>c.label.includes('Illinois'))).toBe(true);
 expect(il.v.hit.count).toBe(JSON.parse(raw('om-cairo-head')).results.length);expect(il.v.hit.qualified).toEqual({providerRank:2,qualifier:'ILLINOIS',head:'Cairo'});expect(il.v.candidates[0].rank).toBe(2);
});
it('no qualifier match keeps today\'s flow: whole-string read, then Photon, PLACE_NOT_FOUND, qualifier_matched false',async()=>{
 net({Cairo:raw('om-cairo-head')});
 const r:any=await run(resolveRoutePlace('Cairo, Narnia',undefined,'destination'),9000);
 expect(r.ok).toBe(false);expect(r.e).toMatchObject({status:422,code:'PLACE_NOT_FOUND'});
 expect(calls).toEqual(['om:Cairo','om:Cairo, Narnia','photon']);
 expect(lines()).toEqual([{event:'route_geocode_outcome',open_meteo:'no_result',photon:'no_result',origin_or_dest:'destination',qualifier_matched:false}]);
 expect(JSON.stringify(info)).not.toContain('Narnia');
});
it('a qualifier-matching row that is not a populated place (real park capture) is not accepted',async()=>{
 net({'Lincoln Memorial':raw('om-lincoln-memorial')});
 const r:any=await run(resolveRoutePlace('Lincoln Memorial, United States'),9000);
 expect(r.ok).toBe(false);expect(r.e.code).toBe('PLACE_NOT_FOUND');expect(lines()[0].qualifier_matched).toBe(false);
});
it('a query without a comma is unchanged: one Open-Meteo read of the whole string and no qualifier_matched field',async()=>{
 net({Paris:raw('om-paris')});
 const r:any=await run(resolveRoutePlace('Paris',undefined,'origin'));expect(r.ok).toBe(true);expect(calls).toEqual(['om:Paris']);expect(lines()).toEqual([]);
 resetRouteGeocoderForTests();calls.length=0;net({});const z:any=await run(resolveRoutePlace('Zzzz',undefined,'origin'));expect(z.ok).toBe(false);expect(Object.keys(lines()[0])).not.toContain('qualifier_matched');
});
it('an empty head or qualifier ("Paris,", ",France") is not a qualified search',async()=>{
 net({});await run(resolveRoutePlace('Paris,'),9000);await run(resolveRoutePlace(',France'),9000);
 expect(calls.filter(c=>c.startsWith('om:')).map(c=>c)).toEqual(['om:Paris,','om:,France']);
});
it('the answer and receipt state the real row count, the real row position and the qualifier (Cairo, Illinois)',async()=>{
 const route=readFileSync(join(__dirname,'fixtures/route-ranked/osrm-cairo-il-calallen.json'),'utf8');
 vi.stubGlobal('fetch',async(u:unknown)=>{const url=new URL(String(u));if(url.hostname==='geocoding-api.open-meteo.com')return new Response(raw('om-cairo-head'));return new Response(route);});
 const p=handleRouteEta({origin:'Cairo, Illinois',destination:'27.8006,-97.3961'}).then(v=>v,e=>e);await vi.advanceTimersByTimeAsync(6000);const out:any=await p;
 const rows=JSON.parse(raw('om-cairo-head')).results.length;
 expect(out.status??200).toBeLessThan(400);
 const ev=JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
 for(const text of [String(out.answer_detail),ev.origin_selection]){expect(text).toContain('row 2 of '+rows);expect(text).toContain('"Illinois"');expect(text).toContain('"Cairo"');expect(text).not.toContain('of 1 matches');expect(text).not.toContain('rank 1, provider order');}
});
it('several qualifier matches: the closest-pair selection still names the qualifier and the true provider rank',async()=>{
 net({Cairo:raw('om-cairo-head')});
 const r:any=await run(resolveRoutePlace('Cairo, United States'));expect(r.ok).toBe(true);expect(r.v.candidates.length).toBeGreaterThanOrEqual(2);expect(r.v.candidates[0].rank).toBe(2);
 const h=r.v.hit,o:any={lat:h.latitude,lon:h.longitude,label:h.label,selection:'x',geocoders:[],candidates:r.v.candidates,count:h.count,provider:h.provider,qualNote:'; candidates limited to populated places whose country, country code or region matches "United States" for "Cairo"'};
 const d:any={lat:41.9,lon:-87.6,label:'d',selection:'d',geocoders:[],candidates:[],count:0,provider:''};
 const out=chooseClosestPair(o,d);expect(out.o.selection).toMatch(/Open-Meteo rank \d+ of the first rows it returned/);expect(out.o.selection).toContain('matches "United States" for "Cairo"');
});
it('end to end with several qualifier matches: answer and receipt name the qualifier and the true row rank',async()=>{
 const route=readFileSync(join(__dirname,'fixtures/route-ranked/osrm-cairo-il-paducah.json'),'utf8');
 vi.stubGlobal('fetch',async(u:unknown)=>new Response(new URL(String(u)).hostname==='geocoding-api.open-meteo.com'?raw('om-cairo-head'):route));
 const p=handleRouteEta({origin:'Cairo, United States',destination:'37.0834,-88.6'}).then(v=>v,e=>e);await vi.advanceTimersByTimeAsync(6000);const out:any=await p;
 expect(out.code).toBeUndefined();
 const ev=JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
 for(const text of [String(out.answer_detail),ev.origin_selection]){expect(text).toContain('Illinois');expect(text).toContain('Open-Meteo rank 2 of the first rows it returned');expect(text).toContain('matches "United States" for "Cairo"');}
});
