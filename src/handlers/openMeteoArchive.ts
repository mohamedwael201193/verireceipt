import {weatherSourceBody} from './noaaWeatherSources';
import {weatherIdentity,type PastWeatherQuery} from './weatherSources';
import { withinForecastWindow, type DailyArchiveResult } from './weatherObservations';
import type {ObservationSource} from '../core/observedSources';
import coordinates from '../data/weatherArchiveCoordinates.json';
import {withAnswerClass} from '../core/answerClass';
const GEOCODER='https://geocoding-api.open-meteo.com/v1/search';
export interface GeocodePick{name:string,country_code:string,admin1:string|null,latitude:number,longitude:number,population:number|null,feature_code:string,country?:string,otherMatches?:PlaceCandidate[],otherMatchCount?:number}
/** A place that also matched the same exact name, kept only for disclosure. */
export interface PlaceCandidate{name:string,admin1:string|null,country:string|null,country_code:string,population:number|null}
const fold=(v:string)=>v.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\s+/g,' ').trim();
/** Folded common qualifier aliases: the geocoder's ISO country_code is GB for the United Kingdom and US for the
 * United States, so the everyday codes UK and USA match by alias. Only these two are aliased. */
const QUALIFIER_ALIASES:Record<string,string>={uk:'gb',usa:'us'};
/** "City, Country" qualifier match, accent and case folded: the qualifier must equal the result's country name,
 * its ISO country_code (common aliases UK->GB, USA->US accepted), or its admin1 region. Exported for tests. */
export function qualifierMatches(qualifier:string,r:{country?:unknown,country_code?:unknown,admin1?:unknown}):boolean{
 const f=fold(qualifier),aliased=QUALIFIER_ALIASES[f]??f;
 return (typeof r.country==='string'&&fold(r.country)===f)||(typeof r.country_code==='string'&&(fold(r.country_code)===f||fold(r.country_code)===aliased))||(typeof r.admin1==='string'&&fold(r.admin1)===f);
}
/** Unbound-location resolution. Exact (accent and case folded) name matches among populated places only; accepted when
 * unique, or when the most populous match has at least 10x the population of every other match. Anything else refuses.
 * When a qualifier is given (the part after the first comma in a "City, Country" location), exact matches are first
 * filtered to those whose country name, country_code or admin1 matches it; none matching refuses like any no-match. */
export function pickGeocode(query:string,raw:string,qualifier?:string,options:{readMostPopulous?:boolean}={}):GeocodePick{
 const d=JSON.parse(raw),results:any[]=Array.isArray(d?.results)?d.results:[];
 let exact=results.filter(r=>r&&typeof r.name==='string'&&fold(r.name)===fold(query)&&typeof r.feature_code==='string'&&/^PPL/.test(r.feature_code)&&typeof r.country_code==='string'&&/^[A-Z]{2}$/.test(r.country_code)&&Number.isFinite(r.latitude)&&Number.isFinite(r.longitude)&&Math.abs(r.latitude)<=90&&Math.abs(r.longitude)<=180);
 if(!exact.length)throw Error('geocoder found no exact populated place');
 if(qualifier!==undefined){
  exact=exact.filter(r=>qualifierMatches(qualifier,r));
  if(!exact.length)throw Error('geocoder qualifier matched no place');
 }
 const pop=(r:any)=>Number.isFinite(r.population)&&r.population>0?r.population:0;
 const sorted=[...exact].sort((a,b)=>pop(b)-pop(a)),top=sorted[0];
 const ambiguous=sorted.length>1&&!(pop(top)>0&&pop(top)>=10*pop(sorted[1]));
 // Reading one of several matches is allowed only when one is strictly the most populous: a tie or an
 // unknown population stays ambiguous, because then the pick would be arbitrary.
 if(ambiguous&&!(options.readMostPopulous&&pop(top)>0&&pop(top)>pop(sorted[1])))throw Error('geocoder match is ambiguous');
 const others=ambiguous?sorted.slice(1,6).map(r=>({name:r.name,admin1:typeof r.admin1==='string'?r.admin1:null,country:typeof r.country==='string'?r.country:null,country_code:r.country_code,population:pop(r)>0?pop(r):null})):undefined;
 return{name:top.name,country_code:top.country_code,admin1:typeof top.admin1==='string'?top.admin1:null,latitude:top.latitude,longitude:top.longitude,population:pop(top)>0?pop(top):null,feature_code:top.feature_code,...(qualifier!==undefined?{country:typeof top.country==='string'?top.country:null}:{}),...(others?{otherMatches:others,otherMatchCount:sorted.length}:{})};
}
/** Logging only: closed outcome for a failed geocoder step. Reads the exact fixed messages pickGeocode throws and the
 * source helper's closed class; never returns, stores or logs message text, the location, URL or any result field. */
