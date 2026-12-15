import {guardPublicHttpUrl,measureHeaders} from './ssrfGuard';
const UA='VeriReceipt/2.0 URL header observer (+https://verireceipt.vercel.app)';
interface ProbeDeps {guard?:typeof guardPublicHttpUrl;measure?:typeof measureHeaders}
export async function probeUrlHeaders(raw:string,deps:ProbeDeps={}) {
 const guard=deps.guard??guardPublicHttpUrl,measure=deps.measure??measureHeaders;
 const deadline=Date.now()+4000;
 const hops:Array<{url:string;resolved_addresses:string[];status:number;latency_ms:number;tls_verified:boolean;location?:string;raw_headers:string[]}>=[];
 let next=raw,stop='complete';
 try{
  for(let i=0;i<3;i++){
   if(Date.now()>=deadline){stop='deadline';break;}
   const target=await guard(next,'url',false,false,'urlprobe');
   const left=deadline-Date.now();if(left<=0){stop='deadline';break;}
   const result=await measure(target,Math.min(2000,left),UA);
   hops.push({url:target.url,resolved_addresses:target.addresses,...result});
   if([403,429].includes(result.status)){stop='source-refused';break;}
   if(![301,302,303,307,308].includes(result.status))break;
   if(!result.location){stop='redirect-without-location';break;}
   next=new URL(result.location,target.url).toString();
   if(i===2)stop='redirect-limit';
  }
 }catch(error){
  const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
  stop=['PRIVATE_HOST','PORT_NOT_CHECKED','RATE_LIMITED','DNS_UNRESOLVABLE','BAD_URL','BAD_SCHEME','URL_TOO_LONG'].includes(code)?code:'probe-unavailable';
 }
 // A stop code is a diagnostic, not an explanation: each one that a caller can cause
 // carries a plain sentence, and none of them repeats the target it refused to read.
 const notes:Record<string,string>={
  URL_TOO_LONG:'the target is longer than the 300 characters this observation reads; it was not shortened, because a shortened target is a different host, so no connection was made',
  BAD_URL:'the target is not a parseable URL or hostname, so no connection was made',
  BAD_SCHEME:'only http and https targets are observed, so no connection was made',
  PRIVATE_HOST:'the target is local, private, reserved or resolves to a blocked address, so no connection was made',
  PORT_NOT_CHECKED:'only ports 80 and 443 are observed, so no connection was made',
  RATE_LIMITED:'the same target was observed less than a minute ago, so this observation waited rather than repeating it',
  DNS_UNRESOLVABLE:'the target did not resolve to usable addresses, so no connection was made',
  'source-refused':'the target refused the observation with 403 or 429, so no further hop was followed',
  deadline:'the four-second observation budget ran out before the next hop',
  'redirect-limit':'the target redirected more than three times',
  'redirect-without-location':'the target redirected without a Location header',
  'probe-unavailable':'the observation could not be completed; no verdict about the target follows from it',
 };
 return {kind:'header-only public-target observation',hops,stop,stop_note:notes[stop]??null,complete:stop==='complete',scope:'Pinned public addresses and ordinary TLS certificate validation per hop; no page body downloaded, no JavaScript, no malware execution or safety clearance. Existing per-target one-minute probe pacing applies.'};
}
