import { unstoredReceipt } from '../core/receipt';
// API_HEALTH_CHECK_GENERAL — GET /v1/api-health?url=<https URL>
//
// Zero-LLM. A single measured HTTPS/HTTP GET against a public target,
// receipted. Answers ONLY what was measured from this server's vantage:
// status code, latency, whether the target answered at all. SSRF
// hardening lives in ssrfGuard.ts (public hosts only, no redirects,
// strict timeout, exact-URL reuse within one minute; four fresh paths per host per minute).
import {diagnosticErrorCode} from '../core/requestMetrics';
import { upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { withAnswerClass } from "../core/answerClass";
import { saveReceipt, getReceiptEvidence } from "../core/storage";
import { guardPublicHttpUrl, measureGet, dnsProbeFailure, type DnsProbeFailure, type GuardedTarget } from "./ssrfGuard";

const TIMEOUT_MS = 5000;
const UA = "VeriReceipt/2.0 api-health observer (+https://verireceipt.vercel.app)";

export const INTENT = "API_HEALTH_CHECK_GENERAL";

interface CachedHealth {at:number;value:Record<string,unknown>}
const checks=new Map<string,CachedHealth>();
const hostStarts=new Map<string,number[]>();
export function resetHealthReuseForTests():void{checks.clear();hostStarts.clear();}
async function reuseHealth(row:CachedHealth,requested:string):Promise<Record<string,unknown>|null>{
 const age=Date.now()-row.at;if(age<0||age>=60000)return null;
 const receipt=row.value.receipt as {receipt_id:string;raw_response_sha256:string};
 let stored;try{stored=await getReceiptEvidence(receipt.receipt_id);}catch{return null;}
 if(!stored.found||!stored.evidence||stored.sha256!==receipt.raw_response_sha256||sha256Hex(stored.evidence)!==receipt.raw_response_sha256||Date.now()-row.at>=60000||Date.now()<row.at||checks.get(String(row.value.url))!==row)return null;
 const same=requested===row.value.url;
 return {...row.value,requested_url:requested,reused_measurement:true,reuse_age_seconds:Math.floor((Date.now()-row.at)/1000),reuse_scope:same?'same exact URL; not a new check':'prior URL on same host/port; requested path was NOT checked',answer:`Reused measurement from ${Math.floor((Date.now()-row.at)/1000)} seconds ago, same receipt, not a new check. ${same?'Same exact URL.':'Different requested path was NOT checked; measured URL is '+String(row.value.url)+'.'} `+String(row.value.answer)};
}
/** The one http(s) URL written in a piece of text, or undefined when it holds none. The text is
 * searched, not rewritten: the first URL is returned exactly as written (trailing sentence
 * punctuation trimmed), and nothing is completed, guessed or invented from a bare hostname. */
export function urlFromText(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Parentheses can be part of a path (".../wiki/Foo_(bar)"), so they are allowed inside the match and the URL is not
  // cut at them. A trailing ")" is trimmed only while it is unbalanced, which is what a sentence's closing bracket looks
  // like and what a real path never is. An apostrophe is not allowed: a possessive directly after a URL ("...example.com's
  // TLS") would otherwise become part of the host, and a real apostrophe in a path is written %27.
  const found = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (!found) return undefined;
  const trimTail = (v: string): string => v.replace(/[.,;:!?\]]+$/, "");
  let url = trimTail(found[0]);
  while (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) url = trimTail(url.slice(0, -1));
  return url.length > 8 ? url : undefined;
}

