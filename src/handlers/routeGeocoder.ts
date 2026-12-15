import {unprocessable,upstreamUnavailable} from '../core/errors';
import {foldPlace} from '../core/placeFold';
import {qualifierMatches} from './openMeteoArchive';
import {readPublicBody,publicSourceFailure,PublicBodyCache,StartBudget} from '../core/publicSource';
import {nominatimNextStartMs,resetNominatimStartForTests,setNominatimNextStart} from './nominatimPolicy';
export interface RankedLocation {latitude:number;longitude:number;label:string;count:number;rank:1;provider:string;/** Set only for a qualified "City, Country" hit: the provider's own 1-based row position and the qualifier that decided it. */qualified?:{providerRank:number;qualifier:string;head:string}}
export function parseRankedLocation(raw:string,provider:'Open-Meteo'|'Photon'):RankedLocation|null {
 const j=JSON.parse(raw);const rows=provider==='Open-Meteo'?(j.results===undefined&&!j.error?[]:j.results):j.features;
 if(!Array.isArray(rows))throw new Error('malformed geocoder response');if(!rows.length)return null;
 const h=rows[0];const lat=provider==='Open-Meteo'?h.latitude:Number(h.geometry?.coordinates?.[1]);const lon=provider==='Open-Meteo'?h.longitude:Number(h.geometry?.coordinates?.[0]);
 const label=provider==='Open-Meteo'?[h.name,h.admin1,h.country].filter(Boolean).join(', '):[h.properties?.name,h.properties?.housenumber,h.properties?.street,h.properties?.city,h.properties?.state,h.properties?.country].filter(Boolean).join(', ');
 if(typeof lat!=='number'||typeof lon!=='number'||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180||!label|| (provider==='Photon'&&(h.geometry?.type!=='Point'||!Array.isArray(h.geometry.coordinates)||h.geometry.coordinates.some((x:unknown)=>typeof x!=='number'))))throw new Error('invalid top geocoder result');
 return {latitude:lat,longitude:lon,label,count:rows.length,rank:1,provider};
}
export interface RouteCandidate {latitude:number;longitude:number;label:string;rank:number;provider:string;/** Set only on the street geocoder's own rank-1 row when the city index held nothing but small places for this name: the prominence evidence the pair chooser prefers. */prominent?:true;/** The population the provider itself published for this row, where it publishes one. Absent is absent: it is never filled in from anywhere else. */population?:number;/** The provider's own feature class and country for this row, where it publishes them. A country is not a city: it is excluded by class before any population is consulted. */feature?:string;country?:string}
/** A city-index row with fewer people than this is a small place. When every row a name returns is small, the name most
 * likely belongs to a feature the city index does not hold (a park, a square, a monument), so the street geocoder's own
 * rank-1 row is the better evidence of what the name means. The number is a policy threshold, not a place. */
export const LANDMARK_POPULATION_MAX=100000;
/** Photon's own row categories that mean "a populated place". A row that is one of these is never treated as the
 * prominent landmark a small-place name stands for: Highland Park is a real town in Illinois, not a park. */
const POPULATED_PLACE_TYPES=new Set(['city','county','state','country','district']);
const POPULATED_PLACE_VALUES=new Set(['city','town','village','hamlet','suburb','neighbourhood','quarter','borough','isolated_dwelling','locality']);
/** True when the street geocoder's first row for this name is itself a populated place, read from its own type and OSM tags. */
export function streetRowIsPopulatedPlace(raw:string):boolean{
 const p=JSON.parse(raw)?.features?.[0]?.properties;
 if(!p||typeof p!=='object')return false;
 if(POPULATED_PLACE_TYPES.has(String(p.type)))return true;
 return p.osm_key==='place'&&POPULATED_PLACE_VALUES.has(String(p.osm_value));
}
/** True when the city geocoder returned at least two rows for this name and every one of them is a small populated place. */
export function cityRowsAreSmallPlaces(raw:string):boolean{
 const rows=JSON.parse(raw)?.results;
 if(!Array.isArray(rows)||rows.length<2)return false;
 return rows.slice(0,5).every((r:any)=>(typeof r?.feature_code!=='string'||/^PPL/.test(r.feature_code))&&(typeof r?.population!=='number'||r.population<LANDMARK_POPULATION_MAX));
}
/** Up to the first 5 rows the provider already returned, in provider order, each validated exactly like rank 1
 * Rank is the provider's own position. No extra call. The candidates deliberately include non-city Open-Meteo rows (parks, mountains,
 * monuments): the closest-pair chooser picks by distance, and those are real places. Rank-1 selection (resolveEndpoint) still applies isCityRow. */