export type GeocodeOutcome='no_exact_place'|'qualifier_no_match'|'ambiguous'|'parse_error'|'http_429'|'http_403'|'http_5xx'|'http_other'|'timeout'|'transport'|'other';
export function geocodeFailureOutcome(e:unknown,bodyRead:boolean):GeocodeOutcome{
 const m=e instanceof Error?e.message:'';
 if(bodyRead){
  if(m==='geocoder found no exact populated place')return 'no_exact_place';
  if(m==='geocoder qualifier matched no place')return 'qualifier_no_match';
  if(m==='geocoder match is ambiguous')return 'ambiguous';
  if(e instanceof SyntaxError)return 'parse_error';
  return 'other';
 }
 const h=/^weather source HTTP (\d{3})$/.exec(m);
 if(h){const n=Number(h[1]);return n===429?'http_429':n===403?'http_403':n>=500?'http_5xx':'http_other';}
 // same timeout rule as nasaPowerArchive.failureClass (not imported: that module imports this one)
 if(/abort|timeout|deadline/i.test(m)||(e instanceof Error&&(e.name==='AbortError'||e.name==='TimeoutError')))return 'timeout';
 if(e instanceof TypeError)return 'transport';
 return 'other';
}
/** Open-Meteo's daily weather_code is the most severe WMO 4677 code of that day. The archive reports it on the same
 * daily read as the extrema, so the day's condition is a value the source states, never one inferred here. */
const WMO_DAY:Record<number,string>={0:'clear sky',1:'mainly clear',2:'partly cloudy',3:'overcast',45:'fog',48:'depositing rime fog',51:'light drizzle',53:'moderate drizzle',55:'dense drizzle',56:'light freezing drizzle',57:'dense freezing drizzle',61:'slight rain',63:'moderate rain',65:'heavy rain',66:'light freezing rain',67:'heavy freezing rain',71:'slight snow',73:'moderate snow',75:'heavy snow',77:'snow grains',80:'slight rain showers',81:'moderate rain showers',82:'violent rain showers',85:'slight snow showers',86:'heavy snow showers',95:'thunderstorm',96:'thunderstorm with slight hail',99:'thunderstorm with heavy hail'};
/** The archive's own daily weather_code for the requested day, when it reports one this reader knows. A missing,
 * non-integer or unknown code yields no condition rather than a guess or a default. */
export function dayCondition(d:any):string|undefined{
 if(d?.daily_units?.weather_code!=='wmo code')return undefined;
 const c=Array.isArray(d?.daily?.weather_code)?d.daily.weather_code[0]:undefined;
 return typeof c==='number'&&Number.isInteger(c)?WMO_DAY[c]:undefined;
}
const countBucket=(n:number)=>n===0?'0':n===1?'1':n<=3?'2_3':'4_plus';
const wordBucket=(city:string)=>{const n=city.split(/\s+/).filter(Boolean).length;return n<=1?'1':n===2?'2':n===3?'3':'4_plus';};
function logGeocodeFailed(e:unknown,raw:string|undefined,city:string,hasQualifier:boolean):void{
 try{
  let results='n/a';
  if(raw!==undefined){try{const d=JSON.parse(raw);if(Array.isArray(d?.results))results=countBucket(d.results.length);else if(d&&typeof d==='object')results='0';}catch{}}
  console.warn(JSON.stringify({event:'weather_geocode_failed',geocode_outcome:geocodeFailureOutcome(e,raw!==undefined),results_count_bucket:results,word_count_bucket:wordBucket(city),has_qualifier:hasQualifier}));
 }catch{}
}
/** A caller-supplied "lat,lon" point is a legitimate way to name a place: it is read directly, never geocoded,
 * and never rounded to a nearby named place. Both values must be in range, otherwise the string is not a point
 * and falls through to the place-name path. */
