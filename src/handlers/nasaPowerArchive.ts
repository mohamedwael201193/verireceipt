// NASA POWER daily point data (MERRA-2 reanalysis) as a disclosed fallback for past-day weather when the Open-Meteo
// ERA5 archive read fails (HTTP 429, 5xx, timeout or network failure). One keyless request, never in parallel with
// the primary, never retried, never presented as ERA5. A fill value (-999) or a missing day is "no data", never zero.
import {weatherSourceBody} from './noaaWeatherSources';
import {weatherIdentity,type PastWeatherQuery} from './weatherSources';
import {openMeteoArchive,resolveArchiveLocation,readArchiveAt,type ArchiveLocation} from './openMeteoArchive';
import type {DailyArchiveResult} from './weatherObservations';
import type {ObservationSource,SourceApproval,SourceObservation} from '../core/observedSources';

export const NASA_POWER_BASE='https://power.larc.nasa.gov/api/temporal/daily/point';
export const NASA_POWER_APPROVAL:SourceApproval={termsUrl:'https://power.larc.nasa.gov/docs/referencing/',checkedAt:'2026-12-01',commercialUse:true,redistribution:true};
export const NASA_PROVIDER_NAME='NASA POWER MERRA-2 daily reanalysis (point)';
export const NASA_REPORTING_PERIOD='MERRA-2 local solar time day, not the UTC calendar day';
const FILL=-999;
const PARAMS=['T2M_MAX','T2M_MIN','PRECTOTCORR'] as const;

export type FailureClass='rate_limited'|'http_error'|'timeout'|'other';
/** Closed label for a failed source read. Never the message text. */
export function failureClass(e:unknown):FailureClass{
 const m=e instanceof Error?e.message:'';
 const h=/^weather source HTTP (\d{3})$/.exec(m);
 if(h)return h[1]==='429'||h[1]==='403'?'rate_limited':'http_error';
 if(/abort|timeout|deadline/i.test(m)||(e instanceof Error&&(e.name==='AbortError'||e.name==='TimeoutError')))return 'timeout';
 if(e instanceof TypeError)return 'http_error'; // fetch network failure
 return 'other';
}
/** Primary failures that justify the fallback: throttling, server errors, timeouts, network. Validation, ambiguity and other 4xx never do. */
export function fallbackEligible(e:unknown):boolean{
 const m=e instanceof Error?e.message:'';
 const h=/^weather source HTTP (\d{3})$/.exec(m);
 if(h)return h[1]==='429'||/^5/.test(h[1]);
 const c=failureClass(e);
 return c==='timeout'||(e instanceof TypeError&&/fetch failed|network/i.test(m));
}

export function nasaUrl(c:{latitude:number,longitude:number},date:string):string{
 const d=date.replace(/-/g,'');
 return `${NASA_POWER_BASE}?parameters=${PARAMS.join(',')}&community=RE&longitude=${c.longitude}&latitude=${c.latitude}&start=${d}&end=${d}&format=JSON`;
}

/** Parse one NASA POWER daily point body for one date. Throws on anything not a complete, plausible day. */
export function parseNasaPower(raw:string,date:string,c:{latitude:number,longitude:number}){
 const j=JSON.parse(raw),key=date.replace(/-/g,'');
 const p=j?.properties?.parameter,h=j?.header,g=j?.geometry?.coordinates;
 if(!p||typeof p!=='object'||h?.fill_value!==FILL||!Array.isArray(h?.sources)||h?.time_standard!=='LST')throw new Error('nasa shape');
 if(h.start!==key||h.end!==key||!Array.isArray(g)||!Number.isFinite(g[0])||!Number.isFinite(g[1])||Math.abs(g[0]-c.longitude)>0.7||Math.abs(g[1]-c.latitude)>0.6)throw new Error('nasa point mismatch');
 const v=PARAMS.map(k=>{
  const day=p[k];
  if(!day||typeof day!=='object'||!Object.prototype.hasOwnProperty.call(day,key))throw new Error('nasa day missing');
  const x=day[key];
  if(typeof x!=='number'||!Number.isFinite(x)||x===FILL)throw new Error('nasa no data');
  return x;
 });
 // Recent days come from a different, near-real-time source (not MERRA-2): refuse them rather than label them MERRA-2.
 if(!h.sources.includes('MERRA2'))throw new Error('nasa not merra2');
 if(v[0]<-90||v[0]>60||v[1]<-90||v[1]>60||v[2]<0||v[2]>2000||v[1]>v[0])throw new Error('nasa implausible');
 return{tempMaxC:v[0],tempMinC:v[1],precipitationMm:v[2],latitude:g[1] as number,longitude:g[0] as number};
}

