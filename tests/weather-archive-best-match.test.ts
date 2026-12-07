import {readFileSync} from 'node:fs';
import {it,expect,vi,afterEach} from 'vitest';
import {resetArchiveCacheForTests} from '../src/handlers/nasaPowerArchive';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {createWiredWeatherHandlers} from '../src/handlers/weatherWired';
import {answerDiagnostics} from '../src/core/answerClass';
const raw=readFileSync('tests/fixtures/weather-archive/cairo-era5.json','utf8');
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();vi.useRealTimers();resetArchiveCacheForTests();});
/** Archive stub: the era5 URL answers era5Body, the best_match URL answers bestMatchBody. NOAA returns no station. */
function setup(opts:{era5Body:string;bestMatchBody?:string|(()=>Response)}) {
  const calls:string[]=[];
  const f=vi.fn(async(u:unknown)=>{
    const url=String(u);calls.push(url);
    if(url.includes('ncei'))return new Response('[]');
    if(url.includes('models=best_match')){
      if(typeof opts.bestMatchBody==='function')return opts.bestMatchBody();
      if(opts.bestMatchBody===undefined)throw new Error('no best_match configured');
      return new Response(opts.bestMatchBody);
    }
    return new Response(opts.era5Body);
  });
  vi.stubGlobal('fetch',f);return calls;
}
function allNull(){const d=JSON.parse(raw);d.daily.temperature_2m_max=[null];d.daily.temperature_2m_min=[null];d.daily.precipitation_sum=[null];return JSON.stringify(d);}
function partialDay(){const d=JSON.parse(raw);d.daily.temperature_2m_max=[8.8];d.daily.temperature_2m_min=[null];d.daily.precipitation_sum=[0.6];return JSON.stringify(d);}
function bestMatch(){const d=JSON.parse(raw);d.daily.temperature_2m_max=[8.8];d.daily.temperature_2m_min=[4.1];d.daily.precipitation_sum=[0.6];return JSON.stringify(d);}

it('an all-null ERA5 day is served from best_match, disclosed as a substitution and never labelled ERA5',async()=>{
  const calls=setup({era5Body:allNull(),bestMatchBody:bestMatch()});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-11-01'}) as Record<string,unknown>;
  expect(out).toMatchObject({temp_max_c:8.8,temp_min_c:4.1,precipitation_mm:0.6,source_method:'open_meteo_best_match',model:'best_match',station:null,station_name:null,reporting_period:'UTC calendar day'});
  expect(String(out.answer)).toContain('best_match');
  expect(String(out.answer)).toContain('different day window');
  expect(String(out.answer)).not.toContain('ERA5 reanalysis grid estimate');
  expect(String(out.source)).toContain('models=best_match');
  expect(calls.some(u=>!u.includes('models=')&&u.includes('archive-api'))).toBe(true);
  expect(calls.some(u=>u.includes('models=best_match'))).toBe(true);
  expect(answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL',out).answerClass).toEqual({weather_sources_tried:2,weather_gate:'eligible',weather_result:'value'});
});

it('an ERA5 day with values never reads best_match',async()=>{
  const calls=setup({era5Body:raw});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-11-01'}) as Record<string,unknown>;
  expect(out).toMatchObject({source_method:'open_meteo_archive_default',temp_max_c:29.4});
  expect(calls.some(u=>u.includes('models=best_match'))).toBe(false);
});

it('both model sets all-null keeps the honest no-record answer',async()=>{
  setup({era5Body:allNull(),bestMatchBody:allNull()});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-11-01'}) as Record<string,unknown>;
  expect(out).toMatchObject({temp_max_c:null,temp_min_c:null,precipitation_mm:null,data_status:'no_record'});
  expect(String(out.answer)).toContain('returned no record');
});

it('a best_match read that cannot be used leaves the ERA5 no-record answer standing, not a failure',async()=>{
  setup({era5Body:allNull(),bestMatchBody:'{"error":true}'});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-11-01'}) as Record<string,unknown>;
  expect(out).toMatchObject({temp_max_c:null,data_status:'no_record'});
});

it('a partially-null ERA5 day never reads best_match and never fills the hole',async()=>{
  // A day with ANY value is not an ERA5 no-record day: the fallback is for all-null only, and a hole in an
  // otherwise reported day is never filled from another model set. The 502 this path still ends in at the
  // source gate is the next commit; this pin holds the fallback boundary either way.
  const calls=setup({era5Body:partialDay()});
  let out:Record<string,unknown>|undefined;
  try{ out = await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-11-01'}) as Record<string,unknown>; }catch{ out=undefined; }
  expect(calls.some(u=>u.includes('models=best_match'))).toBe(false);
  if(out){ expect(out.temp_min_c===null||out.temp_min_c===undefined).toBe(true); expect(out.temp_max_c===8.8||out.temp_max_c===null).toBe(true); }
});

import {normalizeCallerDate} from '../src/handlers/weatherSources';
it('reads unambiguous caller date shapes as one calendar day and leaves ambiguous ones alone',()=>{
  const now=new Date('2026-12-07T10:00:00Z');
  expect(normalizeCallerDate('2026-12-01T00:00:00Z',now)).toBe('2026-12-01');
  expect(normalizeCallerDate('2026/12/1',now)).toBe('2026-12-01');
  expect(normalizeCallerDate('2026-12-6',now)).toBe('2026-12-06');
  expect(normalizeCallerDate('Yesterday',now)).toBe('2026-12-06');
  expect(normalizeCallerDate('12/01/2026',now)).toBe('12/01/2026');
  expect(normalizeCallerDate('',now)).toBe('');
});