export async function handleApiHealth(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  // This intent declares a url parameter, but the node sends the question itself ("Is this API
  // healthy? https://…"), so a URL written in the text is read as that parameter. An explicit url
  // always wins and is used exactly as before.
  if (!query.url || query.url.trim() === "") {
    const embedded = urlFromText(query.query ?? query.question ?? query.q);
    if (embedded !== undefined) query = { ...query, url: embedded };
  }
  const checkedAt = new Date().toISOString();
  let target:GuardedTarget;let dnsFailure:DnsProbeFailure|undefined;
  try {target=await guardPublicHttpUrl(query.url,"url",true,true);}
  catch(error){
    dnsFailure=dnsProbeFailure(error);
    // A target longer than the length this check reads is a limitation of the answer, not
    // a refusal: no DNS resolution and no HTTP request happen, nothing is claimed, and the
    // target is not shortened or echoed back.
    const guardCode=error&&typeof error==='object'&&'code'in error?String((error as {code:unknown}).code):'';
    if(guardCode==='URL_TOO_LONG'){
      const raw=query.url??'';
      const reason=`the target is ${raw.length} characters and this check reads targets of at most 300 characters`;
      const evidence=JSON.stringify({reason_code:'URL_TOO_LONG',reason,target_length:raw.length,target_limit:300,checked_at:checkedAt,scope:'nothing was measured: no DNS resolution and no HTTP request, and the target was neither shortened nor echoed'});
      const receipt=makeReceipt(INTENT,'local:unmeasurable-request',evidence,reason);
      const served = unstoredReceipt(receipt);
      // No source was read, so the field that means "how many sources agreed" is null.
      served.quorum_votes=null as unknown as string;
      return withAnswerClass(envelope(INTENT,{url:null,url_length:raw.length,url_limit:300,healthy:null,reachable:null,http_status:null,latency_ms:null,http_attempted:false,measured:false,reason_code:'URL_TOO_LONG',reason,receipt_stored:false},served as unknown as typeof receipt,{answer:`Nothing was measured: ${reason}. The target was not shortened, because a shortened target is a different service, so no DNS resolution or HTTP request was made, healthy and reachable are null (not false), and no receipt was written for this answer. This is not a health result.`,verdict:'unverified',confidence:0,source:'request shape only; no DNS resolution and no HTTP request'}),INTENT,{health_result:'not_measured'});
    }
    if(!dnsFailure){let host:string|null=null;try{host=new URL(/^https?:\/\//i.test(query.url??'')?query.url!:'https://'+query.url).hostname;}catch{}
      console.info(JSON.stringify({event:'api_health_refused',host,code:error&&typeof error==='object'&&'code'in error?diagnosticErrorCode(error.code):'OTHER_ERROR'}));throw error;}
    target={url:dnsFailure.url,hostname:dnsFailure.hostname,port:dnsFailure.port,addresses:[]};
  }
  const now=Date.now(),hostKey=target.hostname+':'+target.port;
  for(const [key,row]of checks)if(now-row.at>=60000)checks.delete(key);
  for(const [key,times]of hostStarts){const recent=times.filter(t=>now-t>=0&&now-t<60000);if(recent.length)hostStarts.set(key,recent);else hostStarts.delete(key);}
  const exact=checks.get(target.url);if(exact){const reused=await reuseHealth(exact,target.url);if(reused)return reused;}
  const starts=hostStarts.get(hostKey)??[];
  if(starts.length>=4||hostStarts.size>=1024&&!hostStarts.has(hostKey)){
    const prior=[...checks.values()].filter(r=>{try{const u=new URL(String(r.value.url));return u.hostname.replace(/\.+$/,'')===target.hostname&&Number(u.port||(u.protocol==='https:'?443:80))===target.port;}catch{return false;}}).sort((a,b)=>b.at-a.at)[0];
    if(prior){const reused=await reuseHealth(prior,target.url);if(reused)return reused;}
    throw upstreamUnavailable('PROBE_BUDGET','host check budget reached and no retrievable measurement is available');
  }
  hostStarts.set(hostKey,[...starts,Date.now()]);
  let status = 0; let latency = -1; let reachable = false; let errorClass = "";
  if(dnsFailure)errorClass='dns-'+dnsFailure.kind;
  else try {
    const m = await measureGet(target, TIMEOUT_MS, UA);
    status = m.status; latency = m.latency_ms; reachable = true;
  } catch (e) {
    reachable = false;
    errorClass = e instanceof Error && e.name === "AbortError" ? "timeout" : "connect-failure";
  }
  const healthy = reachable && status < 400;
  const evidence = JSON.stringify({ url: target.url, checked_at: checkedAt,
    resolved_addresses: target.addresses, port: target.port,
    ...(dnsFailure?{dns_observation:{kind:dnsFailure.kind,latency_ms:dnsFailure.latency_ms,http_attempted:false}}:{}),
    measured: { reachable, http_status: status || null, latency_ms: latency >= 0 ? latency : null, error: errorClass || null },
    vantage: dnsFailure?'single failed DNS resolution from this server; no HTTP attempted; not a global-availability or historical claim':'single measured GET from this server; redirects never followed; not a global-availability or historical claim',
    raw_bodies: {}, fetched_at: checkedAt });
  const receipt = makeReceipt(INTENT, target.url, evidence, dnsFailure?'single failed DNS resolution from server vantage; no HTTP attempted':'single measured GET from server vantage; SSRF-guarded public targets only');
  receipt.fetched_at = checkedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const answer = dnsFailure
    ? `${target.url} is not reachable from this server at ${checkedAt}: DNS ${dnsFailure.kind.replace(/_/g,' ')} after ${dnsFailure.latency_ms} ms. No HTTP connection was attempted; HTTP status and latency are unmeasured. This is one DNS observation from one vantage, not proof the service is down everywhere.`
    : reachable
    ? `${target.url} answered HTTP ${status} in ${latency} ms — ${healthy ? "healthy" : "reachable but unhealthy (status >= 400)"}, measured once from this server at ${checkedAt}. Redirects were not followed. This is one measurement from one vantage, not a global-availability or historical claim.`
    : `${target.url} did not answer within ${TIMEOUT_MS / 1000}s (${errorClass}), measured once from this server at ${checkedAt}. This is one measurement from one vantage; the target may be reachable from elsewhere.`;
  const result=withAnswerClass(envelope(INTENT, {
    url: target.url,
    healthy,
    reachable,
    http_status: status || null,
    latency_ms: latency >= 0 ? latency : null,
    ...(dnsFailure?{dns_status:dnsFailure.kind,dns_latency_ms:dnsFailure.latency_ms,http_attempted:false}:{}),
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: dnsFailure?`DNS observation from this server at ${checkedAt}; no HTTP attempted`:`measured from this server at ${checkedAt}; single GET, redirects not followed` }),INTENT,{health_result:'measured'});
  if(checks.size>=1024)checks.delete(checks.keys().next().value!);
  checks.set(target.url,{at:Date.parse(checkedAt),value:result});
  return result;
}
