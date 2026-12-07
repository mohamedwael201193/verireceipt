import { upstreamUnavailable } from '../core/errors';
import { readPublicBody, PublicBodyCache, retryAfterBucket, limitScope } from '../core/publicSource';
export const STORM_HEURISTIC='VeriReceipt heuristic, not an official warning or contract formula. Each of peak gust (km/h) and maximum rolling 24-hour forecast precipitation (mm; windows shorter than 24h use that shorter window) maps to a 0-1 score, and the forecast score is the larger of the two. Gust: below 60 the score is 0.35*gust/60 (0 at 0, LOW); 60 gives 0.5 (MODERATE); 60 to 90 rises linearly to 0.75 (HIGH); 90 to 120 rises linearly to 1 (SEVERE); 120 and above is 1. Rain: below 25 the score is 0.35*rain/25 (LOW); 25 gives 0.5; 25 to 50 rises linearly to 0.75; 50 to 100 rises linearly to 1; 100 and above is 1. Scores are rounded to 4 decimals. Level: LOW below 0.375, MODERATE from 0.375, HIGH from 0.625, SEVERE from 0.875, so the old thresholds gust >=60/90/120 km/h or rain >=25/50/100 mm still give at least MODERATE/HIGH/SEVERE, and levels between the floors now sit higher than the old steps did (for example gust 75 is HIGH and gust 105 is SEVERE). Final score is the maximum of the forecast score and the available NWS alert score (Extreme 1, Severe 0.75, Moderate 0.5, Minor and Unknown 0.25).';
/** Piecewise-linear score from a measurement and its MODERATE/HIGH/SEVERE floors (x1,x2,x3). Below x1 it is a LOW-range ramp capped under 0.35. */
export function stormComponentScore(x:number,x1:number,x2:number,x3:number):number {
 if(!(x>0))return 0;
 if(x<x1)return 0.35*x/x1;
 if(x>=x3)return 1;
 if(x<x2)return 0.5+0.25*(x-x1)/(x2-x1);
 return 0.75+0.25*(x-x2)/(x3-x2);
}
export function stormForecastScore(peakGust:number,max24:number):number {
 return Number(Math.max(stormComponentScore(peakGust,60,90,120),stormComponentScore(max24,25,50,100)).toFixed(4));
}
export function forecastWindow(now:number,hours:number):{start:number;end:number} {
 const start=Math.ceil(now/3600000)*3600000;return {start,end:start+hours*3600000};
}
export function stormForecastUrl(lat:number,lon:number,start:number,end:number):string {
 const hour=(n:number)=>new Date(n).toISOString().slice(0,16);
 const q=new URLSearchParams({latitude:String(lat),longitude:String(lon),hourly:'wind_gusts_10m,precipitation',timezone:'GMT',timeformat:'unixtime',wind_speed_unit:'kmh',precipitation_unit:'mm',start_hour:hour(start+3600000),end_hour:hour(end)});
 return 'https://api.open-meteo.com/v1/forecast?'+q;
}
export interface StormForecast {peakGust:number;precipitation:number;max24hPrecipitation:number;score:number;grid:{latitude:number;longitude:number}}
export function parseStormForecast(raw:string,start:number,end:number):StormForecast {
 const j=JSON.parse(raw);const times=j.hourly?.time,gusts=j.hourly?.wind_gusts_10m,rain=j.hourly?.precipitation;
 const n=(end-start)/3600000;
 if(!Number.isInteger(n)||n<1||n>240||j.utc_offset_seconds!==0||j.hourly_units?.time!=='unixtime'||j.hourly_units?.wind_gusts_10m!=='km/h'||j.hourly_units?.precipitation!=='mm'||!Number.isFinite(j.latitude)||!Number.isFinite(j.longitude)||Math.abs(j.latitude)>90||Math.abs(j.longitude)>180)throw new Error('invalid forecast metadata/window');
 if(![times,gusts,rain].every(a=>Array.isArray(a)&&a.length===n))throw new Error('incomplete forecast arrays');
 for(let i=0;i<n;i++){
  if(times[i]!==start/1000+(i+1)*3600||typeof gusts[i]!=='number'||!Number.isFinite(gusts[i])||gusts[i]<0||gusts[i]>500||typeof rain[i]!=='number'||!Number.isFinite(rain[i])||rain[i]<0||rain[i]>5000)throw new Error('invalid forecast interval/value');
 }
 const total=rain.reduce((s:number,v:number)=>s+v,0);if(total>5000)throw new Error('forecast precipitation outside contract range');
 let max24=0,rolling=0;for(let i=0;i<n;i++){rolling+=rain[i];if(i>=24)rolling-=rain[i-24];max24=Math.max(max24,rolling);}
 const peak=Math.max(...gusts);const score=stormForecastScore(peak,max24);
 return {peakGust:peak,precipitation:Number(total.toFixed(6)),max24hPrecipitation:Number(max24.toFixed(6)),score,grid:{latitude:j.latitude,longitude:j.longitude}};
}
export const FORECAST_DAILY_BUDGET=2000;
let cache=new PublicBodyCache(500,600000,()=>Date.now()),starts:number[]=[],backoffUntil=0;
export function resetStormForecastForTests():void{cache=new PublicBodyCache(500,600000,()=>Date.now());starts=[];backoffUntil=0;}
export function stormBudgetCountsForTests():{day:number;hour:number;minute:number}{const now=Date.now();return {day:starts.filter(t=>t>now-86400000).length,hour:starts.filter(t=>t>now-3600000).length,minute:starts.filter(t=>t>now-60000).length};}
export type StormRefusal='backoff'|'budget_day'|'budget_hour'|'budget_minute';
export type StormAdmission='admitted'|StormRefusal;
// Same admit/deny decisions as before; the label only says which check refused.
function admitRead():StormAdmission {
 const now=Date.now();starts=starts.filter(t=>t>now-86400000);
 // Check every window before recording the single actual read start.
 if(now<backoffUntil)return 'backoff';
 if(starts.length>=FORECAST_DAILY_BUDGET)return 'budget_day';
 if(starts.filter(t=>t>now-3600000).length>=300)return 'budget_hour';
 if(starts.filter(t=>t>now-60000).length>=30)return 'budget_minute';
 starts.push(now);return 'admitted';
}
export function stormCacheKey(url:string):string{const u=new URL(url);for(const k of ['latitude','longitude'])u.searchParams.set(k,Number(u.searchParams.get(k)).toFixed(2));return u.toString();}
export async function readStormForecast(url:string){
 try{return await cache.get(stormCacheKey(url),async()=>{
  const admission=admitRead();
  if(admission!=='admitted')throw Object.assign(new Error('forecast backoff or budget exhausted'),{stormRefusal:admission});
  let timer:ReturnType<typeof setTimeout>;
  try{return await Promise.race([readPublicBody(url,256000,4000),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('forecast deadline')),4100);})]).finally(()=>clearTimeout(timer!));}
  catch(e){if(e instanceof Error){const m=/public source returned HTTP (403|429)$/.exec(e.message);if(m){backoffUntil=Date.now()+3600000;console.info(JSON.stringify(m[1]==='429'?{event:'storm_backoff_set',cause:'http_429',retry_after:retryAfterBucket(e)??'absent',limit_scope:limitScope(e)??'other'}:{event:'storm_backoff_set',cause:'http_403'}));}}throw e;}
 });}catch(cause){throw Object.assign(upstreamUnavailable('STORM_FORECAST_UNAVAILABLE','forecast unavailable, over budget or in temporary throttle backoff'),{stormCause:cause,...((cause as {stormRefusal?:StormRefusal}|null)?.stormRefusal!==undefined?{stormRefusal:(cause as {stormRefusal:StormRefusal}).stormRefusal}:{})});}
}