type Deps={fetchBody?:(url:string,signal:AbortSignal)=>Promise<string>};
/** One request to NASA POWER for the point and date. The raw body is kept as evidence. */
export async function readNasaPower(q:PastWeatherQuery,c:{latitude:number,longitude:number},name:string,signal:AbortSignal,notes:{resolved_place?:string,place_ambiguity?:string}={},deps:Deps={}):Promise<SourceObservation<DailyArchiveResult>>{
 const url=nasaUrl(c,q.date),raw=await (deps.fetchBody??weatherSourceBody)(url,signal);
 const d=parseNasaPower(raw,q.date,c),fetchedAt=new Date().toISOString();
 const value:DailyArchiveResult={station:'MERRA2GRID0',name:name+' MERRA-2 grid cell (not a station)',date:q.date,latitude:d.latitude,longitude:d.longitude,tempMaxC:d.tempMaxC,tempMinC:d.tempMinC,precipitationMm:d.precipitationMm,tracePrecipitation:false,attributes:{model:'MERRA2',...(notes.resolved_place?{resolved_place:notes.resolved_place}:{}),...(notes.place_ambiguity?{place_ambiguity:notes.place_ambiguity}:{})},reportingPeriod:NASA_REPORTING_PERIOD,method:'nasa_power_merra2'};
 return{identity:weatherIdentity(q),sourceUrl:url,rawBody:JSON.stringify({source_raw_body:raw,requested_coordinates:c,method:'MERRA-2 reanalysis via NASA POWER, not ERA5 and not a measured station record',source_docs:'https://power.larc.nasa.gov/docs/services/api/',fallback_reason:'primary Open-Meteo ERA5 archive read failed'}),observedAt:fetchedAt,fetchedAt,value,provider:NASA_PROVIDER_NAME,approval:NASA_POWER_APPROVAL};
}

// ---- Composite source: Open-Meteo ERA5 first, NASA POWER only after its failure ------------------------------------------

const CACHE_MS=23*60*60*1000,CACHE_MAX=500;
const cache=new Map<string,{at:number,obs:SourceObservation<DailyArchiveResult>}>();
export function resetArchiveCacheForTests():void{cache.clear();}
const logFallback=(used:boolean,primary:FailureClass,fallback?:FailureClass)=>{try{console.info(JSON.stringify({event:'weather_archive_fallback',weather_fallback_used:used,primary_failure_class:primary,...(fallback===undefined?{}:{fallback_failure_class:fallback})}));}catch{}};

export function createArchiveWithFallback(readPrimary:(q:PastWeatherQuery,signal:AbortSignal,loc:ArchiveLocation)=>Promise<SourceObservation<DailyArchiveResult>>=readArchiveAt,deps:Deps&{nowFn?:()=>number}={}):ObservationSource<PastWeatherQuery,DailyArchiveResult>{
 const now=deps.nowFn??Date.now;
 return{
  name:openMeteoArchive.name,
  archive:true as const,
  approval:openMeteoArchive.approval,
  async read(q,signal){
   const key=q.location.trim().toLowerCase()+'|'+q.date,hit=cache.get(key);
   if(hit&&now()-hit.at<CACHE_MS&&now()-Date.parse(hit.obs.fetchedAt)<CACHE_MS)return hit.obs;
   const remember=(obs:SourceObservation<DailyArchiveResult>)=>{
    if(!('noRecord' in obs.value)){if(cache.size>=CACHE_MAX)cache.delete(cache.keys().next().value as string);cache.set(key,{at:now(),obs});}
    return obs;
   };
   // The location is resolved once, before the primary read, so the fallback reads the same point. A geocoder failure
   // has no coordinates and propagates unchanged.
   const loc=await resolveArchiveLocation(q,signal);
   try{return remember(await readPrimary(q,signal,loc));}
   catch(e){
    if(!fallbackEligible(e))throw e;
    const pc=failureClass(e);
    // The ambiguity the primary read would have disclosed rides into the fallback answer: the fallback reads the same
    // most-populous pick, so it owes the caller the same note about which of the same-name places was read.
    const notes={...(loc.geo?{resolved_place:loc.name}:{}),...(loc.geo?.ambiguity?{place_ambiguity:loc.geo.ambiguity}:{})};
    try{const obs=await readNasaPower(q,loc.c,loc.name,signal,notes,deps);logFallback(true,pc);return remember(obs);}
    catch(f){logFallback(false,pc,failureClass(f));throw e;}
   }
  },
 };
}
export const openMeteoArchiveWithFallback=createArchiveWithFallback();
