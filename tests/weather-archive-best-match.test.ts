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
/** The primary read is the place-local one: Open-Meteo echoes the place's zone and offset. The best_match read is
 * deliberately GMT and echoes offset 0, which is what the in-progress test used to be handed. */
function allNullLocal(date:string){const d=JSON.parse(raw);d.timezone='Africa/Cairo';d.timezone_abbreviation='GMT+2';d.utc_offset_seconds=7200;d.daily.time=[date];d.daily.temperature_2m_max=[null];d.daily.temperature_2m_min=[null];d.daily.precipitation_sum=[null];return JSON.stringify(d);}
function bestMatchOn(date:string){const d=JSON.parse(bestMatch());d.daily.time=[date];return JSON.stringify(d);}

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
  // Three sources are attempted on this path now: the GHCN station rung, the NOAA archive leg, then the Open-Meteo
  // archive with its best_match substitution. The count is the attempt count, so it moved from 2 to 3 with the rung.
  expect(answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL',out).answerClass).toEqual({weather_sources_tried:3,weather_gate:'eligible',weather_result:'value'});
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
  // Pin the no-record sentence itself, not a substring that also survives inside the grid clause: this assertion was
  // green while the sentence it named had changed, which is exactly what the reviewer caught. The station index is not
  // loaded in this test, so the sentence must say so and must not claim a radius search that never ran.
  expect(String(out.answer)).toContain('the GHCN station list was unavailable, so no station could be checked');
  expect(String(out.answer)).not.toContain('within 30 km');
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

it('a fallback read of a day that already ended at the place is not called a day in progress',async()=>{
  // The reviewer's probe, and the combination that was still broken after the F1 fix. 23:30Z on the 15th is 01:30 on
  // the 16th in Cairo, so Cairo's 2026-12-15 ended ninety minutes ago. A recent day's default archive read is all-null
  // before ingestion, so the best_match fallback answers - over the UTC day, reporting GMT and offset 0. The
  // in-progress test therefore has to use the PLACE's offset from the primary read, or the sentence calls a finished
  // day still running and attaches "so far" to a UTC-day analysis of it.
  vi.useFakeTimers();vi.setSystemTime('2026-12-15T23:30:00Z');
  const calls=setup({era5Body:allNullLocal('2026-12-15'),bestMatchBody:bestMatchOn('2026-12-15')});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-12-15'}) as Record<string,unknown>;
  expect(out).toMatchObject({source_method:'open_meteo_best_match',temp_max_c:8.8,reporting_period:'UTC calendar day'});
  expect(out.day_in_progress).toBeUndefined();expect(out.claim).toBeUndefined();
  const answer=String(out.answer);
  expect(answer).not.toContain('still in progress');
  expect(answer).not.toContain('so far');
  expect(answer).not.toContain('current value from the archive');
  expect(answer).toContain('best_match');
  expect(calls.some(u=>u.includes('models=best_match'))).toBe(true);
});

it('a fallback read of a day still in progress at the place names the source that answered',async()=>{
  // 08:00Z on the 16th is 10:00 in Cairo, so the place's day is running and the default archive read is all-null. The
  // note has to name the best_match analysis that actually answered, not "the archive's current value" beside a source
  // clause naming a model analysis.
  vi.useFakeTimers();vi.setSystemTime('2026-12-16T08:00:00Z');
  setup({era5Body:allNullLocal('2026-12-16'),bestMatchBody:bestMatchOn('2026-12-16')});
  const out=await createWiredWeatherHandlers({boundNoaaFirst:true}).past({location:'Cairo',date:'2026-12-16'}) as Record<string,unknown>;
  expect(out).toMatchObject({source_method:'open_meteo_best_match',day_in_progress:true});
  const answer=String(out.answer);
  expect(answer).toContain('high so far 8.8 C');
  expect(answer).toContain('the current value from that best_match model analysis for it');
  expect(answer).not.toContain('current value from the archive');
  expect(String(out.claim)).toContain('best_match');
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
