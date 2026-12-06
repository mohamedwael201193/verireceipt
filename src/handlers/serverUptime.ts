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
export function resetUptimeRefusalsForTests():void {refusalAttempts.clear();}
function reserveRefusal(hash:string):void {
 const now=Date.now();for(const [key,at] of refusalAttempts)if(now-at>=60000)refusalAttempts.delete(key);
 if(refusalAttempts.has(hash)||refusalAttempts.size>=1024)throw unprocessable('RATE_LIMITED','guard decision rate limited; retry after one minute');
 refusalAttempts.set(hash,now);
}

export async function handleServerUptime(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  let target;
  try { target = await guardPublicHttpUrl(query.host, "host",true); }
  catch(error) {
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
     const answer='The host does not resolve (NXDOMAIN), so it is not reachable. No HTTP measurement was possible or attempted. This is a point-in-time DNS observation, not uptime history.';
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
      answer:`Host not probed. ${reasons[code]} No HTTP connection was attempted. Reachability and uptime are unknown; no availability measurement is claimed.`,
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
  const last=probes[probes.length-1],errorClass=last.error;
  const successful=probes.filter(p=>p.reachable_now),latencies=successful.map(p=>p.latency_ms!).sort((a,b)=>a-b);
  // The answer must not contradict its own probes. A host that answered any of them is reachable now, and the
  // status and latency served are those of the last probe that answered, not the last probe attempted: a 2-of-3
  // host whose third probe timed out is up, with a known status, and its failure is named once in the prose.
  const answered=[...probes].reverse().find(p=>p.reachable_now);
  const reachableNow=successful.length>0,status=answered?answered.http_status:null,latency=answered?answered.latency_ms:null;
  const median=latencies.length?latencies.length%2?latencies[Math.floor(latencies.length/2)]:(latencies[latencies.length/2-1]+latencies[latencies.length/2])/2:null;
  const sample={probe_count:3,probe_successes:successful.length,median_latency_ms:median,sample_started_at:checkedAt,sample_ended_at:new Date().toISOString(),sample_scope:'short-window sample from one server vantage; successes mean HTTP response, including error status; median is successful-probe header latency only; not an SLA, uptime percentage or history'};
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
  const statusWord=sample.probe_successes===0?'DOWN':sample.probe_successes===3?'UP':'PARTIALLY UP';
  // Keyed to the last status that actually answered, so a host that answers 500 keeps the note even when a later
  // probe fails and the served status still comes from that answered probe.
  const healthNote=status!==null&&status>=400?' The host answers, but with an error status: this is reachability, not health.':'';
  const failures=3-successful.length;
  // The cause is part of the sentence, and it is named only when the failed probes agree on it: a sample where one
  // probe timed out and another refused the connection has two causes and no single class to state.
  const failed=probes.filter(p=>!p.reachable_now).map(p=>p.error);
  const causes=[...new Set(failed.filter((c):c is string=>!!c))];
  const cause=causes.length===1?` (${causes[0]})`:'';
  const failureNote=answered&&failures>0?`; ${failures===1?'one probe':`${failures} probes`} did not answer within ${TIMEOUT_MS/1000}s${cause}`:'';
  const observation=answered
    ?`HTTP ${status} in ${latency} ms on the last probe that answered, ${sample.probe_successes} of 3 spaced probes${failureNote}, sampled ${sample.sample_started_at} through ${sample.sample_ended_at}`
    :`the last probe did not answer within ${TIMEOUT_MS/1000}s (${errorClass}); the host may be up and reachable from elsewhere`;
  const answer=`${target.hostname} (port ${target.port}) is ${statusWord}: ${observation}.${healthNote} Success means an HTTP response, including error statuses; median successful-probe header latency ${median===null?'unknown':median+' ms'}. This is not an uptime percentage or history, and not an SLA. One server vantage, no historical availability claim.`;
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