export function coordinatePoint(raw:string):{latitude:number,longitude:number}|undefined{
 const m=/^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(raw);
 if(!m)return undefined;
 const latitude=Number(m[1]),longitude=Number(m[2]);
 if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)return undefined;
 return{latitude,longitude};
}
/** Resolve the query location to coordinates: reviewed binding, else a caller-supplied point, else the geocoder (unique populated place only). Shared with the NASA POWER fallback so both read the same point. */
export async function resolveArchiveLocation(q:PastWeatherQuery,signal:AbortSignal){
  const binding=Object.entries(coordinates).find(([name])=>name.toLowerCase()===q.location.toLowerCase());
  let name:string,c:{latitude:number,longitude:number},geo:{url:string,raw:string,pick:GeocodePick,requested?:string,matchedCountry?:string,ambiguity?:string}|undefined;
  let bindingNote:string;
  const point=binding?undefined:coordinatePoint(q.location);
  if(binding){[name,c]=binding;bindingNote='reviewed station or city binding; no geocoding';}
  else if(point){name=`${point.latitude},${point.longitude}`;c=point;bindingNote='caller-supplied coordinates read directly; no geocoder, no place-name match, not rounded to a named place';}
  else{
   // "City, Country": geocode the city only (the geocoder returns nothing
   // for the whole comma string), then require the qualifier to match the
   // result's country name, country_code or admin1.
   const requested=q.location.trim();
   const comma=requested.indexOf(',');
   const city=comma<0?requested:requested.slice(0,comma).trim();
   const qualifier=comma<0?undefined:requested.slice(comma+1).trim()||undefined;
   const url=GEOCODER+'?'+new URLSearchParams({name:city,count:'10',language:'en',format:'json'});
   let raw:string|undefined,pick:GeocodePick;
   try{raw=await weatherSourceBody(url,signal);pick=pickGeocode(city,raw,qualifier,{readMostPopulous:true});}
   catch(e){logGeocodeFailed(e,raw,city,qualifier!==undefined);
    // Carry the closed geocode outcome on the error so the handler can tell a location it cannot bind from a
    // source that is down, and answer the first instead of refusing it.
    withAnswerClass(e as object,'WEATHER_FORECAST_VERIFY_GENERAL',{weather_place_unresolved:geocodeFailureOutcome(e,raw!==undefined)});
    throw e;}
   const label=(x:{name:string,admin1:string|null,country:string|null,country_code:string})=>x.name+(x.admin1?', '+x.admin1:'')+', '+x.country_code;
   const topLabel=label({name:pick.name,admin1:pick.admin1,country:pick.country??null,country_code:pick.country_code});
   geo={url,raw,pick,...(qualifier!==undefined?{requested,matchedCountry:typeof pick.country==='string'?pick.country:pick.country_code}:{}),...(pick.otherMatches?{ambiguity:'the name matched '+(pick.otherMatchCount??pick.otherMatches.length+1)+' places; read '+topLabel+' as the most populous exact match; also matched '+pick.otherMatches.map(label).join('; ')+((pick.otherMatchCount??0)-1>pick.otherMatches.length?' and '+((pick.otherMatchCount??0)-1-pick.otherMatches.length)+' more':'')}:{})};
   name=pick.name+', '+pick.country_code;c={latitude:pick.latitude,longitude:pick.longitude};
   bindingNote=qualifier!==undefined?'unbound location resolved by Open-Meteo geocoding; exact-name populated place for the city part, qualifier matched against country name/country_code/admin1':'unbound location resolved by Open-Meteo geocoding; unique exact-name populated place only';
  }
  return{name,c,geo,binding:bindingNote,...(point?{point:true as const}:{})};
}
export type ArchiveLocation=Awaited<ReturnType<typeof resolveArchiveLocation>>;
/** One Open-Meteo archive read at a named model set, with the identity and unit checks that make the body
 * usable as evidence. Throws rather than returning a body it cannot vouch for. */
async function readArchiveModel(q:PastWeatherQuery,signal:AbortSignal,c:{latitude:number;longitude:number},models:'default'|'best_match'){
  // 'default' omits the models parameter: the archive then serves its own best match (ERA5/ERA5-Land on its ~0.1 degree grid)
  // for the place's local calendar day. That is the series the leading weather-verify miners read; pinning models=era5 at
  // timezone=GMT moved the high by up to 2.7 C (0.25 degree grid and a UTC day instead of the local day).
  const local=models==='default';
  const params:Record<string,string>={latitude:String(c.latitude),longitude:String(c.longitude),start_date:q.date,end_date:q.date,daily:'temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code',timezone:local?'auto':'GMT',temperature_unit:'celsius',precipitation_unit:'mm'};
  if(!local)params.models=models;
  const url='https://archive-api.open-meteo.com/v1/archive?'+new URLSearchParams(params);
  const raw=await weatherSourceBody(url,signal),d=JSON.parse(raw),daily=d.daily;
  if(d.error||(local?(typeof d.timezone!=='string'||!d.timezone||!Number.isFinite(d.utc_offset_seconds)):(d.timezone!=='GMT'||d.utc_offset_seconds!==0))||typeof d.latitude!=='number'||typeof d.longitude!=='number'||!Number.isFinite(d.latitude)||!Number.isFinite(d.longitude)||Math.abs(d.latitude-c.latitude)>.3||Math.abs(d.longitude-c.longitude)>.3||d.daily_units?.time!=='iso8601'||d.daily_units?.temperature_2m_max!=='°C'||d.daily_units?.temperature_2m_min!=='°C'||d.daily_units?.precipitation_sum!=='mm'||!Array.isArray(daily?.time)||daily.time.length!==1||daily.time[0]!==q.date)throw Error('archive identity or units mismatch');
  const values=['temperature_2m_max','temperature_2m_min','precipitation_sum'].map(k=>{if(!Array.isArray(daily[k])||daily[k].length!==1)throw Error('archive day shape');return daily[k][0];});
  return {url,raw,d,values,condition:dayCondition(d),period:(local?'place-local calendar day':'UTC calendar day') as 'place-local calendar day'|'UTC calendar day'};
}

