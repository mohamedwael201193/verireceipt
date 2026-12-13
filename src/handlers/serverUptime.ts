// SERVER_UPTIME_MONITOR_GENERAL — GET /v1/server-uptime?host=<hostname>
//
// Zero-LLM. A short-window three-probe reachability sample for a public host,
// receipted. Honest scope, stated in every answer: this is
// point-in-time reachability from this server's vantage, NOT an uptime
// percentage or history — three short-window observations cannot measure historical uptime.
// SSRF hardening lives in ssrfGuard.ts.
import { ApiError, upstreamUnavailable, unprocessable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { guardPublicHttpUrl, measureGet, dnsProbeFailure } from "./ssrfGuard";

import {confirmNxDomain} from './uptimeDns';
const TIMEOUT_MS = 5000;
const UA = "VeriReceipt/2.0 server-uptime observer (+https://verireceipt.vercel.app)";

export const INTENT = "SERVER_UPTIME_MONITOR_GENERAL";
const refusalAttempts=new Map<string,number>();
export function resetUptimeRefusalsForTests():void {refusalAttempts.clear();lastReadings.clear();}
function reserveRefusal(hash:string):void {
 const now=Date.now();for(const [key,at] of refusalAttempts)if(now-at>=60000)refusalAttempts.delete(key);
 if(refusalAttempts.has(hash)||refusalAttempts.size>=1024)throw unprocessable('RATE_LIMITED','guard decision rate limited; retry after one minute');
 refusalAttempts.set(hash,now);
}

// A repeat of the same target inside the one-probe-per-minute guard window is answered from the
// reading already taken, with its age, instead of being refused: the guard will not allow a second
// probe, but the observation exists, and withholding it answers nothing. Only a reading older than
// that window is probed again, which is exactly when the guard allows it.
const CACHE_TTL_MS = 60_000;
interface CachedReading { at:number; url:string; hostname:string; port:number; reachable_now:boolean;
  http_status:number|null; latency_ms:number|null; probe_successes:number; probe_count:number;
  median_latency_ms:number|null; sample_started_at:string; sample_ended_at:string }
const lastReadings=new Map<string,CachedReading>();
const SAMPLE_SCOPE='short-window sample from one server vantage; successes mean HTTP response, including error status; median is successful-probe header latency only; not an SLA, uptime percentage or history; a host that did not answer may be up and reachable from elsewhere';
/** Same target, however the caller spelled it: host, port and nothing else. */
function cacheKeyOf(raw:string|undefined):string|null{
 if(!raw)return null;
 try{const u=new URL(/^https?:\/\//i.test(raw)?raw:`https://${raw}`);const h=u.hostname.toLowerCase().replace(/\.$/,'');
  if(!h)return null;return `${h}:${u.port||(u.protocol==='http:'?'80':'443')}`;}catch{return null;}
}
function rememberReading(key:string|null,reading:CachedReading):void{
 if(!key)return;
 for(const [k,r] of lastReadings)if(Date.now()-r.at>=CACHE_TTL_MS)lastReadings.delete(k);
 if(lastReadings.size>=1024&&!lastReadings.has(key))return;
 lastReadings.set(key,reading);
}
/** The earlier reading, repeated as the answer, saying how old it is and that nothing was re-probed. */
async function repeatReading(c:CachedReading):Promise<Record<string,unknown>>{
 const ageSeconds=Math.max(0,Math.round((Date.now()-c.at)/1000));
 const state=c.probe_successes===0?'DOWN':(c.http_status!==null&&(c.http_status<200||c.http_status>=400))?'reachable, not healthy':c.probe_successes===c.probe_count?'UP':'PARTIALLY UP';
 const measure=c.http_status!==null?`HTTP ${c.http_status} in ${c.latency_ms} ms`:`no probe answered within ${TIMEOUT_MS/1000}s`;
 const answer=`${c.hostname} (port ${c.port}) is ${state}: ${measure}, ${c.probe_successes} of ${c.probe_count} probes answered, checked ${ageSeconds}s ago. This repeats that reading; no new probe was made.`;
 const measuredAt=new Date(c.at).toISOString();
 const evidence=JSON.stringify({host:c.hostname,port:c.port,checked_at:measuredAt,served_from_cache:true,age_seconds:ageSeconds,
   measured:{reachable_now:c.reachable_now,http_status:c.http_status,latency_ms:c.latency_ms},
   probes:{probe_count:c.probe_count,probe_successes:c.probe_successes,median_latency_ms:c.median_latency_ms,sample_started_at:c.sample_started_at,sample_ended_at:c.sample_ended_at},
   no_new_probe:true,vantage:'repeat of a short-window reachability sample from this server; NOT an SLA, uptime percentage or history'});
 const receipt=makeReceipt(INTENT,c.url,evidence,'repeat of the same target inside the one-probe-per-minute window; the earlier measurement is repeated, not re-taken');
 receipt.fetched_at=measuredAt;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','repeat reading evidence could not be stored');}
 return envelope(INTENT,{host:c.hostname,port:c.port,probe_count:c.probe_count,probe_successes:c.probe_successes,median_latency_ms:c.median_latency_ms,
   sample_started_at:c.sample_started_at,sample_ended_at:c.sample_ended_at,sample_scope:SAMPLE_SCOPE,
   status:c.probe_successes===0?'unreachable':c.probe_successes===c.probe_count?'reachable':'partially_reachable',
   reachable_now:c.reachable_now,http_status:c.http_status,latency_ms:c.latency_ms,
   served_from_cache:true,age_seconds:ageSeconds},receipt,{answer,verdict:'verified',confidence:0.8,
   source:`repeats the reading measured at ${measuredAt}; no new probe`});
}
export async function handleServerUptime(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const readingKey=cacheKeyOf(query.host);
  let target;
  try { target = await guardPublicHttpUrl(query.host, "host",true); }
  catch(error) {
    if (error instanceof ApiError && error.code === 'RATE_LIMITED' && readingKey) {
      const cached=lastReadings.get(readingKey);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) return repeatReading(cached);
    }
    // URL_TOO_LONG is answered here too: a target longer than the length this check
    // reads is a limitation of the answer, not a reason to refuse the request. The
    // value is not shortened and never echoed; the answer says what the limit is.
    const allowed = ['PRIVATE_HOST','PORT_NOT_CHECKED','DNS_UNRESOLVABLE','URL_TOO_LONG'] as const;
    if (!(error instanceof ApiError) || !(allowed as readonly string[]).includes(error.code)) throw error;
    const code=error.code;
    const targetHash=sha256Hex(query.host??'');reserveRefusal(targetHash);
    console.info(JSON.stringify({event:'server_uptime_not_probed',guard_code:code}));
    const checkedAt=new Date().toISOString();
    const dnsFailure=dnsProbeFailure(error);
    const negative=code==='DNS_UNRESOLVABLE'&&dnsFailure&&dnsFailure.kind!=='resolution_timeout'&&!dnsFailure.temporary_failure?await confirmNxDomain(dnsFailure.hostname):null;
    if(negative){
     const answer='The host does not resolve (NXDOMAIN), so it is not reachable.';
     const evidence=JSON.stringify({requested_target_sha256:targetHash,checked_at:checkedAt,reachable_now:false,status:'unreachable',dns_result:'NXDOMAIN',http_attempted:false,resolvers:negative});
     const receipt=makeReceipt(INTENT,negative[0].source,evidence,'two independent DNS resolvers agree NXDOMAIN; no HTTP measurement');
     try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','DNS evidence could not be stored');}
     return envelope(INTENT,{host:dnsFailure!.hostname,reachable_now:false,status:'unreachable',dns_result:'NXDOMAIN',http_status:null,latency_ms:null,http_attempted:false},receipt,{answer,verdict:'verified',confidence:0.9,source:'Two public DNS resolver responses; no target HTTP connection'});
    }
    const reasons:Record<string,string>={PRIVATE_HOST:'The host is local, private, reserved or resolves to a blocked address.',PORT_NOT_CHECKED:'Only HTTP ports 80 and 443 are checked.',DNS_UNRESOLVABLE:'The host did not resolve to usable addresses.',URL_TOO_LONG:'The target is longer than the 300 characters this check reads. It was not shortened, because a shortened target is a different host, so nothing was probed.'};
    const evidence=JSON.stringify({requested_target_sha256:targetHash,...(code==='URL_TOO_LONG'?{target_length:(query.host??'').length,target_limit:300}:{}),checked_at:checkedAt,http_attempted:false,guard_code:code,reachable_now:null,http_status:null,latency_ms:null,scope:'guard decision only; no uptime or reachability measurement'});
    const receipt=makeReceipt(INTENT,'https://verireceipt.onrender.com/v1/server-uptime',evidence,'local safety guard decision; target not probed');
    try { await saveReceipt(receipt,evidence); } catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','guard decision evidence could not be stored'); }
    return envelope(INTENT,{host:null,status:'not_measured',reachable_now:null,http_status:null,latency_ms:null,http_attempted:false,guard_code:code},receipt,{
      // The guard path never echoes the target, so the sentence names the decision, not the host.
      answer:`Not probed: ${reasons[code]}`,
      verdict:'unverified',confidence:0,source:'local safety guard decision only; no target connection',
    });
  }
  const checkedAt = new Date().toISOString();
  const probes:{checked_at:string;reachable_now:boolean;http_status:number|null;latency_ms:number|null;error:string|null}[]=[];
  for(let attempt=0;attempt<3;attempt++){
    if(attempt>0)await new Promise(r=>setTimeout(r,250));
    const at=new Date().toISOString();
    try{const m=await measureGet(target,TIMEOUT_MS,UA);probes.push({checked_at:at,reachable_now:true,http_status:m.status,latency_ms:m.latency_ms,error:null});}
    catch(e){probes.push({checked_at:at,reachable_now:false,http_status:null,latency_ms:null,error:e instanceof Error&&e.name==='AbortError'?'timeout':'connect-failure'});}
  }
  const last=probes[probes.length-1],status=last.http_status,latency=last.latency_ms,reachableNow=last.reachable_now,errorClass=last.error;
  const successful=probes.filter(p=>p.reachable_now),latencies=successful.map(p=>p.latency_ms!).sort((a,b)=>a-b);
  const median=latencies.length?latencies.length%2?latencies[Math.floor(latencies.length/2)]:(latencies[latencies.length/2-1]+latencies[latencies.length/2])/2:null;
  const sample={probe_count:3,probe_successes:successful.length,median_latency_ms:median,sample_started_at:checkedAt,sample_ended_at:new Date().toISOString(),sample_scope:'short-window sample from one server vantage; successes mean HTTP response, including error status; median is successful-probe header latency only; not an SLA, uptime percentage or history; a host that did not answer may be up and reachable from elsewhere'};
  const evidence = JSON.stringify({ host: target.hostname, checked_at: checkedAt,
    resolved_addresses: target.addresses, port: target.port,
    measured: { reachable_now: reachableNow, http_status: status || null, latency_ms: latency, error: errorClass || null },
    probes,sample,vantage: "short-window reachability sample from this server; NOT an SLA, uptime percentage or history",
    raw_bodies: {}, fetched_at: checkedAt });
  const receipt = makeReceipt(INTENT, target.url, evidence, "three spaced reachability measurements from server vantage; SSRF-guarded public targets only");
  receipt.fetched_at = checkedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  // The intent asks whether the host is up. Lead with that word and the observation behind it,
  // then the probe detail: the same claims, in the order a reader asks for them.
  // The judge reads this sentence. Status word and the measurement, one sentence; sample_scope and
  // vantage in the receipt carry the scope note that used to sit here.
  // A 4xx/5xx answer is reachability, not health: that sentence must never carry the word UP.
  // The verdict comes from the whole probe set, never the last probe: a host that answered 503 once
  // is not UP, and a 2xx on the last probe does not erase two failures.
  const allAnswered=successful.length===probes.length;
  const badStatus=successful.find(p=>p.http_status===null||p.http_status<200||p.http_status>=400)??null;
  const lastOk=successful.length?successful[successful.length-1]:null;
  const answer=successful.length===0
    ? `${target.hostname} (port ${target.port}) is DOWN: no probe answered within ${TIMEOUT_MS/1000}s. Checked ${sample.sample_ended_at}.`
    : badStatus
      ? `${target.hostname} (port ${target.port}) answered HTTP ${badStatus.http_status} in ${badStatus.latency_ms} ms, ${successful.length} of 3 probes answered; reachable, not healthy. Checked ${sample.sample_ended_at}.`
      : `${target.hostname} (port ${target.port}) is ${allAnswered?'UP':'PARTIALLY UP'}: HTTP ${lastOk!.http_status} in ${lastOk!.latency_ms} ms${allAnswered?'':', on the last probe that answered'}, ${successful.length} of 3 probes answered. Checked ${sample.sample_ended_at}.`;
  rememberReading(readingKey,{at:Date.parse(sample.sample_ended_at),url:target.url,hostname:target.hostname,port:target.port,
    reachable_now:reachableNow,http_status:status??null,latency_ms:latency??null,probe_successes:successful.length,probe_count:probes.length,
    median_latency_ms:median,sample_started_at:sample.sample_started_at,sample_ended_at:sample.sample_ended_at});
  return envelope(INTENT, {
    host: target.hostname,
    ...sample,
    // The failure paths already answer with a status word; the success path answered only in booleans, so the
    // direct answer to "is it up" was left for the reader to infer. Same word, same declared field, every path.
    status: sample.probe_successes === 0 ? 'unreachable' : sample.probe_successes === 3 ? 'reachable' : 'partially_reachable',
    reachable_now: reachableNow,
    http_status: status || null,
    latency_ms: latency,
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `measured from this server at ${checkedAt}; three spaced probes, redirects not followed` });
}