/** The population the city index published for this row, where it published one. Absent is absent: it is never filled in from anywhere else, and the street geocoder publishes none. */
const publishedPopulation=(provider:'Open-Meteo'|'Photon',r:any):{population?:number;feature?:string;country?:string}=>{
 const base=provider==='Open-Meteo'
  ?{...(typeof r?.feature_code==='string'?{feature:r.feature_code}:{}),...(typeof r?.country_code==='string'?{country:r.country_code}:{})}
  :{...(typeof r?.properties?.osm_value==='string'?{feature:r.properties.osm_value}:{}),...(typeof r?.properties?.countrycode==='string'?{country:r.properties.countrycode}:{})};
 return provider==='Open-Meteo'&&typeof r?.population==='number'&&Number.isFinite(r.population)&&r.population>0?{...base,population:r.population}:base;
};
export function rankedCandidates(raw:string,provider:'Open-Meteo'|'Photon',max:number=5):RouteCandidate[]{
 const j=JSON.parse(raw);const rows=provider==='Open-Meteo'?j.results:j.features;if(!Array.isArray(rows))return [];
 const out:RouteCandidate[]=[];
 for(let i=0;i<Math.min(max,rows.length);i++){
  try{const h=parseRankedLocation(JSON.stringify(provider==='Open-Meteo'?{results:[rows[i]]}:{features:[rows[i]]}),provider);
   if(h)out.push({latitude:h.latitude,longitude:h.longitude,label:h.label,rank:i+1,provider,...publishedPopulation(provider,rows[i])});}catch{/* an invalid row is not a candidate */}
 }
 return out;
}
/** Street-geocoder fallback (OpenStreetMap Nominatim, search, jsonv2): a root array of places with string lat/lon and a display_name. Same validation as the other providers: finite coordinates in range and a label, or the row is invalid. */
function nominatimRow(h:any,rank:number):RouteCandidate|null{
 const lat=typeof h?.lat==='string'?Number(h.lat):NaN,lon=typeof h?.lon==='string'?Number(h.lon):NaN;const label=typeof h?.display_name==='string'?h.display_name.trim():'';
 if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180||!label)return null;
 return {latitude:lat,longitude:lon,label,rank,provider:'Nominatim'};
}
export function parseNominatim(raw:string):RankedLocation|null{
 const rows=JSON.parse(raw);if(!Array.isArray(rows))throw new Error('malformed geocoder response');if(!rows.length)return null;
 const c=nominatimRow(rows[0],1);if(!c)throw new Error('malformed geocoder response');
 return {latitude:c.latitude,longitude:c.longitude,label:c.label,count:rows.length,rank:1,provider:'Nominatim'};
}
export function nominatimCandidates(raw:string,max:number=5):RouteCandidate[]{
 const rows=JSON.parse(raw);if(!Array.isArray(rows))return [];const out:RouteCandidate[]=[];
 for(let i=0;i<Math.min(max,rows.length);i++){const c=nominatimRow(rows[i],i+1);if(c)out.push(c);}
 return out;
}
/** Candidates from every geocoder body already fetched for this one query (Open-Meteo first, then Photon when it was asked), each
 * provider's first 5 rows, de-duplicated by label and coordinates. A candidate keeps its own provider and rank. */
