// NASA POWER (MERRA-2) fallback for past-day weather after an Open-Meteo ERA5 archive failure.
// Every source body here is a real capture (tests/fixtures/nasa-power, captured-at.txt: one call per source for the
// London airport grid point, plus one NASA call for 2026-11-30 that returned the -999 fill value). The handlers are not
// mocked; only the network transport is replaced by a function that returns those captured bodies or a bare HTTP status.
// No real Open-Meteo 429 could be captured (the archive answered 200), so the throttle cases use a bodyless status.
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/nasa-power-test-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {ApiError} from '../src/core/errors';
import {getReceiptEvidence} from '../src/core/storage';
import {createWeatherObservationHandlers} from '../src/handlers/weatherSources';
import {createArchiveWithFallback,parseNasaPower,nasaUrl,failureClass,fallbackEligible,resetArchiveCacheForTests,NASA_POWER_BASE} from '../src/handlers/nasaPowerArchive';
import {createWiredWeatherHandlers} from '../src/handlers/weatherWired';

afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const fx=(n:string)=>readFileSync(join(__dirname,'fixtures/nasa-power',n),'utf8');
const NASA=fx('nasa-london-20260915.json'),OM=(()=>{const d=JSON.parse(fx('openmeteo-london-20260915.json'));d.latitude=51.5;d.longitude=-0.1;return JSON.stringify(d);})(),NASA_FILL=fx('nasa-london-recent.json');
const LON={latitude:51.478,longitude:-0.461};
let infos:string[],calls:string[];
beforeEach(()=>{resetArchiveCacheForTests();infos=[];calls=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{infos.push(String(m));});});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
type Reply=()=>Response|Promise<Response>;
function net(om:Reply,nasa:Reply=()=>new Response(NASA,{status:200})){
 vi.stubGlobal('fetch',async(url:string|URL)=>{const u=String(url);calls.push(u.startsWith(NASA_POWER_BASE)?'nasa':u.includes('archive-api.open-meteo.com')?'om':'other:'+u);return u.startsWith(NASA_POWER_BASE)?nasa():om();});
}
const past=(date='2026-09-15',nowFn?:()=>number)=>{const src=createArchiveWithFallback(undefined,{nowFn});return createWeatherObservationHandlers({current:[],past:[src]}).past({location:'London',date});};
async function fails(p:Promise<unknown>){try{await p;}catch(e){return e as ApiError;}throw new Error('expected an error');}
const warnLines=()=>infos.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(Boolean);
const fallbackLog=()=>warnLines().filter(o=>o.event==='weather_archive_fallback');