/** The Open-Meteo daily archive read for an already resolved location. The primary read omits `models`, so the archive
 * serves its own best-match series (reanalysis for older days, model analysis for recent ones) for the place's local
 * calendar day. If that day is all-null, the same best_match model set is read once over the UTC calendar day and served
 * ONLY if it has a value; the differing day window is disclosed in the value, the evidence and the answer. Nothing here
 * is labelled ERA5 or a station record. */
export async function readArchiveAt(q:PastWeatherQuery,signal:AbortSignal,loc:ArchiveLocation){
  const {name,c,geo,binding}=loc;
  const primary=await readArchiveModel(q,signal,c,'default');
  let read=primary,model:'default'|'best_match'=('default' as 'default'|'best_match');
  if(primary.values.every(v=>v===null)){
    try{const alt=await readArchiveModel(q,signal,c,'best_match');if(!alt.values.every(v=>v===null)){read=alt;model='best_match';}}
    catch{/* a fallback that cannot be read leaves the no-record result standing; nothing is invented to fill it */}
  }
  const {url,raw,d,values,condition}=read;
  const fetchedAt=new Date().toISOString();let value:DailyArchiveResult;
  if(values.every(v=>v===null))value={noRecord:true,station:'ARCHIVEDEF0',date:q.date,...(loc.point?{coordinatePoint:true as const}:{})};
  else{
    if(values.some(v=>typeof v!=='number'||!Number.isFinite(v)))throw Error('archive incomplete values');
    value=model==='default'
      ?{station:'ARCHIVEDEF0',name:name+' Open-Meteo archive best-match series grid point (not a station)',date:q.date,latitude:d.latitude,longitude:d.longitude,tempMaxC:values[0],tempMinC:values[1],precipitationMm:values[2],tracePrecipitation:false,...(condition?{condition}:{}),attributes:{model:'archive best-match series: reanalysis for older days, model analysis for recent days',...(geo?{resolved_place:name}:{}),...(geo?.ambiguity?{place_ambiguity:geo.ambiguity}:{})},reportingPeriod:'place-local calendar day',method:'open_meteo_archive_default',utcOffsetSeconds:d.utc_offset_seconds}
      :{station:'BESTMATCH00',name:name+' Open-Meteo best_match model analysis (not a station)',date:q.date,latitude:d.latitude,longitude:d.longitude,tempMaxC:values[0],tempMinC:values[1],precipitationMm:values[2],tracePrecipitation:false,...(condition?{condition}:{}),attributes:{model:'best_match',substituted_for:'the default archive read returned no record for this day',...(geo?{resolved_place:name}:{}),...(geo?.ambiguity?{place_ambiguity:geo.ambiguity}:{})},reportingPeriod:'UTC calendar day',method:'open_meteo_best_match',utcOffsetSeconds:primary.d.utc_offset_seconds};
  }
  return{identity:weatherIdentity(q),sourceUrl:url,rawBody:JSON.stringify({source_raw_body:raw,...(model==='best_match'?{default_attempt_raw_body:primary.raw}:{}),requested_coordinates:c,...(geo?{geocoder_url:geo.url,geocoder_raw_body:geo.raw,geocoder_pick:geo.pick,...(geo.requested!==undefined?{requested_location:geo.requested,matched_country:geo.matchedCountry??null}:{})}:{}),location_binding:binding,method:model==='default'?'Open-Meteo archive best-match series (reanalysis for older days, model analysis for recent days), place-local calendar day, not a measured station record':'Open-Meteo best_match model set read explicitly at the UTC day, substituted because the default archive read returned no record for this day; not a measured station record',source_docs:'https://open-meteo.com/en/docs/historical-weather-api'}),observedAt:fetchedAt,fetchedAt,value};
}
export const openMeteoArchive:ObservationSource<PastWeatherQuery,DailyArchiveResult>={
 name:'Open-Meteo archive daily best-match series',
 approval:{termsUrl:'https://open-meteo.com/en/terms',checkedAt:'2026-11-26',commercialUse:false,redistribution:false,ownerRiskAcceptance:{sourceReference:'owner-approved-source-policy',scope:'testnet-hackathon',acceptedAt:'2026-11-26'}},
 async read(q,signal){return readArchiveAt(q,signal,await resolveArchiveLocation(q,signal));}
};