export function allCandidates(fetched:{provider:'Open-Meteo'|'Photon';raw:string}[]):RouteCandidate[]{
 const seen=new Set<string>(),out:RouteCandidate[]=[];
 for(const f of fetched)for(const c of rankedCandidates(f.raw,f.provider)){const k=c.label+'|'+c.latitude+'|'+c.longitude;if(!seen.has(k)){seen.add(k);out.push(c);}}
 return out;
}
/** True for a populated place or administrative division (GeoNames PPL*, ADM*). A missing feature code is not accepted. */
export const isCityRow=(r:any):boolean=>typeof r?.feature_code==='string'&&/^(PPL|ADM)/.test(r.feature_code);
/** Time one request may spend waiting in and reading from the geocoder queue. The route read after it
 * keeps its own 6 s limit. The validator's own timeout is not published; this is a conservative
 * share of a 9 s request, leaving 1.5 s for the route read. Reads stay 1.1 s apart whatever it is. */
export const ROUTE_GEOCODE_BUDGET_MS=7500;
/** Per-provider read timeout. Photon is a street geocoder that often needs longer than the city geocoder. */
const READ_TIMEOUT_MS:Record<'Photon'|'Open-Meteo'|'Nominatim',number>={'Open-Meteo':1200,Photon:2500,Nominatim:2500};
/** Photon is the last resort for a place Open-Meteo does not know, and it is often slow: it may use whatever the request budget still allows, up to this long (never below its base timeout, never past the geocode deadline). */
export const PHOTON_EXTENDED_READ_MS=4000;
/** A fresh instance pays DNS and TLS on its first outbound read, so that one read gets at least this much room. It is a
 * floor, never a ceiling: a host whose own timeout is already longer keeps it, and the request deadline still caps it. */
export const COLD_START_READ_MS=2500;
const coldSeen:Record<'Photon'|'Open-Meteo'|'Nominatim',boolean>={'Open-Meteo':false,Photon:false,Nominatim:false};
const isColdRead=(provider:'Photon'|'Open-Meteo'|'Nominatim')=>!coldSeen[provider];
/** Test hook: treat every host as cold again, so the first-read allowance can be exercised. */
export function markProvidersColdForTests():void{for(const p of ['Open-Meteo','Photon','Nominatim'] as const)coldSeen[p]=false;}
const readTimeoutMs=(provider:'Photon'|'Open-Meteo'|'Nominatim',deadlineAt:number)=>{
 const base=provider==='Photon'?Math.min(PHOTON_EXTENDED_READ_MS,Math.max(READ_TIMEOUT_MS.Photon,deadlineAt-Date.now()-100)):READ_TIMEOUT_MS[provider];
 if(!isColdRead(provider))return base;
 return Math.max(base,Math.min(COLD_START_READ_MS,deadlineAt-Date.now()-100));
};
/** Closed label for why a fetch failed before any HTTP answer (a fetch-level TypeError carries the system error as its cause). Never the message, host or address. */
export const TRANSPORT_CAUSES=['dns','refused','reset','connect_timeout','tls','unreachable','other'] as const;
export type TransportCause=typeof TRANSPORT_CAUSES[number];
export function transportCause(e:unknown):TransportCause|null{
 if(!(e instanceof TypeError))return null;
 const c=(e as {cause?:unknown}).cause;const code=c!==null&&typeof c==='object'&&typeof (c as {code?:unknown}).code==='string'?(c as {code:string}).code:'';
 if(/^(ENOTFOUND|EAI_AGAIN|EAI_NODATA|EAI_FAIL)$/.test(code))return 'dns';
 if(code==='ECONNREFUSED')return 'refused';
 if(/^(ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED)$/.test(code))return 'reset';
 if(/^(UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT)$/.test(code))return 'connect_timeout';
 if(/^(ENETUNREACH|EHOSTUNREACH)$/.test(code))return 'unreachable';
 if(/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(code))return 'tls';
 return 'other';
}
class GeocoderBusy extends Error{constructor(readonly waitMs=0){super('geocoder queue would exceed the response budget');}}
let cache=new PublicBodyCache(1000,86400000),budget=new StartBudget(100,86400000),nextStart:Record<'Photon'|'Open-Meteo'|'Nominatim',number>={'Open-Meteo':0,Photon:0,Nominatim:0},haltedUntil:Record<'Photon'|'Open-Meteo'|'Nominatim',number>={Photon:0,'Open-Meteo':0,Nominatim:0};
/** Nominatim's start slot is not this module's: the host is shared with the Route ETA centroid search and the
 * weather forecast's reverse lookup, and the policy it asks for is one request a second per application. So
 * this module reads and writes that host's slot in the process-wide clock in nominatimPolicy.ts, and the
 * record above keeps the other two providers. */
