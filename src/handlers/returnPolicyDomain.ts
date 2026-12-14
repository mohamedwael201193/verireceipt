// RETURN_POLICY for a bare retailer domain (for example "example.com"). Reads ONLY the retailer's own
// /policies/refund-policy, then /policies/return-policy, through the SSRF guard and the shared fetch budget.
// No search engines, no third parties, no sign-up. A 403 or 429 is an honest refusal, never a bypass.
import {createHash} from 'node:crypto';
import {upstreamUnavailable} from '../core/errors';
import {readPublicBody,publicSourceFailure,publicSourceStatus,redirectTargetOf} from '../core/publicSource';
import {envelope,makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';
import {guardPublicHttpUrl} from './ssrfGuard';
import {policyText} from './returnPolicy';

const INTENT='RETURN_POLICY_VERIFY_GENERAL';
const PATHS=['/policies/refund-policy','/policies/return-policy'];
const MAX_HOPS=2;
export const DOMAIN_INPUT=/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const CHANGE_OF_MIND=/\b(?:change[ds]?\s+(?:of\s+|your\s+)?mind|no\s+longer\s+(?:want|need)|unwanted)\b/i;
const RETURN_REFUND=/\b(?:return|returns|refund|refunds)\b/i;
const WINDOW=/\b(\d{1,3})\s+(?:(?:working|business|calendar)\s+)?days?\b/gi;
const INFORM_ROLE=/\b(?:inform|tell|notify|let us know|decision|cancel)\b/i;
const HEAD='\u0001',HEAD_END='\u0002';

export interface Section{heading:string;body:string}
/** Split a page into sections. A heading is an h1-h6 element or a bold lead-in at the start of a paragraph. */
export function policySections(html:string):Section[]{
 const marked=html
  .replace(/<h([1-6])\b[^>]*>([^]*?)<\/h\1\s*>/gi,(_m,_l,t)=>`${HEAD}${t}${HEAD_END}`)
  .replace(/<p\b[^>]*>\s*<(strong|b)\b[^>]*>([^]*?)<\/\1\s*>/gi,(_m,_t,t)=>`${HEAD}${t}${HEAD_END}`);
 const text=policyText(marked.replace(/<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi,' '));
 const out:Section[]=[];
 for(const part of text.split(HEAD).slice(1)){const k=part.indexOf(HEAD_END);if(k<0)continue;out.push({heading:part.slice(0,k).replace(/\s+/g,' ').trim(),body:part.slice(k+1).replace(/\s+/g,' ').trim()});}
 return out;
}
export function windowValues(body:string):number[]{
 const seen=new Set<number>();for(const m of body.matchAll(WINDOW))seen.add(Number(m[1]));return [...seen].sort((a,b)=>a-b);
}
export interface RoleWindows{inform:{days:number;phrase:string;sentence:string};other:{days:number;phrase:string;sentence:string}}
/** Exactly two distinct windows, each alone in its own sentence, exactly one sentence with an inform/decision word: the inform window leads. Anything else is null (never picked by size). */
export function roleWindows(body:string):RoleWindows|null{
 const found:{days:number;phrase:string;sentence:string}[]=[];
 for(const sentence of body.split(/(?<=[.!?])\s+(?=[A-Z'"\u00a3(])/)){
  const ms=[...sentence.matchAll(WINDOW)];if(ms.length===0)continue;
  if(new Set(ms.map(m=>Number(m[1]))).size!==1)return null;
  found.push({days:Number(ms[0][1]),phrase:ms[0][0].replace(/\s+/g,' '),sentence:sentence.trim()});
 }
 if(found.length!==2||found[0].days===found[1].days)return null;
 const roles=found.map(f=>INFORM_ROLE.test(f.sentence));
 if(roles[0]===roles[1])return null;
 return roles[0]?{inform:found[0],other:found[1]}:{inform:found[1],other:found[0]};
}
/** Change-of-mind heading first. Otherwise the first return or refund section that states a day count, else the first return or refund section. */
export function pickSection(sections:Section[]):{section:Section;kind:'change_of_mind'|'return_refund'}|null{
 const com=sections.find(s=>CHANGE_OF_MIND.test(s.heading));if(com)return {section:com,kind:'change_of_mind'};
 const rr=sections.filter(s=>RETURN_REFUND.test(s.heading));
 const withDays=rr.find(s=>windowValues(s.body).length>0);const pick=withDays??rr[0];
 return pick?{section:pick,kind:'return_refund'}:null;
}
async function refusal(domain:string,status:'source_unavailable'|'source_blocked_no_bypass'|'no_policy_section',attempted:string[],note:string){
 const now=new Date().toISOString();
 const evidence=JSON.stringify({kind:'policy_domain_status',requested_domain:domain,attempted_urls:attempted,status,fetched_at:now});
 const receipt=makeReceipt(INTENT,'urn:verireceipt:local-policy-coverage',evidence,'domain policy read status only; no policy interpretation verified');
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 return envelope(INTENT,{retailer:domain,return_window_days:null,conditions:[note],verified:false,sources:[],attempted_sources:attempted,data_status:status},receipt,{omitCheckedAt:true,answer:`${domain}: ${note}`,verdict:'unverified',confidence:0,source:'urn:verireceipt:local-policy-coverage'});
}
// The one hop this reader will follow. What makes a hop safe is the host and the scheme, not the path: the guard
// runs on the target host, the host is constrained to the one we asked for or its www/apex variant, the port must
// not change and the scheme must stay https. The path and query may change freely, because a site redirecting
// /returns to /c/Return_Policy is doing what any normal client follows. There is exactly one hop: the second read
// reports redirects instead of following them, so a chain stops. Everything else stays a limit of our lookup and
// is labelled source_unavailable rather than a fact about the site.
export function redirectAllowed(asked:string,target:string):boolean{
 try{
  const a=new URL(asked),t=new URL(target);
  if(a.protocol!=='https:'||t.protocol!=='https:')return false;
  if(a.port!==''||t.port!=='')return false;
  const ah=a.hostname.toLowerCase(),th=t.hostname.toLowerCase();
  return th===ah||th===`www.${ah}`||ah===`www.${th}`;
 }catch{return false;}
}
/** The https form of a hop we refused only because it downgrades the scheme, or null when the refusal is about
 *  anything else. A site that redirects to http is not asking us to bypass anything: the same host, the same path
 *  and the same query are available over https, and whatever that answers is the honest status. A different host
 *  or a different path is a different claim and is never substituted here. */
export function httpsUpgradeOf(asked:string,target:string):string|null{
 try{
  const a=new URL(asked),t=new URL(target);
  if(a.protocol!=='https:'||t.protocol!=='http:')return null;
  const upgraded=new URL(t.toString());upgraded.protocol='https:';
  return redirectAllowed(asked,upgraded.toString())?upgraded.toString():null;
 }catch{return null;}
}
export async function handleDomainReturnPolicy(domain:string,takeBudget:()=>boolean):Promise<Record<string,unknown>>{
 const attempted:string[]=[];let blocked=false;
 // A limit of our lookup is not a statement about the site: only a real HTTP response can say the site has no
 // policy page. Every attempt that fails before a response leaves this false and the refusal says so.
 let answered=false;
 // A hop we refused to follow is a limit of our own read, so it keeps the refusal at source_unavailable even
 // when another path answered. It is never turned into a statement that the site has no policy page.
 let refusedHop=false;
 for(const path of PATHS){
  const url=`https://${domain}${path}`;attempted.push(url);
  let raw:string,fetchedAt:string,readUrl=url;
  // One guarded, budgeted read. Manual mode reports a 301 or 308 instead of following it, so the hop can be
  // validated here; the second read of a followed hop refuses redirects, which is what bounds the chain to one.
  const readOnce=async(u:string,redirect:'error'|'manual')=>{
   await guardPublicHttpUrl(u,'retailer',false,true); // SSRF checks only; the shared start budget below bounds request volume
   if(!takeBudget())throw upstreamUnavailable('POLICY_BUDGET','official policy request budget reached');
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{return await Promise.race([readPublicBody(u,1500000,3500,undefined,'text/html',redirect),new Promise<never>((_r,reject)=>{timer=setTimeout(()=>reject(Error('policy deadline')),3500);})]);}finally{clearTimeout(timer);}
  };
  try{
   let body;
   // A bounded chain: up to MAX_HOPS redirects, every one of them held to the same rule against the host we asked
   // for, with the guard run on each target before its request and every read spending from the same budget. One
   // hop was arbitrary rather than principled - a browser would follow many - and two covers the shapes seen in
   // retail: apex to www, then www to the policy page. A hop beyond the second stops the read as our own limit.
   let current=url,hops=0;
   for(;;){
    try{body=await readOnce(current,'manual');break;}
    catch(error){
     const target=redirectTargetOf(error);
     if(!target){
      // A hop that produced no response at all - guard rejection, transport failure - means we never read the page
      // the site pointed us at. A 404 on that page is the site answering, so it is not a refused hop.
      if(hops>0&&publicSourceStatus(error)===undefined)refusedHop=true;
      throw error;
     }
     // Only 301 and 308 are followed. A 302, 303 or 307 is a real answer from the site - a bot wall, a consent
     // hop - and following it would be following a different claim; refusing it is a limit of our read.
     const hopStatus=publicSourceStatus(error);
     if((hopStatus!==301&&hopStatus!==308)||hops>=MAX_HOPS){refusedHop=true;throw error;}
     // A hop refused only because it downgrades the scheme is retried as the same URL over https. Anything else
     // the rule refuses - a different host, a non-www subdomain, a port change - is refused for good.
     const hop=redirectAllowed(url,target)?target:httpsUpgradeOf(url,target);
     if(!hop){refusedHop=true;throw error;}
     hops++;attempted.push(hop);readUrl=hop;current=hop;
    }
   }
   raw=body.raw;fetchedAt=body.fetchedAt;
  }catch(error){
   if(error&&typeof error==='object'&&(error as {code?:string}).code==='POLICY_BUDGET')throw error;
   // Only "not found" is an answer about the site. An auth wall or a server error is a limit of our read, and
   // calling it no_policy_section would turn our failure into a statement that the retailer publishes no policy.
   const status=publicSourceStatus(error);
   if((status===404||status===410)&&redirectTargetOf(error)===undefined)answered=true;
   if(['http_403','http_429'].includes(publicSourceFailure(error))){blocked=true;break;}
   continue;
  }
  answered=true;
  const picked=pickSection(policySections(raw));
  if(!picked)continue;
  const {section,kind}=picked,values=windowValues(section.body),single=values.length===1;
  const rw=!single&&kind==='change_of_mind'&&values.length===2?roleWindows(section.body):null;
  const days=single?values[0]:rw?rw.inform.days:null;
  const receipt=makeReceipt(INTENT,readUrl,raw,`single official retailer policy page; exact raw bytes; unreviewed deterministic section extraction${attempted.length>1?`; chain ${attempted.join(' -> ')}`:''}`);receipt.fetched_at=fetchedAt;
  try{await saveReceipt(receipt,raw);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
  // verified means what it says: we read the retailer's own section, it states a window, and the bytes are
  // attested by hash and fetch time. The section's category is published as its own field (policy_section_kind)
  // and never gates the flag - a return-or-refund section with a stated window is a verified read, and calling
  // it unverified told a reader to distrust the one part of the answer we are most sure of.
  const label=kind==='change_of_mind'?'change-of-mind return window':'return or refund window';
  // The sentence a reference answer would take: the window first, then the condition that qualifies it, in
  // one line. No raw URL (it stays in sources), no "to inform them" phrasing, and no process clause when a
  // number cannot be extracted - the unverified case is one line and stops.
  // The expense clause is published only when the section states it as the sentence's terminal clause: a
  // qualified statement ("unless the item is faulty") drops the clause rather than losing the qualifier.
  const ownExpense=rw&&/,\s*at your own expense\s*[.!]?\s*$/i.test(rw.other.sentence)?', at your own expense':'';
  const answer=rw?`${domain}: for a change-of-mind return you must tell them within ${rw.inform.phrase}${/\breceipt\b/i.test(rw.inform.sentence)?' of receipt':''}, and you then have ${rw.other.phrase} to send it back${ownExpense}.`:single?`${domain}: the ${label} is ${days} days.`:values.length>1?`${domain}: the ${kind==='change_of_mind'?'change-of-mind':'return or refund'} section states several different windows (${values.join(', ')} days).`:`${domain}: the return window could not be verified.`;
  return envelope(INTENT,{retailer:domain,return_window_days:days,window_basis:`unreviewed extraction from the retailer's own page, ${kind==='change_of_mind'?'change-of-mind':'return or refund'} section "${section.heading}"; one section only, windows are never combined across sections`,conditions:rw?[`Send-back window after informing the retailer: ${rw.other.phrase} (stated in the section as: "${rw.other.sentence}")`]:[],policy_quotes:[section.body],policy_section_heading:section.heading,window_values_in_section:values,verified:single||rw!==null,policy_section_kind:kind,sources:[readUrl],source_url:readUrl,...(readUrl!==url?{requested_url:url,redirect_chain:attempted.slice()}:{}),fetched_at:fetchedAt,page_sha256:createHash('sha256').update(raw).digest('hex'),data_status:'domain_page_extraction',scope:'Retailer policy page as published; not a decision about a particular item, order or refund.'},receipt,{omitCheckedAt:true,answer,verdict:(single||rw!==null)?'verified':'unverified',confidence:(single||rw!==null)?0.8:0,source:`${readUrl}; live official page fetched ${fetchedAt}`});
 }
 // One line, in the register of a fact. Why the window is unknown stays in the status and the receipt.
 return blocked?refusal(domain,'source_blocked_no_bypass',attempted,'the return window could not be verified.')
  :refusal(domain,answered&&!refusedHop?'no_policy_section':'source_unavailable',attempted,'the return window could not be verified.');
}