/** One Open-Meteo forecast read for a single day, with the same identity and unit checks the archive read makes.
 * The response is a forecast for that day; nothing here may be labelled an observation. */
export async function readForecastDay(q: PastWeatherQuery, signal: AbortSignal, loc: ArchiveLocation) {
  const { name, c, geo, binding } = loc;
  const params: Record<string, string> = { latitude: String(c.latitude), longitude: String(c.longitude), start_date: q.date, end_date: q.date, daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code', timezone: 'auto', temperature_unit: 'celsius', precipitation_unit: 'mm' };
  const url = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams(params);
  const raw = await weatherSourceBody(url, signal), d = JSON.parse(raw), daily = d.daily;
  if (d.error || typeof d.timezone !== 'string' || !d.timezone || !Number.isFinite(d.utc_offset_seconds) || typeof d.latitude !== 'number' || typeof d.longitude !== 'number' || !Number.isFinite(d.latitude) || !Number.isFinite(d.longitude) || Math.abs(d.latitude - c.latitude) > .3 || Math.abs(d.longitude - c.longitude) > .3 || d.daily_units?.time !== 'iso8601' || d.daily_units?.temperature_2m_max !== '°C' || d.daily_units?.temperature_2m_min !== '°C' || d.daily_units?.precipitation_sum !== 'mm' || !Array.isArray(daily?.time) || daily.time.length !== 1 || daily.time[0] !== q.date) throw Error('forecast identity or units mismatch');
  const values = ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'].map((k) => { if (!Array.isArray(daily[k]) || daily[k].length !== 1) throw Error('forecast day shape'); return daily[k][0]; });
  const fetchedAt = new Date().toISOString();
  const value: DailyArchiveResult = { station: 'FORECAST000', name: name + ' Open-Meteo forecast grid point (not a station)', date: q.date, latitude: d.latitude, longitude: d.longitude, tempMaxC: values[0], tempMinC: values[1], precipitationMm: values[2], tracePrecipitation: false, ...(dayCondition(d) ? { condition: dayCondition(d) } : {}), attributes: { model: 'forecast', ...(geo ? { resolved_place: name } : {}), ...(geo?.ambiguity ? { place_ambiguity: geo.ambiguity } : {}) }, reportingPeriod: 'place-local calendar day (forecast)', method: 'open_meteo_forecast_daily', utcOffsetSeconds: d.utc_offset_seconds };
  return { identity: weatherIdentity(q), sourceUrl: url, rawBody: JSON.stringify({ source_raw_body: raw, requested_coordinates: c, ...(geo ? { geocoder_url: geo.url, geocoder_raw_body: geo.raw, geocoder_pick: geo.pick } : {}), location_binding: binding, method: 'Open-Meteo forecast for a single future day, place-local calendar day; a forecast, never an observation' }), observedAt: fetchedAt, fetchedAt, value };
}
export const openMeteoForecastDay: ObservationSource<PastWeatherQuery, DailyArchiveResult> = {
  name: 'Open-Meteo forecast daily (future days only)',
  approval: { termsUrl: 'https://open-meteo.com/en/terms', checkedAt: '2026-12-15', commercialUse: false, redistribution: false, ownerRiskAcceptance: { sourceReference: 'owner-approved-source-policy', scope: 'testnet-hackathon', acceptedAt: '2026-11-26' } },
  async read(q, signal) {
    // A day the archive owns is never read from here: this source exists only for days the archive cannot serve.
    if (!withinForecastWindow(q.date)) return { identity: weatherIdentity(q), sourceUrl: 'local:not-in-forecast-window', rawBody: JSON.stringify({ reason: 'date is not inside the forecast window; this source did not read it' }), observedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), value: { noRecord: true, station: 'FORECAST000', date: q.date } };
    return readForecastDay(q, signal, await resolveArchiveLocation(q, signal));
  },
};