const startSlotOf=(provider:'Photon'|'Open-Meteo'|'Nominatim'):number=>provider==='Nominatim'?nominatimNextStartMs():nextStart[provider];
const reserveStartSlot=(provider:'Photon'|'Open-Meteo'|'Nominatim',at:number):void=>{if(provider==='Nominatim')setNominatimNextStart(at);else nextStart[provider]=at;};
/** A failed Photon read stops further Photon reads for this long (a timeout: a short pause, so a slow read does not turn the next requests into instant refusals). Open-Meteo halts for the same time only on an explicit
 * refusal (HTTP 403 or 429), never on a timeout or 5xx. Each halt is per provider, so a Photon outage never stops
 * Open-Meteo city pairs. No retry, no bypass. */
export const PROVIDER_HALT_MS=300000;
/** A Photon timeout or other non-refusal failure halts Photon only this long (a refusal, HTTP 403 or 429, keeps PROVIDER_HALT_MS). */
export const PHOTON_TIMEOUT_HALT_MS=2000;
export function resetRouteGeocoderForTests():void {cache=new PublicBodyCache(1000,86400000);budget=new StartBudget(100,86400000);nextStart={'Open-Meteo':0,Photon:0,Nominatim:0};haltedUntil={Photon:0,'Open-Meteo':0,Nominatim:0};resetNominatimStartForTests();
 // Every host starts warm here: a test that wants the first-read allowance asks for it with markProvidersColdForTests.
 for(const p of ['Open-Meteo','Photon','Nominatim'] as const)coldSeen[p]=true;}
