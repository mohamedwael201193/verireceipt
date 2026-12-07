import {resetYahooTransportForTests} from './yahooTransport';
// Exact quote bodies only. The Yahoo 429 cooldown is held per observation key
// (quote:AAPL, search:microsoft, search:reported-shares:VOD.L), not per process: a
// rate limit taken on one asset must not turn an unrelated intent's answer into a
// hard failure. Honest limit: a 429 is normally IP-wide, so during a real limit each
// distinct key still makes its own request; the transport serialises them and spaces
// starts by 1s, and every key that is itself refused records its own cooldown. One
// extra request is the price of never fabricating a refusal for an asset that was
// never asked about.
const FRESH_MS=5*60_000,MAX_AGE_MS=15*60_000,MAX_ENTRIES=128,MAX_COOLDOWNS=512;
export interface EquityObservation {body:string;fetchedAt:string;staleReason?:string}
const cache=new Map<string,EquityObservation>();
const inFlight=new Map<string,Promise<EquityObservation>>();
const cooldowns=new Map<string,number>();
export function resetEquityCacheForTests():void{resetYahooTransportForTests();cache.clear();inFlight.clear();cooldowns.clear();}
export function assertYahooAllowed(key:string):void{
 const until=cooldowns.get(key)??0;
 // noRequest marks the errors thrown before any request leaves: a receipt that records whether we tried
 // must not claim a request the transport refused to make.
 if(Date.now()<until)throw Object.assign(new Error(`Yahoo HTTP429 cooldown on ${key}; no request made`),{status:429,noRequest:true});
}
export function noteYahooRateLimit(key:string,retryAfter:string|null):void{
 const delay=retryAfter&&/^\d+$/.test(retryAfter.trim())?Number(retryAfter)*1000:retryAfter?Date.parse(retryAfter)-Date.now():0;
 // Keys carry caller-supplied asset names, so the map is bounded. Expired keys go first; if
 // the map is still full, the key with the LEAST protection left goes. Failing open is
 // deliberate: a dropped cooldown may let that key be retried and take its own 429, which is
 // better than refusing a key that still has ten minutes of cooldown to run.
 if(cooldowns.size>=MAX_COOLDOWNS){const now=Date.now();for(const [k,until] of cooldowns)if(until<=now)cooldowns.delete(k);
  if(cooldowns.size>=MAX_COOLDOWNS){let victim='',soonest=Infinity;for(const [k,until] of cooldowns)if(until<soonest){soonest=until;victim=k;}cooldowns.delete(victim);}}
 cooldowns.set(key,Math.max(cooldowns.get(key)??0,Date.now()+Math.max(60_000,Number.isFinite(delay)?delay:0)));
}
// Internal observation key for reported ordinary shares. Structural, not a convention: every
// caller-supplied key is built by cachedEquityQuote/cachedYahooSearch as quote:<TICKER> or
// search:<trimmed-lowercased-name>, so no caller text can reach the internal: namespace and
// collide with this entry or with its cooldown.
export async function cachedReportedShares(ticker:string,load:(key:string)=>Promise<string>,validate:(body:string)=>void):Promise<EquityObservation>{
 return cachedYahooBody(`internal:reported-shares:${ticker.toUpperCase()}`,load,validate);
}
export async function cachedEquityQuote(ticker:string,load:(key:string)=>Promise<string>,validate:(body:string)=>void,policy?:{freshMs:number;maxAgeMs:number}):Promise<EquityObservation>{
 return cachedYahooBody(`quote:${ticker.toUpperCase().replace(".","-")}`,load,validate,policy);
}
export async function cachedYahooSearch(asset:string,load:(key:string)=>Promise<string>,validate:(body:string)=>void):Promise<EquityObservation>{
 return cachedYahooBody(`search:${asset.trim().toLowerCase().replace(/\s+/g," ")}`,load,validate);
}
async function cachedYahooBody(ticker:string,load:(key:string)=>Promise<string>,validate:(body:string)=>void,policy={freshMs:FRESH_MS,maxAgeMs:MAX_AGE_MS}):Promise<EquityObservation>{
 const prior=cache.get(ticker),age=prior?Date.now()-Date.parse(prior.fetchedAt):Infinity;
 if(prior&&age>=0&&age<policy.freshMs){validate(prior.body);return prior;}
 const pending=inFlight.get(ticker);if(pending){const result=await pending;validate(result.body);return result;}
 const work=(async()=>{
  let body:string;
  try{assertYahooAllowed(ticker);body=await load(ticker);}
  catch(e){
   const status=(e as {status?:number})?.status;
   if(prior&&!(e as any)?.localCapacity&&((e as any)?.timeout||status===429||status!==undefined&&status>=500&&status<=599)){
    validate(prior.body);const nowAge=Date.now()-Date.parse(prior.fetchedAt);
    if(nowAge>=0&&nowAge<policy.maxAgeMs)return{...prior,staleReason:(e as any)?.timeout?'Yahoo source timeout':status===429?'Yahoo HTTP429 or active cooldown':'Yahoo server failure'};
   }
   throw e;
  }
  validate(body); // Invalid success must not turn into a stale pass or poison cache.
  const observation={body,fetchedAt:new Date().toISOString()};
  if(cache.size>=MAX_ENTRIES)cache.delete(cache.keys().next().value!);
  cache.set(ticker,observation);return observation;
 })();inFlight.set(ticker,work);
 try{return await work;}finally{inFlight.delete(ticker);}
}
