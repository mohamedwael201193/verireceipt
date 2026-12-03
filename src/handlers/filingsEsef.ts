// REGULATORY_FILING_MONITOR fallback for companies SEC EDGAR does not know: the XBRL International ESEF filings index
// (filings.xbrl.org, keyless). Annual reports only. SEC-first behavior is untouched; this runs only after SEC found no match.
import {upstreamUnavailable,unprocessable} from '../core/errors';
import {foldBasic} from './filingsForms';

export const ESEF_HOST='filings.xbrl.org';
export const ESEF_TIMEOUT_MS=3000;
export const ESEF_BODY_CAP=1_000_000;
export const ESEF_SCOPE='XBRL International ESEF index; annual reports only; not all filings';
export interface EsefEntity{name:string;lei:string}
export interface EsefFiling{period_end:string;date_added:string;report_url:string;sha256:string}

function parseJson(body:string):any{try{return JSON.parse(body);}catch{return null;}}
/** Entities from an index response, or null when the body is not the expected JSON:API shape. */
export function parseEsefEntities(body:string):EsefEntity[]|null{
 const j=parseJson(body);if(!j||typeof j!=='object'||!Array.isArray(j.data))return null;
 const out:EsefEntity[]=[];
 for(const d of j.data){const a=d?.attributes;if(!a||typeof a.name!=='string'||typeof a.identifier!=='string'||!/^[A-Z0-9]{18,20}$/.test(a.identifier))return null;out.push({name:a.name,lei:a.identifier});}
 return out;
}
/** Exact fold-equal name, unique among the hits. Zero hits is none. Only partial matches, or several exact ones, is ambiguous: never picks one. */
export function matchEsefEntity(hits:EsefEntity[],entity:string):{kind:'none'}|{kind:'ambiguous'}|{kind:'matched';hit:EsefEntity}{
 if(hits.length===0)return {kind:'none'};
 const key=(x:string)=>foldBasic(x).trim().toLowerCase(),want=key(entity),exact=hits.filter(h=>key(h.name)===want);
 return exact.length===1?{kind:'matched',hit:exact[0]}:{kind:'ambiguous'};
}
export function parseEsefFilings(body:string):EsefFiling[]|null{
 const j=parseJson(body);if(!j||typeof j!=='object'||!Array.isArray(j.data))return null;
 const out:EsefFiling[]=[];
 for(const d of j.data){const a=d?.attributes;
  if(!a||typeof a.period_end!=='string'||typeof a.date_added!=='string'||!/^\d{4}-\d{2}-\d{2}/.test(a.date_added)||typeof a.report_url!=='string'||typeof a.sha256!=='string')return null;
  out.push({period_end:a.period_end,date_added:a.date_added,report_url:a.report_url.startsWith('/')?`https://${ESEF_HOST}${a.report_url}`:a.report_url,sha256:a.sha256});}
 return out;
}
/** Filings whose date_added (UTC date part) lies in the inclusive range, newest first. */
export function esefInPeriod(f:EsefFiling[],start:string,end:string):EsefFiling[]{
 return f.filter(x=>{const d=x.date_added.slice(0,10);return d>=start&&d<=end;}).sort((a,b)=>b.date_added.localeCompare(a.date_added));
}
export function esefEntitiesUrl(entity:string):string{
 const val=`%${entity.replace(/[%_\\]/g,' ').replace(/\s+/g,' ').trim()}%`;
 return `https://${ESEF_HOST}/api/entities?filter=${encodeURIComponent(JSON.stringify([{name:'name',op:'ilike',val}]))}&page[size]=5`.replace('[','%5B').replace(']','%5D');
}
export function esefFilingsUrl(lei:string):string{return `https://${ESEF_HOST}/api/entities/${lei}/filings?page%5Bsize%5D=100&sort=-date_added`;}

/** One GET: host pinned, no redirects, 3 s deadline, 1 MB cap. Any failure is the closed ESEF_UNAVAILABLE refusal. */
export async function fetchEsef(fetchImpl:typeof fetch,url:string):Promise<{body:string;fetchedAt:string}>{
 if(new URL(url).hostname!==ESEF_HOST)throw upstreamUnavailable('ESEF_UNAVAILABLE','XBRL International filings index is unavailable');
 const ac=new AbortController();let timer:NodeJS.Timeout|undefined;
 const timeout=new Promise<never>((_r,rej)=>{timer=setTimeout(()=>{ac.abort();rej(new Error('timeout'));},ESEF_TIMEOUT_MS);});
 try{
  const res=await Promise.race([fetchImpl(url,{headers:{Accept:'application/vnd.api+json'},redirect:'error',signal:ac.signal}),timeout]);
  if(!res.ok)throw new Error('http');
  if(res.url&&new URL(res.url).hostname!==ESEF_HOST)throw new Error('host');
  const body=await Promise.race([res.text(),timeout]);
  if(body.length>ESEF_BODY_CAP)throw new Error('cap');
  return {body,fetchedAt:new Date().toISOString()};
 }catch{throw upstreamUnavailable('ESEF_UNAVAILABLE','XBRL International filings index is unavailable');}
 finally{if(timer)clearTimeout(timer);}
}
export interface EsefResult{entity:string;lei:string;entitiesUrl:string;entitiesBody:string;entitiesFetchedAt:string;filingsUrl:string;filingsBody:string;filingsFetchedAt:string;inPeriod:EsefFiling[]}
const log=(outcome:'matched'|'no_data'|'ambiguous'|'unavailable')=>console.log(JSON.stringify({event:'filings_esef_resolution',outcome}));
/** null = the index does not know the name (caller keeps today's no_data answer). Sequential calls only. */
export async function resolveEsef(fetchImpl:typeof fetch,entity:string,start:string,end:string):Promise<EsefResult|null>{
 try{
  const entitiesUrl=esefEntitiesUrl(entity),e=await fetchEsef(fetchImpl,entitiesUrl),hits=parseEsefEntities(e.body);
  if(hits===null)throw upstreamUnavailable('ESEF_UNAVAILABLE','XBRL International filings index is unavailable');
  const m=matchEsefEntity(hits,entity);
  if(m.kind==='none'){log('no_data');return null;}
  if(m.kind==='ambiguous'){log('ambiguous');throw unprocessable('AMBIGUOUS_ENTITY','The XBRL International filings index lists several similar companies and none matches the name exactly; supply the exact legal name');}
  const filingsUrl=esefFilingsUrl(m.hit.lei),f=await fetchEsef(fetchImpl,filingsUrl),all=parseEsefFilings(f.body);
  if(all===null)throw upstreamUnavailable('ESEF_UNAVAILABLE','XBRL International filings index is unavailable');
  log('matched');
  return {entity:m.hit.name,lei:m.hit.lei,entitiesUrl,entitiesBody:e.body,entitiesFetchedAt:e.fetchedAt,filingsUrl,filingsBody:f.body,filingsFetchedAt:f.fetchedAt,inPeriod:esefInPeriod(all,start,end)};
 }catch(err){if((err as {code?:string}).code==='ESEF_UNAVAILABLE')log('unavailable');throw err;}
}