/** The one wording for a request whose reads could not be given a start slot inside its budget. */
const GEOCODER_BUSY_MESSAGE='route geocoder queue is full for this request: reads are kept 1.1 s apart and the wait would exceed the response budget; nothing was guessed, retry shortly';
const isRefusal=(e:unknown)=>['http_403','http_429'].includes(publicSourceFailure(e));
/** How long a failed read halts its provider, by cause. Open-Meteo halts only on an explicit refusal. */
const haltMs=(provider:'Photon'|'Open-Meteo'|'Nominatim',e:unknown)=>isRefusal(e)?PROVIDER_HALT_MS:provider==='Photon'?PHOTON_TIMEOUT_HALT_MS:0;
export type PhotonHaltReason='http_429'|'http_403'|'timeout'|'other';
/** Closed cause label for a failed Photon read. Never the error text. */
export function photonHaltReason(e:unknown):PhotonHaltReason{
 const f=publicSourceFailure(e);if(f==='http_429'||f==='http_403')return f;
 if(f==='timeout'||(e instanceof Error&&e.message==='geocoder deadline'))return 'timeout';return 'other';
}
/** Closed bucket for a wait or a remaining budget: a refused read stays explainable without logging a value, a host or a query. */
const msBucket=(ms:number):'none'|'lt_1s'|'1_2s'|'2_4s'|'4_8s'|'gt_8s'=>ms<=0?'none':ms<1000?'lt_1s':ms<2000?'1_2s':ms<4000?'2_4s':ms<8000?'4_8s':'gt_8s';
const providerOf=(url:string):'Photon'|'Open-Meteo'|'Nominatim'=>{const h=new URL(url).hostname;return h==='photon.komoot.io'?'Photon':h==='nominatim.openstreetmap.org'?'Nominatim':'Open-Meteo';};
async function read(url:string,deadlineAt:number) {
 return cache.get(url,async()=>{
  const provider=providerOf(url);const isHalted=()=>Date.now()<haltedUntil[provider];
  if(isHalted())throw new Error('geocoder reads halted');
  // Queue: each read reserves its host's next 1.1 s start slot. It waits for it only if the read can finish inside this request's budget.
  // Pacing is per host: no host is read more than once per 1.1 s, which is what every provider's policy actually asks for, and a read
  // on one host never waits behind a slot reserved for another. The hosts are paced independently and never share a slot.
  const wait=Math.max(0,startSlotOf(provider)-Date.now());
  // Admit against the timeout this read will actually use, so admission and the read agree. A host's first read never
  // waits on a slot, so this only matters for a cold read that would otherwise be refused as busy; it is a consistency
  // choice, not a separately observable one.
  const rt=readTimeoutMs(provider,deadlineAt);
  if(wait+rt>deadlineAt-Date.now()){
   try{console.warn(JSON.stringify({event:'route_geocode_queue_refused',provider,wait_ms_bucket:msBucket(wait),remaining_ms_bucket:msBucket(deadlineAt-Date.now())}));}catch{/* never throws */}
   throw new GeocoderBusy(wait);
  }
  if(!budget.take())throw new Error('geocoder conservative budget exhausted');
  reserveStartSlot(provider,Date.now()+wait+1100);
  if(wait)await new Promise(r=>setTimeout(r,wait));if(isHalted())throw new Error('geocoder reads halted');
  let timer:ReturnType<typeof setTimeout>;const startedAt=Date.now();
  try{const body=await Promise.race([readPublicBody(url,1000000,rt),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('geocoder deadline')),rt);})]).finally(()=>clearTimeout(timer!));
   // The host is warm only once a read has come back: a connect that never completed (the incident's 1200 ms abort) leaves
   // the next read just as cold, and the call after it took 2193 ms. The tradeoff is deliberate: a host that keeps failing
   // stays cold, so every request pays up to 2500 ms on it until one read answers, still bounded by that request's budget.
   coldSeen[provider]=true;return body;}catch(e){console.warn(JSON.stringify({event:'route_geocoder_read_failed',provider,error:e instanceof Error?e.name:'non-error',timeout:e instanceof Error&&/deadline|timeout|abort/i.test(e.message+e.name),elapsed_ms:Date.now()-startedAt,halts_provider_ms:haltMs(provider,e),...(provider==='Photon'?{photon_halt_reason:photonHaltReason(e)}:{}),...(transportCause(e)?{transport_cause:transportCause(e)}:{})}));if(haltMs(provider,e)>0)haltedUntil[provider]=Date.now()+haltMs(provider,e);throw e;}
 });
}
export type GeocodeOutcome='hit'|'no_result'|'not_city'|'http_429'|'http_403'|'timeout'|'halted'|'budget'|'busy'|'parse'|'other'|'not_asked';
/** Reduce a read or parse failure to the closed outcome set. Never the error text. */
export function geocodeFailureOutcome(e:unknown,parsing:boolean):GeocodeOutcome{
 if(e instanceof GeocoderBusy)return 'busy';
 if(parsing)return 'parse';
 const m=e instanceof Error?e.message:'';
 if(m==='geocoder reads halted')return 'halted';
 if(m==='geocoder conservative budget exhausted')return 'budget';
 const f=publicSourceFailure(e);
 if(f==='http_429'||f==='http_403'||f==='timeout')return f;
 if(m==='geocoder deadline')return 'timeout';
 return 'other';
}
function logGeocodeOutcome(outcomes:Record<'Open-Meteo'|'Photon',GeocodeOutcome>,which:string,qualifierMatched?:boolean):void{
 try{console.info(JSON.stringify({event:'route_geocode_outcome',open_meteo:outcomes['Open-Meteo'],photon:outcomes.Photon,origin_or_dest:which==='origin'||which==='destination'?which:'unknown',...(qualifierMatched===undefined?{}:{qualifier_matched:qualifierMatched})}));}catch{/* never throws */}
}
/** Called only from the street geocoder's failure path (never when it answered, even with no result): one read of the second street geocoder inside the same budget. No answer is a null, never a guess; the caller then keeps its existing 502. A fallback refused because its own 1.1 s start slot would not fit this request's remaining budget returns 'busy', so the caller says the queue is full instead of blaming the geocoder. */
async function tryNominatim(query:string,deadlineAt:number,which:string,photon:GeocodeOutcome):Promise<{hit:RankedLocation;candidates:RouteCandidate[];captures:{url:string;body:string;fetched_at:string}[]}|'busy'|null>{
 const url=`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=jsonv2&limit=10`;let outcome:GeocodeOutcome='other',parsing=false;
 const log=()=>{try{console.info(JSON.stringify({event:'route_geocode_fallback',provider:'Nominatim',photon,nominatim:outcome,origin_or_dest:which==='origin'||which==='destination'?which:'unknown'}));}catch{/* never throws */}};
 try{
  const body=await read(url,deadlineAt);parsing=true;const hit=parseNominatim(body.raw);parsing=false;
  if(!hit){outcome='no_result';log();return null;}
  outcome='hit';log();return {hit,candidates:nominatimCandidates(body.raw),captures:[{url,body:body.raw,fetched_at:body.fetchedAt}]};
 }catch(e){outcome=geocodeFailureOutcome(e,parsing);log();return e instanceof GeocoderBusy&&e.waitMs>0?'busy':null;}
}
/** A place name is sent as one space between words: runs of whitespace carry no meaning to a geocoder and would only split one place across two cache entries and two queue slots. The class is the Unicode one, so a non-breaking space becomes an ordinary space too. Nothing else in the text is rewritten. */
const normalizePlaceQuery=(query:string):string=>query.replace(/\s+/g,' ').trim();
/** A place name folded for comparison: case, accents and spacing, nothing else. "Kerman" and "Kermān" are two encodings
 * of one name, and a comparison that calls them different places is wrong about the place rather than strict. */