describe('parseNasaPower on real captures',()=>{
 it('reads the real day',()=>expect(parseNasaPower(NASA,'2026-09-15',LON)).toMatchObject({tempMaxC:24.47,tempMinC:13.17,precipitationMm:0.22}));
 it('the real -999 fill is no data, never zero',()=>{expect(()=>parseNasaPower(NASA_FILL,'2026-11-30',LON)).toThrow('nasa no data');});
 it('a real non-MERRA-2 (near-real-time) source header is refused, not labelled MERRA-2',()=>{const j=JSON.parse(NASA);j.header.sources=['GEOSIT','POWER'];expect(()=>parseNasaPower(JSON.stringify(j),'2026-09-15',LON)).toThrow('nasa not merra2');});
 it('refuses another date, a distant point, a missing day and a changed header',()=>{
  expect(()=>parseNasaPower(NASA,'2026-09-16',LON)).toThrow('nasa point mismatch');
  expect(()=>parseNasaPower(NASA,'2026-09-15',{latitude:40,longitude:-0.461})).toThrow('nasa point mismatch');
  const j=JSON.parse(NASA);delete j.properties.parameter.T2M_MIN['20260915'];expect(()=>parseNasaPower(JSON.stringify(j),'2026-09-15',LON)).toThrow('nasa day missing');
  const k=JSON.parse(NASA);k.header.time_standard='UTC';expect(()=>parseNasaPower(JSON.stringify(k),'2026-09-15',LON)).toThrow('nasa shape');
  const m=JSON.parse(NASA);m.properties.parameter.T2M_MAX['20260915']=-5;expect(()=>parseNasaPower(JSON.stringify(m),'2026-09-15',LON)).toThrow('nasa implausible');
  const n=JSON.parse(NASA);n.properties.parameter.PRECTOTCORR['20260915']=null;expect(()=>parseNasaPower(JSON.stringify(n),'2026-09-15',LON)).toThrow('nasa no data');
 });
 it('builds the documented one-day point URL',()=>expect(nasaUrl(LON,'2026-09-15')).toBe(`${NASA_POWER_BASE}?parameters=T2M_MAX,T2M_MIN,PRECTOTCORR&community=RE&longitude=-0.461&latitude=51.478&start=20260915&end=20260915&format=JSON`));
 it('failure classes and eligibility are closed',()=>{
  const h=(n:number)=>new Error('weather source HTTP '+n);
  expect([429,403,500,404].map(n=>failureClass(h(n)))).toEqual(['rate_limited','rate_limited','http_error','http_error']);
  expect([429,500,502,503,504].map(n=>fallbackEligible(h(n)))).toEqual([true,true,true,true,true]);
  for(const e of [h(400),h(403),h(404),new Error('archive day shape'),new Error('geocoder match is ambiguous'),new Error('archive incomplete values')])expect(fallbackEligible(e)).toBe(false);
  expect(fallbackEligible(Object.assign(new Error('x'),{name:'AbortError'}))).toBe(true);
  expect(fallbackEligible(new Error('This operation was aborted'))).toBe(true);
  expect(fallbackEligible(new TypeError('fetch failed'))).toBe(true);
 });
});

describe('through the weather handler',()=>{
 it('Open-Meteo answering means NASA is never called, and the answer is ERA5 as before',async()=>{
  net(()=>new Response(OM,{status:200}));
  const r=await past() as Record<string,any>;
  expect(calls).toEqual(['om']);
  expect(r).toMatchObject({source_method:'open_meteo_archive_default',temp_max_c:22.3,temp_min_c:13.9,precipitation_mm:0});
  expect(r.model).toBe('archive_best_match_series');expect(fallbackLog()).toHaveLength(0);
 });
 it.each([[429],[503],[500]])('Open-Meteo HTTP %i falls back to exactly one NASA request, disclosed as MERRA-2 and not ERA5',async(status)=>{
  net(()=>new Response(null,{status}));
  const r=await past() as Record<string,any>;
  expect(calls).toEqual(['om','nasa']);
  expect(r).toMatchObject({source_method:'nasa_power_merra2',model:'MERRA2',temp_max_c:24.47,temp_min_c:13.17,precipitation_mm:0.22,station:null,station_name:null,grid_latitude:expect.any(Number),reporting_period:'MERRA-2 local solar time day, not the UTC calendar day'});
  expect(r.answer).toContain('NASA POWER MERRA-2');expect(r.answer).toContain('not ERA5');expect(r.answer).not.toContain('Open-Meteo ERA5 reanalysis grid estimate');
  const ev=JSON.parse(((await getReceiptEvidence(r.receipt.receipt_id)).evidence as Buffer).toString('utf8'));
  expect(ev.provider).toBe('NASA POWER MERRA-2 daily reanalysis (point)');
  expect(ev.terms.url).toBe('https://power.larc.nasa.gov/docs/referencing/');expect(ev.terms.owner_terms_risk_accepted).toBe(false);
  expect(ev.source_url.startsWith(NASA_POWER_BASE)).toBe(true);
  expect(JSON.parse(ev.raw_body).source_raw_body).toBe(NASA);
  expect(r.receipt.upstream_url.startsWith(NASA_POWER_BASE)).toBe(true);
  expect(fallbackLog()).toEqual([{event:'weather_archive_fallback',weather_fallback_used:true,primary_failure_class:status===429?'rate_limited':'http_error'}]);
  expect(infos.join('\n')).not.toMatch(/London|2026-09-15/);
 });
 it('a network failure or a timed-out Open-Meteo read also falls back',async()=>{
  net(()=>{throw new TypeError('fetch failed');});await past();expect(calls).toEqual(['om','nasa']);
  calls.length=0;resetArchiveCacheForTests();
  net(()=>{throw Object.assign(new Error('This operation was aborted'),{name:'AbortError'});});await past();expect(calls).toEqual(['om','nasa']);
 });
 it('an Open-Meteo answer that fails validation is not a fallback case',async()=>{
  net(()=>new Response(JSON.stringify({error:true,reason:'x'}),{status:200}));
  const e=await fails(past());expect(e).toMatchObject({status:502,code:'APPROVED_SOURCES_UNAVAILABLE'});expect(calls).toEqual(['om']);
  calls.length=0;net(()=>new Response(null,{status:400}));await fails(past());expect(calls).toEqual(['om']);
 });
 it('NASA also failing keeps the original disclosed 502 and logs only labels, with no retry',async()=>{
  net(()=>new Response(null,{status:429}),()=>new Response(null,{status:429}));
  const e=await fails(past());
  expect(calls).toEqual(['om','nasa']);
  expect(fallbackLog()).toEqual([{event:'weather_archive_fallback',weather_fallback_used:false,primary_failure_class:'rate_limited',fallback_failure_class:'rate_limited'}]);
  const pe=new TypeError('fetch failed');const src=createArchiveWithFallback(async()=>{throw pe;},{fetchBody:async()=>{throw new Error('nasa-marker');}});
  await expect(src.read({location:'london',date:'2026-09-15'} as any,new AbortController().signal)).rejects.toBe(pe);
 });
 it('the real -999 NASA answer is a failure, never a served zero',async()=>{
  net(()=>new Response(null,{status:429}),()=>new Response(NASA_FILL,{status:200}));
  const e=await fails(past('2026-11-30'));expect(e).toMatchObject({status:502,code:'APPROVED_SOURCES_UNAVAILABLE'});
  expect(fallbackLog()[0]).toMatchObject({weather_fallback_used:false,fallback_failure_class:'other'});
 });
});