/** The route path's name fold. It DELEGATES to the shared foldPlace rather than keeping a second copy: the two used to
 *  disagree (this one had no stroked-letter map and no punctuation sweep, so "Bodø" folded to "bodø" here and "bodo"
 *  there, and "St. Louis" to "st. louis" against "st louis"), which meant a route ask could not match a place a weather
 *  ask matched. */
export const foldPlaceName=(s:string):string=>foldPlace(s);
export async function resolveRoutePlace(rawQuery:string,deadlineAt:number=Date.now()+ROUTE_GEOCODE_BUDGET_MS,which?:'origin'|'destination'):Promise<{hit:RankedLocation;candidates:RouteCandidate[];captures:{url:string;body:string;fetched_at:string}[]}> {
 const query=normalizePlaceQuery(rawQuery);
 const captures:{url:string;body:string;fetched_at:string}[]=[];const fetched:{provider:'Open-Meteo'|'Photon';raw:string}[]=[];
 const outcomes:Record<'Open-Meteo'|'Photon',GeocodeOutcome>={'Open-Meteo':'not_asked',Photon:'not_asked'};let qualifierMatched:boolean|undefined;
 for(const provider of ['Open-Meteo','Photon'] as const){
  const url=provider==='Open-Meteo'?`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=10&language=en&format=json`:`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=10&lang=en`;
  let parsing=false;
  try{
   // "City, Country": Open-Meteo matches a bare place name, not the whole string. Search the part before the first comma and accept only
   // a populated place whose country, country code or admin1 equals the qualifier (the archive rule). No match keeps the whole-string read below.
   if(provider==='Open-Meteo'){
    const comma=query.indexOf(','),head=comma>0?query.slice(0,comma).trim():'',qualifier=comma>0?query.slice(comma+1).trim():'';
    if(head&&qualifier){
     const hurl=`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(head)}&count=10&language=en&format=json`;
     const hb=await read(hurl,deadlineAt);parsing=true;
     const rows:any[]=Array.isArray(JSON.parse(hb.raw)?.results)?JSON.parse(hb.raw).results:[];
     const matches=rows.map((r:any,i:number)=>({r,rank:i+1})).filter(m=>isCityRow(m.r)&&qualifierMatches(qualifier,m.r));
     parsing=false;qualifierMatched=matches.length>0;
     if(matches.length){
      // The hit is the provider's first matching row. Its count and rank are the provider's real ones (rows returned, row position).
      const one=(m:{r:any;rank:number})=>{const x=parseRankedLocation(JSON.stringify({results:[m.r]}),'Open-Meteo');return x?{x,rank:m.rank}:null;};
      const first=one(matches[0]);
      if(first){
       const cands:RouteCandidate[]=[];for(const m of matches.slice(0,5)){const y=one(m);if(y)cands.push({latitude:y.x.latitude,longitude:y.x.longitude,label:y.x.label,rank:y.rank,provider,...publishedPopulation(provider,m.r)});}
       const qhit:RankedLocation={...first.x,count:rows.length,qualified:{providerRank:first.rank,qualifier,head}};
       captures.push({url:hurl,body:hb.raw,fetched_at:hb.fetchedAt});outcomes[provider]='hit';logGeocodeOutcome(outcomes,which??'',true);return {hit:qhit,candidates:cands,captures};
      }
     }
    }
   }
   const body=await read(url,deadlineAt);captures.push({url,body:body.raw,fetched_at:body.fetchedAt});fetched.push({provider,raw:body.raw});parsing=true;const hit=parseRankedLocation(body.raw,provider);
   // An Open-Meteo rank 1 that is not a populated place or administrative division (a park, a mountain, a monument) is not a city: ask the street geocoder, never fall back to it.
   if(hit&&provider==='Open-Meteo'&&!isCityRow(JSON.parse(body.raw).results[0])){outcomes[provider]='not_city';continue;}
   if(hit){
    if(provider!=='Open-Meteo')return {hit,candidates:allCandidates(fetched),captures};
    const cityCandidates=allCandidates(fetched);
    // The name has several city rows and every one of them is a small place: the name probably belongs to a feature the
    // city index does not hold. Ask the street geocoder for the same name and mark its own rank-1 row as the prominent
    // one, so the pair chooser prefers it. A failed read changes nothing: the city rows stand and the answer says so.
    if(cityCandidates.length>=2&&cityRowsAreSmallPlaces(body.raw)){
     try{
      const photonUrl=`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=10&lang=en`;
      const pb=await read(photonUrl,deadlineAt);
      captures.push({url:photonUrl,body:pb.raw,fetched_at:pb.fetchedAt});fetched.push({provider:'Photon',raw:pb.raw});
      const street=allCandidates(fetched).filter(c=>c.provider==='Photon');
      // A body with no usable row is not a hit.
      outcomes.Photon=street.length?'hit':'no_result';
      // Only a row that is not itself a populated place is the landmark this name stands for. A town that
      // shares the name is a real place of its own, and proximity must keep deciding for it.
      const mark=street.length>0&&street[0].rank===1&&!streetRowIsPopulatedPlace(pb.raw);
      const marked=allCandidates(fetched).map(c=>mark&&c.provider==='Photon'&&c.rank===1?{...c,prominent:true as const}:c);
      // A body with no usable row is worth a line: it says the street geocoder was asked and gave nothing usable.
      if(!street.length)logGeocodeOutcome(outcomes,which??'',qualifierMatched);
      return {hit,candidates:marked,captures};
     }catch(e){outcomes.Photon=geocodeFailureOutcome(e,false);}
    }
    return {hit,candidates:cityCandidates,captures};
   }
   outcomes[provider]='no_result';}catch(e){outcomes[provider]=geocodeFailureOutcome(e,parsing);logGeocodeOutcome(outcomes,which??'',qualifierMatched);if(e instanceof GeocoderBusy)throw upstreamUnavailable('GEOCODER_BUSY',GEOCODER_BUSY_MESSAGE);if(provider==='Photon'){const alt=await tryNominatim(query,deadlineAt,which??'',outcomes.Photon);if(alt==='busy')throw upstreamUnavailable('GEOCODER_BUSY',GEOCODER_BUSY_MESSAGE);if(alt)return alt;}throw upstreamUnavailable('GEOCODER_UNREACHABLE','route geocoder unavailable or invalid; no retry, bypass or guessed location');}
 }
 logGeocodeOutcome(outcomes,which??'',qualifierMatched);
 throw unprocessable('PLACE_NOT_FOUND','neither city nor street geocoder returned a location; pass valid lat,lon');
}
export const ROUTE_GEOCODER_ATTRIBUTION='Geocoding: Open-Meteo / GeoNames (CC BY 4.0); street fallback Photon, then Nominatim, both serving OpenStreetMap contributors data under ODbL 1.0, https://www.openstreetmap.org/copyright and https://opendatacommons.org/licenses/odbl/1-0/.';