describe('24 h cache of successful archive results',()=>{
 it('serves the same location and date without any network, and and not after 23 h',async()=>{
  let now=Date.now();const nowFn=()=>now;
  net(()=>new Response(OM,{status:200}));
  await past('2026-09-15',nowFn);expect(calls).toEqual(['om']);
  const again=await past('2026-09-15',nowFn) as Record<string,any>;expect(calls).toEqual(['om']);expect(again.temp_max_c).toBe(22.3);
  await createWeatherObservationHandlers({current:[],past:[createArchiveWithFallback(undefined,{nowFn})]}).past({location:'london',date:'2026-09-15'});expect(calls).toEqual(['om']);
  now+=23*3600*1000+1000;await past('2026-09-15',nowFn);expect(calls).toEqual(['om','om']);
 });
 it('a NASA fallback answer is cached too, so repeat requests do not spend more quota; failures are not cached',async()=>{
  net(()=>new Response(null,{status:429}),()=>new Response(null,{status:500}));
  await fails(past());await fails(past());expect(calls).toEqual(['om','nasa','om','nasa']);
  calls.length=0;net(()=>new Response(null,{status:429}));
  await past();await past();expect(calls).toEqual(['om','nasa']);
 });
});

describe('wiring',()=>{
 it('the past source names lead with the station rung, then the NOAA archive, then the Open-Meteo grid',()=>{
  const h=createWiredWeatherHandlers();
  expect(h.pastSourceNames).toHaveLength(3);expect(h.pastSourceNames[2]).toBe('Open-Meteo archive daily best-match series');
  expect(h.pastSourceNames[0]).toContain('GHCN-Daily');
  expect(createWiredWeatherHandlers({archiveFallback:false}).pastSourceNames).toHaveLength(2);
  // the rollback switch removes the station rung and restores the grid-only order
  expect(createWiredWeatherHandlers({stationRung:false}).pastSourceNames).toHaveLength(2);
  expect(createWiredWeatherHandlers({archiveFallback:false,stationRung:false}).pastSourceNames).toHaveLength(1);
 });
});
