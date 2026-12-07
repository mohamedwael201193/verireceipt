import { unstoredReceipt } from '../core/receipt';
import {withAnswerClass,answerDiagnostics} from '../core/answerClass';
// SLA_COMPLIANCE_GENERAL — GET /v1/sla-compliance?service=<alias>&period=<Nd>
//
// Zero-LLM. Answers "what uptime did this service deliver over the
// period?" with a SHA-256 receipt over the exact upstream pages.
//
// Intent contract (read 2026-11-23): request service (string) and
// period (string); scored uptime_pct (number). The contract also lists
// sla_target_pct and compliant as response fields, but this endpoint
// has not established a machine-readable SLA target, so BOTH are
// returned null and the answer says why. Only uptime_pct is scored.
//
// SOURCE (keyless, probed live 2026-11-23): the public statuspage.io
// JSON API exposed by the verified status pages below
// (/api/v2/incidents.json). Public read of a status page is its
// intended use; nothing is scraped around a block. Only services on
// statuspage.io can be answered, through the alias map below; an
// unknown service returns not_found with null observation fields.
//
// DISCLOSED IMPACT-TO-DOWNTIME RULE (fixed, deterministic, restated in
// every answer): downtime minutes = the union of [started_at,
// resolved_at-or-now] intervals of incidents whose statuspage impact
// is major or critical, clipped to the requested window. minor/none
// incidents are degradations under this rule: excluded from downtime,
// but counted and named in the answer. This is arithmetic over the
// vendor's own incident log, not a judgment; a different rule gives a
// different number, which is why the rule travels with the answer.
//
// FAIL CLOSED: unreachable/malformed/non-200 statuspage, an incident
// log too short to cover a resolved rolling window is an error. An
// unsupported period returns disclosed unknown nulls, never guessed uptime.
import { badRequest } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { missingParamAnswer, param } from "../core/params";
import { saveReceipt } from "../core/storage";

import {readSlaBody} from './slaSourceCache';
import {parseCalendarMonth,monthStartMs,monthEndMs,historyPageFor,readHistoryPage,countedIncidents,type CalendarMonth} from './slaHistory';

const SOURCE_TIMEOUT_MS = 10000;
/** Published service-level commitments, each read from the vendor's own page on 2026-12-05. Every entry
 * records the four things the clause defines - the target, the plan it attaches to, the window it is
 * measured over, and the scope of the thing measured - because a comparison is stated only where the
 * measurement matches the clause on both window and scope. The guard is bidirectional: a component
 * measurement against a platform-wide target is wrong, and a platform-wide measurement against a
 * component-scoped target is equally wrong, so where they do not match the answer withholds the verdict
 * and names which one failed rather than comparing two different quantities.
 * A vendor is NOT listed when its page states no commitment for the product whose status page is read
 * here: an instance- or region-level guarantee does not measure the same thing (DigitalOcean's 99.99% is
 * per Droplet, Akamai's per covered compute service), MongoDB's page names its agreements without a
 * number this reader can extract, and Trello publishes no commitment with credits behind it at all - its
 * 99.99% figures are a marketing page and a past-year observation. Those stay null with the reason
 * stated rather than guessed. */
type SlaTarget = {
 pct: number; plan: string; url: string; clause: string;
 /** The window the clause defines the commitment over. A rolling-days window is not a calendar month. */
 window: 'calendar_month' | 'calendar_quarter';
 /** What the clause says it measures, in the vendor's own terms. */
 clause_scope: string;
 /** Whether a platform-wide, whole-product status-page figure measures the same quantity the clause
  * defines. Decided per vendor from the clause text and written down here, never inferred at runtime,
  * because the guard is bidirectional: a component measurement against a platform-wide target is wrong,
  * and a platform-wide measurement against a component-scoped target is equally wrong. */
 platform_measurement_matches_scope: boolean;
 /** Why, in either direction, so a reader can audit the decision without opening the clause. */
 scope_note: string;
 /** Set when the committed percentage depends on the plan. resolved is the plan this reader can
  * determine for the product whose status page it reads, or null when it cannot, which withholds the
  * target rather than assuming the cheaper plan. */
 plan_dependent?: { plans: Record<string, number>; resolved: string | null; note: string };
 /** Set when the clause excludes components or excused downtime that a whole-status-page figure cannot exclude. On such a clause a met target is stated as compliant and a shortfall is withheld, because our figure counts incidents the clause does not, so it sits at or below the quantity the clause defines and only the positive direction is safe. */
 excludes_components_or_excused?: string;
};
const SLA_TARGETS:Record<string,SlaTarget> = {
 github:{pct:99.9,plan:'GitHub Online Services SLA',url:'https://github.com/customer-terms/github-online-services-sla',clause:'GitHub commits to maintain at least 99.9% Uptime for the applicable GitHub service.',window:'calendar_quarter',clause_scope:'each Service and each Service Feature, with its own Downtime formula',platform_measurement_matches_scope:false,scope_note:'the clause defines Uptime per Service and per Service Feature, so a platform-wide status-page figure is not the quantity the commitment defines, and a verdict would also need a calendar-quarter window that this endpoint does not offer'},
 atlassian:{pct:99.9,plan:'Atlassian Cloud Premium',url:'https://www.atlassian.com/legal/sla',clause:'For Eligible Cloud Products Atlassian must provide the following monthly uptime percentage: Premium 99.9%, Enterprise 99.95%.',window:'calendar_month',clause_scope:'each Covered Experience, browser-based only and explicitly not through an API',platform_measurement_matches_scope:false,scope_note:'the clause defines uptime per Covered Experience measured in a browser, so a platform-wide status-page figure is not the quantity the commitment defines',plan_dependent:{plans:{premium:99.9,enterprise:99.95},resolved:null,note:'Premium 99.9%, Enterprise 99.95%'}},
 bitbucket:{pct:99.9,plan:'Atlassian Cloud Premium',url:'https://www.atlassian.com/legal/sla',clause:'For Eligible Cloud Products Atlassian must provide the following monthly uptime percentage: Premium 99.9%, Enterprise 99.95%.',window:'calendar_month',clause_scope:'each Covered Experience, browser-based only and explicitly not through an API',platform_measurement_matches_scope:false,scope_note:'Appendix A lists Bitbucket as a Premium-only product, so the plan is determinable here, but the clause still defines uptime per Covered Experience, so a platform-wide status-page figure is not the quantity the commitment defines',plan_dependent:{plans:{premium:99.9,enterprise:99.95},resolved:'premium',note:'Appendix A lists Bitbucket as Premium only'}},
 vercel:{pct:99.99,plan:'Vercel Enterprise SLA',url:'https://vercel.com/legal/sla',clause:'Vercel will use commercially reasonable efforts to make the Services available 99.99% of the time, excluding Excused Downtime.',window:'calendar_month',clause_scope:'the whole Services delivered to customers, excluding Excused Downtime and components that do not serve customer content such as the API and CLI',platform_measurement_matches_scope:true,scope_note:'this is a whole-product calendar-month commitment over the same product the status page covers, so a calendar-month status-page figure measures the same quantity and a verdict is stated; the clause excludes components that do not serve customer content, which the answer says rather than hides',excludes_components_or_excused:'the API and the CLI, and Excused Downtime'},
 mapbox:{pct:99.9,plan:'Mapbox SLA',url:'https://www.mapbox.com/legal/sla',clause:'If the Mapbox APIs are not available 99.9% of the time every month, Customer will be eligible to receive a Service Credit.',window:'calendar_month',clause_scope:'the Mapbox APIs the customer uses, request-weighted',platform_measurement_matches_scope:false,scope_note:'the clause measures the APIs a given customer uses, request-weighted, so a platform-wide status-page figure is not the quantity the commitment defines'},
};
/** Vendors whose own pages were read and which publish no uptime commitment with service credits behind
 * it. A percentage on a marketing or trust page is a past-year observation, not a commitment, so no target
 * exists and a verdict in either direction would be invented. */
const NO_PUBLISHED_COMMITMENT:Record<string,string> = {
 trello:'Trello is not in Atlassian Appendix A, and its own pages describe 99.99% as a past-year figure rather than a commitment with service credits behind it',
};
/** Whether a published target can be compared to a measurement from one of this endpoint's two paths.
 * A comparison is made only where the measurement window and the measurement scope both match what the
 * clause defines, and every withholding names which of window, scope or plan does not match and what the
 * clause says, so the answer never states a verdict the clause does not support in either direction. */
export function compareTarget(aliasName:string,path:'rolling_days'|'calendar_month',component:string|null,windowDays:number):{pct:number;target:SlaTarget}|{reason:string}{
 const none=NO_PUBLISHED_COMMITMENT[aliasName];
 if(none)return {reason:`no published uptime commitment with service credits behind it is held for this service (${none}), so sla_target_pct and compliant are null and a verdict in either direction would be invented`};
 const t=SLA_TARGETS[aliasName];
 if(!t)return {reason:'no published uptime commitment that measures this platform is held here, so sla_target_pct and compliant are null and a verdict would be invented'};
 const named=`the published ${t.plan} commitment (${t.url}, clause read 2026-12-05)`;
 if(t.plan_dependent&&!t.plan_dependent.resolved)return {reason:`${named} depends on the plan (${Object.entries(t.plan_dependent.plans).map(([k,v])=>`${k} ${v}%`).join(', ')}) and the plan is not determinable from what is held here, so no target is asserted on either path`};
 if(t.window==='calendar_quarter')return {reason:`${named} is defined over a calendar quarter, while ${path==='rolling_days'?`this window is a rolling ${windowDays} days`:'this path measures a calendar month'}, so the windows are not the same quantity: right number, wrong window, and no verdict is stated until there is a quarterly path`};
 if(path==='rolling_days')return {reason:`${named} is defined over a calendar month, while this window is a rolling ${windowDays} days, so the windows are not the same quantity: right number, wrong window, and no verdict is stated`};
 if(component!==null)return {reason:`this is a component-filtered measurement of incident titles, while ${named} defines its own Covered Experience or Service, so the two are not the same quantity in either direction`};
 if(!t.platform_measurement_matches_scope)return {reason:`${named} is defined per ${t.clause_scope}, while this is a platform-wide status-page figure, so the two are not the same quantity in either direction: ${t.scope_note}`};
 const pct=t.plan_dependent?t.plan_dependent.plans[t.plan_dependent.resolved!]:t.pct;
 return {pct,target:t};
}
const UA = "VeriReceipt/2.0 sla-compliance observer (+https://verireceipt.vercel.app)";

export const INTENT = "SLA_COMPLIANCE_GENERAL";

/** A source we could not read, or evidence we could not store, is a limitation of
 * this answer and not a refusal of it: a 5xx is indistinguishable from being down
 * to the caller, and two epochs of that disqualifies the intent at the node. Every
 * such path answers 200 with the limitation disclosed and no value claimed. */
class SlaLimitation extends Error {
  constructor(readonly reasonCode: string, readonly reason: string) { super(reason); }
}
function slaLimitationAnswer(service: string | null, period: string | null, limitation: SlaLimitation): Record<string, unknown> {
  const answer = `${service ?? "this service"}: ${limitation.reason}. No uptime figure, SLA target or compliance verdict is claimed, and unknown is not zero.`;
  const evidence = JSON.stringify({ service, period, reason_code: limitation.reasonCode, reason: limitation.reason, scope: "nothing was measured or nothing could be evidenced", checked_at: new Date().toISOString() });
  const receipt = makeReceipt(INTENT, `local:${limitation.reasonCode.toLowerCase()}`, evidence, limitation.reason);
  const served = unstoredReceipt(receipt);
  return envelope(INTENT, {
    service, period, period_days: null, uptime_pct: null, sla_target_pct: null, compliant: null,
    status: "unavailable", measured: false, reason_code: limitation.reasonCode, reason: limitation.reason, receipt_stored: false,
  }, served as unknown as typeof receipt, { answer, verdict: "unverified", confidence: 0, source: `no verified statuspage observation; stage ${limitation.reasonCode}` });
}

// statuspage.io-hosted status pages verified keyless 2026-11-23.
// (status.stripe.com is NOT statuspage-hosted and is deliberately absent.)
export const STATUSPAGES: Readonly<Record<string, string>> = Object.freeze({
  github: "www.githubstatus.com",
  cloudflare: "www.cloudflarestatus.com",
  openai: "status.openai.com",
  twilio: "status.twilio.com",
  reddit: "www.redditstatus.com",
  atlassian: "status.atlassian.com",
  digitalocean: "status.digitalocean.com",
  vercel:"www.vercel-status.com",netlify:"www.netlifystatus.com",discord:"discordstatus.com",
  dropbox:"status.dropbox.com",npm:"status.npmjs.org",figma:"status.figma.com",
  coinbase:"status.coinbase.com",shopify:"www.shopifystatus.com",sentry:"status.sentry.io",
  mongodb:"status.mongodb.com",circleci:"status.circleci.com",snowflake:"status.snowflake.com",
  hubspot:"status.hubspot.com",asana:"status.asana.com",box:"status.box.com",newrelic:"status.newrelic.com",
  bitbucket:"bitbucket.status.atlassian.com",trello:"trello.status.atlassian.com",airtable:"status.airtable.com",
  canva:"www.canvastatus.com",segment:"status.segment.com",contentful:"www.contentfulstatus.com",
  render:"status.render.com",cloudinary:"status.cloudinary.com",squarespace:"status.squarespace.com",
  quickbooks:"status.quickbooks.intuit.com",gusto:"status.gusto.com",wix:"status.wix.com",
  godaddy:"status.godaddy.com",linode:"status.linode.com",vimeo:"www.vimeostatus.com",mapbox:"status.mapbox.com",
});
function resolveBareSlaHost(input:string):string|null{
 const service=input.trim().toLowerCase().replace(/\s+/g,' ');
 const exactHost=Object.values(STATUSPAGES).find(host=>host===service);
 if(exactHost)return exactHost;
 let candidate=service;
 // Strip whole filler words only, not substrings or punctuation near-matches.
 for(let i=0;i<4;i++){
  const prior=candidate;
  candidate=candidate.replace(/\.(com|io)$/,'').replace(/(?:^| )(api|status|inc|service|cloud)$/,'').trim();
  if(candidate===prior)break;
 }
 candidate=candidate.replace(/ /g,'');
 if(Object.hasOwn(STATUSPAGES,candidate))return STATUSPAGES[candidate];
 return /^[a-z0-9][a-z0-9-]{1,60}\.statuspage\.io$/.test(service)?service:null;
}

/** Aliases that are ordinary words: the free-form "<alias> <component>" prefix form is skipped for them so phrases like "box office" cannot bind a vendor. Exact, "the X service" and possessive forms still bind. */
const PREFIX_UNSAFE_ALIASES=new Set(['box','render','segment','gusto','asana','canva','wix','discord','snowflake']);
/** A word that names the whole service rather than a part of it. "vercel services" is the vendor, not a
 * component called "services": read as a component it filters the incident list to nothing (a bare 100%
 * on the rolling path) or blocks the calendar-month path outright. The set is closed and short; any other
 * trailing word is still read as a component name. */
const GENERIC_SERVICE_WORDS=new Set(['service','services','status','status page','statuspage','platform','cloud','uptime','sla','site','website']);
/** URL-form service: a plain http(s) origin only (no credentials, port, query, fragment or path beyond "/"). The bound host always comes from STATUSPAGES, never from the URL. */
function urlServiceHost(text:string):string|null{
 let u:URL;try{u=new URL(text);}catch{return null;}
 if((u.protocol!=='https:'&&u.protocol!=='http:')||u.username||u.password||u.port||u.search||u.hash||(u.pathname!==''&&u.pathname!=='/'))return null;
 if(/[?#]/.test(text))return null;
 const host=u.hostname.toLowerCase().replace(/\.$/,'');
 const exact=Object.values(STATUSPAGES).find(h=>h===host);if(exact)return exact;
 const m=/^(?:(?:www|status|api)\.)?([a-z0-9-]+)\.(?:com|io)$/.exec(host);
 return m&&Object.hasOwn(STATUSPAGES,m[1])?STATUSPAGES[m[1]]:null;
}
/** Component syntax binds only an existing alias, never a caller-derived host. */
export function parseSlaService(input:string):{host:string|null;component:string|null}{
 const text=input.trim().toLowerCase().replace(/\s+/g,' ');
 if(/^https?:\/\//.test(text)){const h=urlServiceHost(text);return {host:h,component:null};}
 const direct=resolveBareSlaHost(text);if(direct)return {host:direct,component:null};
 const wrapper=/^the (.+) service$/.exec(text);
 if(wrapper){const host=resolveBareSlaHost(wrapper[1]);return {host:host&&Object.values(STATUSPAGES).includes(host)?host:null,component:null};}
 const possessive=/^(.+?)['’]s ['"]([^'"]+)['"] component$/.exec(text);
 if(possessive){if(!/^[a-z0-9][a-z0-9 -]{0,47}$/.test(possessive[2]))return {host:null,component:null};const host=resolveBareSlaHost(possessive[1]);return {host:host&&Object.values(STATUSPAGES).includes(host)?host:null,component:possessive[2]};}
 for(const [alias,host] of Object.entries(STATUSPAGES)){
  if(PREFIX_UNSAFE_ALIASES.has(alias))continue;
  if(text.startsWith(alias+' ')){const component=text.slice(alias.length+1);if(/^[a-z0-9][a-z0-9 -]{0,47}$/.test(component))return {host,component:GENERIC_SERVICE_WORDS.has(component)?null:component};}
 }
 return {host:null,component:null};
}
export function resolveSlaHost(input:string):string|null{return parseSlaService(input).host;}
/** The service string exactly as it is echoed into an answer or a receipt: a URL-form
 * input keeps only its origin, so a credential in userinfo or a token in the query never
 * reaches served prose or stored evidence. Matching always reads the raw value. */
export function echoableService(raw:string):string{
  if(!/^https?:\/\//i.test(raw))return raw;
  try{const u=new URL(raw);return `${u.protocol}//${u.hostname}`.toLowerCase();}
  catch{return raw.replace(/^https?:\/\/[^/?#]*@/i,'').replace(/[?#].*$/,'').toLowerCase();}
}
/** A service is repeated back only when it is within the length this intent binds AND
 * written in the fixed character set a service name uses: length is one bound, not the
 * bound, so a short value carrying a newline, an angle-bracket tag or a bidi override is
 * replaced by fixed wording instead of being repeated. Null means "too long to echo". */
export function serviceEcho(raw:string|undefined):string|null{
  if(!raw)return null;
  if(raw.length>64)return null;
  return /^[a-z0-9 .:_\/?#=%~+@,()'-]{1,64}$/i.test(raw)?raw:"an unrecognised service";
}
/** A period is repeated back only when it fits the short fixed shape a period is written in. */
function periodEcho(period:string|undefined):string|null{
  if(!period)return null;
  return /^[a-z0-9 .:_-]{1,32}$/i.test(period)?period:"an unrecognised period";
}
function namesComponent(name:unknown,component:string):boolean{
 if(typeof name!=='string')return false;
 // Whole token phrase only. No match inferred from provider-wide incident impact.
 return (' '+name.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()+' ').includes(' '+component.replace(/[^a-z0-9]+/g,' ').trim()+' ');
}

const MAX_PAGES = 5; // 500 incidents worst case; a full log can be longer, and then we fail closed.
const COUNTED_IMPACTS = new Set(["major", "critical"]);

interface Incident {
  id: string;
  name: string;
  impact: string;
  started_at: string;
  resolved_at: string | null;
}

function parsePeriod(raw: string | undefined): { days: number } | null {
  if (!raw) throw badRequest("MISSING_PARAM", "period is required: a number of days as Nd, e.g. 30d");
  // AUDIT S2: the contract's own example is "last 30 days", so accept the
  // natural phrasings too - "last N days", "past N days", "N days" - all
  // mapping to the same Nd window; bounds and refusals are unchanged.
  // A bare number is the same window: "30" is how a caller sends thirty days,
  // and refusing it answered "period not supported" with every scored field
  // null. "30 day", "30days", "p30d" and "P30D" are the same request too.
  const m = /^(?:p)?(?:(?:the\s+)?(?:last|past)\s+)?(\d{1,3})\s*(?:d|days?|day)?$/.exec(raw.trim().toLowerCase());
  if (!m) return null;
  const days = Number(m[1]);
  if (days < 1 || days > 90) return null;
  return { days };
}

// Calendar description only, never an observation window for uptime arithmetic.
export function slaCalendarDays(raw:string|undefined):number|null {
 const match=/^Q([1-4])\s+(\d{4})$/i.exec(raw?.trim()??'');if(!match)return null;
 const year=Number(match[2]);if(year<1000||year>9999)return null;
 const month=(Number(match[1])-1)*3;
 return (Date.UTC(year,month+3,1)-Date.UTC(year,month,1))/86400000;
}

async function fetchPage(host: string, page: number): Promise<{ body: string; fetchedAt:string; incidents: Incident[] }> {
  const url = `https://${host}/api/v2/incidents.json?per_page=100&page=${page}`;
  let got;try{got=await readSlaBody(url,host,UA,SOURCE_TIMEOUT_MS);}catch(error){
    if((error as {code?:unknown})?.code==='STATUSPAGE_CAPACITY')throw new SlaLimitation('STATUSPAGE_CAPACITY','this read was held back by our own pacing queue and did not complete, so no uptime is measured for this window');
    throw new SlaLimitation('STATUSPAGE_UNREACHABLE','the statuspage incident source could not be read, so no uptime is measured for this window');}
  const body=got.raw;
  let parsed: { incidents?: Incident[] };
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SlaLimitation("STATUSPAGE_MALFORMED", "the statuspage body was not readable statuspage JSON, so no uptime is measured");
  }
  if (!Array.isArray(parsed.incidents)) {
    throw new SlaLimitation("STATUSPAGE_MALFORMED", "the statuspage body carried no incidents array, so no uptime is measured");
  }
  for (const i of parsed.incidents) {
    if (typeof i.started_at !== "string" || Number.isNaN(Date.parse(i.started_at))) {
      throw new SlaLimitation("STATUSPAGE_MALFORMED", "an incident carried no parseable start time, so no uptime is computed from partial data");
    }
  }
  return { body, fetchedAt:got.fetchedAt, incidents: parsed.incidents };
}

/** Union of intervals [startMs, endMs], clipped to [winStart, winEnd]; returns covered ms. */
function coveredMs(intervals: [number, number][], winStart: number, winEnd: number): number {
  const clipped = intervals
    .map(([s, e]) => [Math.max(s, winStart), Math.min(e, winEnd)] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let curS = 0;
  let curE = -1;
  for (const [s, e] of clipped) {
    if (s > curE) {
      if (curE >= 0) covered += curE - curS;
      curS = s;
      curE = e;
    } else if (e > curE) {
      curE = e;
    }
  }
  if (curE >= 0) covered += curE - curS;
  return covered;
}

async function monthlyUptime(service:string,host:string,component:string|null,cal:CalendarMonth,aliasName:string,periodText:string):Promise<{envelope:Record<string,unknown>}|{reason:string}>{
  const now=Date.now(),start=monthStartMs(cal),end=monthEndMs(cal);
  if(end>now)return {reason:'the month is not complete yet (only full past UTC months are supported)'};
  if(component)return {reason:'the vendor history lists no components per incident, so a component filter cannot be applied'};
  const prev:CalendarMonth=cal.month===0?{year:cal.year-1,month:11}:{year:cal.year,month:cal.month-1};
  const pages=[...new Set([historyPageFor(cal,now),historyPageFor(prev,now)])];
  if(pages.some(p=>p<1||p>60))return {reason:'the month is outside the history range this endpoint reads'};
  const groups:any[]=[],bodies:{url:string;fetched_at:string;body:string}[]=[];
  for(const page of pages){
   const url=`https://${host}/history.json?page=${page}`;
   let got;try{got=await readSlaBody(url,host,UA,SOURCE_TIMEOUT_MS);}catch(error){
    if((error as {code?:unknown})?.code==='STATUSPAGE_CAPACITY')return {reason:'the history read was held back by our own pacing queue and did not complete'};
    return {reason:'the vendor history page could not be read'};}
   const need=[cal,prev].filter(c=>historyPageFor(c,now)===page);
   const parsed=readHistoryPage(got.raw,page,need);
   if(!parsed.ok)return {reason:parsed.reason};
   groups.push(...parsed.groups);bodies.push({url,fetched_at:got.fetchedAt,body:got.raw});
  }
  const found=countedIncidents(groups,[prev,cal]);
  if(!found.ok)return {reason:found.reason};
  const overlap=found.incidents.filter(i=>i.end>start&&i.start<end);
  const byImpactText=Object.entries(found.byImpact).map(([k,v])=>`${v} ${k}`).join(', ')||'none';
  // A month with no listed incident is 100% under the disclosed rule, not a refusal: the note records why the
  // window carries no downtime rather than leaving a bare number.
  const liveness=overlap.length===0?'no incident is listed for this month, so the window carries no downtime under the disclosed rule':null;
  const downtimeMs=coveredMs(overlap.map(i=>[i.start,i.end] as [number,number]),start,end);
  const uptime=Math.round(Math.max(0,Math.min(100,((end-start-downtimeMs)/(end-start))*100))*10000)/10000;
  const asOf=new Date(now).toISOString(),days=(end-start)/86400000,downtimeMin=Math.round(downtimeMs/60000);
  const monthName=new Date(start).toLocaleString('en-US',{month:'long',year:'numeric',timeZone:'UTC'});
  const cmp=compareTarget(aliasName,'calendar_month',null,days);const tgt='target' in cmp?cmp.target:undefined;const targetPct='pct' in cmp?cmp.pct:null;const withheld='reason' in cmp?cmp.reason:null;  const met0m=targetPct===null?null:uptime>=targetPct;const negWithheldM=met0m===false&&tgt?.excludes_components_or_excused?`the published ${targetPct}% commitment excludes ${tgt.excludes_components_or_excused}, and this figure counts every incident the status page lists with no component filter and no excused-downtime exclusion, so it is at or below the quantity the clause defines: a met target is stated as compliant, a shortfall is not stated as a contractual miss`:null;const met=negWithheldM?null:met0m;const negWithheld=negWithheldM;
  // The target clause states the outcome, so it is only written when the outcome is stated. When met is null the
  // shortfall is withheld, and a clause built anyway would state the miss in prose inside the sentence that
  // withholds the verdict - the false claim moved rather than removed.
  const targetClause=targetPct===null||met===null?'':` - against the ${targetPct}% monthly uptime target ${service} publishes, the SLA was ${met?'met':`missed by ${(targetPct-uptime).toFixed(4)} points`}`;
  const evidence=JSON.stringify({service,host,period:periodText,month:monthName,window_start:new Date(start).toISOString(),window_end:new Date(end).toISOString(),source:'public history.json pages',downtime_rule:'downtime = union of every listed incident interval except scheduled maintenance, whatever its impact level, clipped to the UTC calendar month; incidents listed under the previous month are read so an incident crossing into the month counts only its overlap, and an entry listed under both months is counted once (deduped by name and interval); a month that lists no incident is 100%; the count is what the vendor listed, not a measurement of user-visible downtime',previous_month_read_for_overlap:true,counted_by_impact:found.byImpact,maintenance_excluded:found.excluded,liveness,assumption:'an incident that started before the previous month is not read',counted_incidents:overlap.map(i=>({name:i.name,impact:i.impact,start:new Date(i.start).toISOString(),end:new Date(i.end).toISOString()})),excluded_listed_incidents:found.excluded,downtime_minutes:downtimeMin,window_minutes:days*1440,uptime_pct:uptime,sla_target:tgt?{pct:targetPct,plan:tgt.plan,url:tgt.url,clause:tgt.clause,window:tgt.window,clause_scope:tgt.clause_scope,read_at:'2026-12-05'}:null,comparison_withheld_reason:withheld,compliant:met,upstream_pages:bodies,honesty:'uptime_pct derives only from the vendor published incident history under the disclosed rule at minute precision; sla_target_pct and compliant are null',fetched_at:asOf});
  const upstreamDesc=`statuspage.io public history https://${host}/history.json (${bodies.length} page(s), fetched ${asOf})`;
  const receipt=makeReceipt(INTENT,upstreamDesc.slice(0,500),evidence,'keyless public statuspage history JSON; exact pages embedded');receipt.fetched_at=asOf;
  try{await saveReceipt(receipt,evidence);}catch{throw new SlaLimitation('RECEIPT_PERSIST_FAILED','the measurement could not be stored as evidence, so no value is claimed for it');}
  const answer=`${service}: ${uptime}% uptime for ${monthName}, ${downtimeMin} minutes across ${overlap.length} incident${overlap.length===1?'':'s'} the vendor listed for that month${targetClause}. The rule, disclosed: this counts what the vendor's public statuspage history lists, whatever impact level it gave it - an incident the vendor labelled impact \"none\" is in the count because it is in the feed - and it is not a measurement of user-visible downtime. Scheduled maintenance is excluded${found.excluded?` (${found.excluded} entr${found.excluded===1?'y':'ies'} excluded)`:''}. A month that lists no incident is 100%. Times are minute precision, and an incident that started more than one month before the target month is not read.${withheld?` sla_target_pct and compliant are NOT stated: ${withheld}.`:''}${negWithheld?` sla_target_pct ${targetPct} from its published target; compliant is NOT stated: ${negWithheld}.`:''}`;
  return {envelope:withAnswerClass(envelope(INTENT,{service,component_requested:null,component_filtered:false,period:periodText,period_days:days,uptime_pct:uptime,status:'found',uptime_semantics:'incident-history estimate, not measured availability or component uptime history',sla_target_pct:targetPct,compliant:met,counted_incidents:overlap.length,downtime_minutes:downtimeMin,summary:`${service} ${uptime}% uptime over ${monthName} per the disclosed every-listed-incident rule (${overlap.length} counted incidents, ${downtimeMin} minutes down); ${withheld?`sla_target_pct/compliant not stated: ${withheld}`:(met===null?`compliant withheld: ${negWithheld}`:`against the published ${targetPct}% target it is ${met?'compliant':'NOT compliant'}`)}`},receipt,{answer,verdict:'verified',confidence:0.85,source:upstreamDesc}),INTENT,{service_bound:true,alias_name:aliasName,window_covered:true})};
}

async function handleSlaComplianceInternal(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  // The names the answer advertises are the names read here: an alias the prose
  // offers and the handler ignores sends a caller round the same loop.
  const serviceInput = param(query, "service", "name", "host", "url")?.trim().toLowerCase();
  if (!serviceInput) {
    // A request that names no service answers with the measured-nothing
    // envelope, not a 400: a 4xx on a shape a caller plausibly sends counts as
    // no answer at all.
    return missingParamAnswer(INTENT, "service", ["service", "name", "host", "url"],
      `send the service to check, one of ${Object.keys(STATUSPAGES).join(", ")}`,
      { service: null, uptime_pct: null, sla_target_pct: null, compliant: null, period: null });
  }
  // The limit measures what is echoed, not the raw input: a pasted browser URL is
  // long by nature and must not turn an accepted shape into a refusal.
  const service = echoableService(serviceInput);
  // A service name past the length this intent binds is answered, not refused: a
  // 400 on a shape a caller plausibly sends counts as no answer at all. The name is
  // not shortened - a shortened name is a different service - so the limitation
  // reports the measured length and echoes nothing of the name.
  if (service.length > 64) throw new SlaLimitation("INVALID_SERVICE", `the service name is ${service.length} characters and this intent binds a service name of at most 64 characters; the name was not shortened, because a shortened name is a different service, and no status page was read for it`);
  // The length cap is not a character gate: a short value can still be text we should not
  // repeat, so the echoed service goes through the same fixed set as the period.
  const serviceShown = serviceEcho(service) ?? "an unrecognised service";
  const periodRaw = param(query, "period", "window", "days");
  if (periodRaw === undefined || periodRaw.trim() === "") {
    return missingParamAnswer(INTENT, "period", ["period", "window", "days"],
      "send the period to measure: a number of days as 30, 30d, p30 or p30d, or \"last 30 days\" or \"last 30\"",
      { service:serviceShown, uptime_pct: null, sla_target_pct: null, compliant: null, period: null });
  }
  // Every place this handler repeats the period to the caller goes through periodEcho:
  // a period that does not fit the short fixed shape is replaced by fixed wording that
  // carries no length, so a slightly-too-long period and a 10,000-character one read the
  // same and neither is echoed back.
  const periodDisplay = periodEcho(periodRaw.trim()) ?? "an unrecognised period";
  const resolvedPeriod = parsePeriod(periodRaw);
  const days = resolvedPeriod?.days;
  const {host,component}=parseSlaService(serviceInput);
  const aliasName=Object.entries(STATUSPAGES).find(([,h])=>h===host)?.[0]??'none';
  let monthRefusal:string|null=null;
  const calMonth=host&&days===undefined?parseCalendarMonth(periodRaw):null;
  if(host&&calMonth){
    const monthly=await monthlyUptime(serviceShown,host,component,calMonth,aliasName,periodDisplay);
    if('envelope' in monthly)return monthly.envelope;
    monthRefusal=monthly.reason;
  }
  if (!host || days === undefined) {
    const calendarDays=slaCalendarDays(periodRaw);
    const periodDays=days??calendarDays;
    const at=new Date().toISOString();
    const status=!host?'not_found':'unknown';
    const reason=!host?'No verified statuspage binding; no guessed hostname or external lookup'+(calendarDays!==null?'; calendar period length only, not measured uptime':''):
      (monthRefusal?'Calendar month '+periodDisplay+' was not computed: '+monthRefusal+'. No uptime arithmetic performed':'Period is not a supported rolling 1-90 day observation window. No complete calendar-period source window was established; no uptime arithmetic performed')+(calendarDays!==null?'; calendar period length only':'');
    const period=days===undefined?periodDisplay:`${days}d`;
    const evidence=JSON.stringify({service,period,period_days:periodDays??null,status,source_resolution:reason,checked_at:at});
    const receipt=makeReceipt(INTENT,'local:verified-statuspage-bindings',evidence,'No supported observation window; no uptime observation');receipt.fetched_at=at;
    try{await saveReceipt(receipt,evidence);}catch{throw new SlaLimitation('RECEIPT_PERSIST_FAILED','the binding-check evidence could not be stored, so no value is claimed for it');}
    // The finding first, in one plain declarative sentence: uptime over the
    // requested window is not measured here, and the reason follows. Unknown is
    // stated as unknown, never as zero and never as fully operational.
    const answer=`${serviceShown}: uptime over the requested period is not measured here, and no SLA target or compliance verdict is claimed for it. ${reason}. Unknown is not zero and not fully operational.`;
    return withAnswerClass(envelope(INTENT,{service:serviceShown,period,period_days:periodDays??null,status,uptime_pct:null,sla_target_pct:null,compliant:null,summary:answer},receipt,{answer,verdict:'unverified',confidence:0,source:'Verified statuspage binding list only; no provider observation'}),INTENT,{service_bound:!!host,alias_name:aliasName});
  }
  const summaryUrl=`https://${host}/api/v2/summary.json`;
  let summaryBody:string,summaryFetchedAt:string, summary:any;
  try {
    const got=await readSlaBody(summaryUrl,host,UA,2500);summaryBody=got.raw;summaryFetchedAt=got.fetchedAt;summary=JSON.parse(summaryBody);
    if(!summary.page || typeof summary.page.id!=='string' || !Array.isArray(summary.components))throw new Error('missing page/components');
    const declared=new URL(summary.page.url);if(!['https:','http:'].includes(declared.protocol)||declared.hostname!==host||declared.username||declared.password||declared.port)throw new Error('wrong statuspage identity');
    // Some provider metadata declares http while the actual fetch uses HTTPS.
    declared.protocol='https:';summary.page.url=declared.toString();
  }catch (error) {
    if((error as {code?:unknown})?.code==='STATUSPAGE_CAPACITY')throw new SlaLimitation('STATUSPAGE_CAPACITY','this read was held back by our own pacing queue and did not complete, so no uptime is measured');
    throw new SlaLimitation('STATUSPAGE_MALFORMED','the verified statuspage summary could not be read or had an inconsistent identity, so no uptime is measured');}
  const now = Date.now();
  const asOf = new Date(now).toISOString();
  const winStart = now - days * 86400_000;

  // Page the incident log until it reaches older than the window (or ends).
  const bodies: string[] = [],pageFetchedAt:string[]=[];
  const incidents: Incident[] = [];
  let coveredHistory = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await fetchPage(host, page);
    bodies.push(got.body);pageFetchedAt.push(got.fetchedAt);
    incidents.push(...got.incidents);
    const oldest = got.incidents.length ? Date.parse(got.incidents[got.incidents.length - 1].started_at) : now;
    if (got.incidents.length === 0 || oldest <= winStart) {
      coveredHistory = got.incidents.length === 0 || oldest <= winStart;
      break;
    }
  }
  if (!coveredHistory) {
    throw new SlaLimitation(
      "INCIDENT_LOG_SHALLOW",
      `the incident log did not reach back ${days} days within ${MAX_PAGES} pages, so uptime over a partial window is not computed`,
    );
  }

  const componentIncidents=component?incidents.filter(i=>namesComponent(i.name,component)):incidents;
  const componentDisclosure=component?`Component filter: only incident titles naming "${component}" as a whole phrase count; ${componentIncidents.length} matching log entries, zero counted incidents if none name it. This is not measured component availability. `:"Service-wide incident log; no component filter. ";
  const counted = componentIncidents.filter((i) => COUNTED_IMPACTS.has(i.impact) && Date.parse(i.started_at) < now && (i.resolved_at === null || Date.parse(i.resolved_at) > winStart));
  const excluded = componentIncidents.filter((i) => !COUNTED_IMPACTS.has(i.impact) && Date.parse(i.started_at) < now && (i.resolved_at === null || Date.parse(i.resolved_at) > winStart));
  // A component filter that matches nothing that counts in the window is an absence of measurement,
  // not a perfect score. The incident log lists incidents, not availability: a window in which the
  // component is never named says nothing about its uptime, and 100% would be a claim the source
  // never made - the same error as reading "no incident listed" as "stayed up" for a component the
  // log does not address. Only the component path is affected; a service-wide window with no counted
  // incident keeps its disclosed 100%, because there the log is addressing the whole service.
  if (component !== null && counted.length === 0) {
    const reason = `no incident that counts toward downtime in this window names "${component}" (${componentIncidents.length} log entr${componentIncidents.length === 1 ? 'y' : 'ies'} named it, none counted in the window), so no uptime is measured for it; a window in which a component is never named is not evidence that it stayed up`;
    const evidence = JSON.stringify({
      service: serviceShown, host, component_requested: component, component_filtered: true, component_filter_scope: componentDisclosure,
      period_days: days, window_start: new Date(winStart).toISOString(), window_end: asOf,
      source: 'public incidents.json pages',
      component_match: { log_entries_naming_component: componentIncidents.length, counted_in_window: 0 },
      downtime_rule: 'downtime = union of [started_at, resolved_at-or-now] for statuspage impact major|critical, clipped to the window; minor/none degradations excluded and counted separately',
      uptime_pct: null, counted_incidents: 0, reason, checked_at: asOf, upstream_pages: bodies,
    });
    const upstreamDesc = `statuspage.io incident log https://${host}/api/v2/incidents.json (${bodies.length} page(s), fetched ${asOf})`;
    const receipt = makeReceipt(INTENT, upstreamDesc.slice(0, 500), evidence, 'No uptime observation for the requested component; no counted incident names it in this window');
    receipt.fetched_at = asOf;
    try {
      await saveReceipt(receipt, evidence);
    } catch {
      throw new SlaLimitation('RECEIPT_PERSIST_FAILED', 'the component check could not be stored as evidence, so no value is claimed for it');
    }
    const answer = `${serviceShown}: no uptime is stated for the component "${component}" over the last ${days} days as of ${asOf}. ${reason}. ${componentDisclosure}sla_target_pct and compliant are null with it. Unknown is not zero and not fully operational.`;
    return withAnswerClass(envelope(INTENT, {
      service: serviceShown,
      component_requested: component, component_filtered: true, component_filter_scope: componentDisclosure,
      period: `${days}d`,
      uptime_pct: null,
      status: 'unknown',
      uptime_semantics: 'incident-log estimate, not measured availability or component uptime history',
      sla_target_pct: null,
      compliant: null,
      counted_incidents: 0,
      downtime_minutes: null,
      summary: `${serviceShown}: no uptime stated for component "${component}" over ${days}d - no counted incident names it in the window`,
    }, receipt, { answer, verdict: 'unverified', confidence: 0, source: upstreamDesc }), INTENT, { service_bound: true, alias_name: aliasName, window_covered: true });
  }
  const intervals = counted.map((i) => [Date.parse(i.started_at), i.resolved_at ? Date.parse(i.resolved_at) : now] as [number, number]);
  const downtimeMs = coveredMs(intervals, winStart, now);
  const windowMs = now - winStart;
  const uptimePct = Math.max(0, Math.min(100, ((windowMs - downtimeMs) / windowMs) * 100));
  const uptimeRounded = Math.round(uptimePct * 10000) / 10000;

  const countedList = counted
    .filter((i) => Date.parse(i.started_at) >= winStart || (i.resolved_at && Date.parse(i.resolved_at) > winStart))
    .map((i) => ({ name: i.name, impact: i.impact, started_at: i.started_at, resolved_at: i.resolved_at }));
  // The calendar-month path already consulted the published-target table; this path did
  // not, so a vendor we hold a verbatim clause for still answered nulls. One table, both
  // paths. A vendor outside it keeps nulls by design: a threshold we do not hold would be
  // invented, not observed. A component-filtered measurement is not compared to a
  // platform-wide target either, because the two measure different things.
  const cmp = compareTarget(aliasName, 'rolling_days', component, days);
  const tgt = 'target' in cmp ? cmp.target : undefined;
  const targetPct = 'pct' in cmp ? cmp.pct : null;
  const withheld = 'reason' in cmp ? cmp.reason : null;
  const met0 = targetPct === null ? null : uptimeRounded >= targetPct;
  // A clause that excludes components or excused downtime defines a quantity at or above what a
  // whole-status-page figure measures, so a shortfall here is not necessarily a contractual miss.
  // State the positive direction and withhold the negative, naming what the clause excludes.
  const negWithheld = met0 === false && tgt?.excludes_components_or_excused
    ? `the published ${targetPct}% commitment excludes ${tgt.excludes_components_or_excused}, and this figure counts every incident the vendor's status page lists with no component filter and no excused-downtime exclusion, so it is at or below the quantity the clause defines: a met target is stated as compliant, a shortfall is not stated as a contractual miss`
    : null;
  const met = negWithheld ? null : met0;
  const evidence = JSON.stringify({
    service:serviceShown, host, component_requested:component,component_filtered:component!==null,component_filter_scope:componentDisclosure, summary_url:summaryUrl, summary_raw_body:summaryBody,summary_fetched_at:summaryFetchedAt,incident_pages_fetched_at:pageFetchedAt, components:summary.components, period_days: days, window_start: new Date(winStart).toISOString(), as_of: asOf,
    downtime_rule: "downtime = union of [started_at, resolved_at-or-now] for statuspage impact major|critical, clipped to the window; minor/none degradations excluded and counted separately",
    counted_incidents: countedList,
    excluded_degradations: excluded.length,
    downtime_minutes: Math.round(downtimeMs / 60000 * 100) / 100,
    window_minutes: days * 1440,
    uptime_pct: uptimeRounded,
    upstream_pages: bodies,
    sla_target: tgt ? { pct: targetPct, plan: tgt.plan, url: tgt.url, clause: tgt.clause, window: tgt.window, clause_scope: tgt.clause_scope, read_at: '2026-12-05' } : null,
    comparison_withheld_reason: withheld,
    compliant: met,
    honesty: tgt
      ? "uptime_pct derives only from the vendor's own published incident log under the disclosed rule; sla_target_pct comes from the vendor's own published page with its clause quoted verbatim, and compliant is uptime_pct >= sla_target_pct, stated only where the measurement window and the measurement scope both match what the clause defines"
      : "uptime_pct derives only from the vendor's own published incident log under the disclosed rule; sla_target_pct and compliant are null, and comparison_withheld_reason says which of window, scope or plan does not match what the clause defines - the guard runs in both directions, so a platform-wide figure is not compared to a component-scoped commitment either",
    fetched_at: asOf,
  });
  const upstreamDesc = `statuspage.io incident log https://${host}/api/v2/incidents.json (${bodies.length} page(s), fetched ${asOf})`;
  const receipt = makeReceipt(INTENT, upstreamDesc.slice(0, 500), evidence, "keyless public statuspage JSON; exact upstream pages embedded");
  receipt.fetched_at = asOf;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw new SlaLimitation("RECEIPT_PERSIST_FAILED", "the measurement could not be stored as evidence, so no value is claimed for it");
  }

  const downtimeMin = Math.round(downtimeMs / 60000);
  const targetProse = targetPct !== null
    ? (met === null
      ? `sla_target_pct ${targetPct} from its published target (${tgt!.plan}, clause read 2026-12-05); compliant is null: ${negWithheld}.`
      : `Against its published ${targetPct}% target (${tgt!.plan}, clause read 2026-12-05) it is ${met?'compliant':'NOT compliant'}: sla_target_pct ${targetPct}, compliant ${met}.`)
    : `sla_target_pct and compliant are null: ${withheld}.`;
  const answer =
    `${service} has ${uptimeRounded}% incident-log estimated uptime over the last ${days} days as of ${asOf}. ${targetProse} ` +
    componentDisclosure +
    `Under this disclosed rule (source bodies cached up to 5 minutes), downtime counts only major/critical incidents from its statuspage.io log (${countedList.length} such incident(s), ~${downtimeMin} minutes); ` +
    `${excluded.length} minor/none degradation(s) are excluded from downtime.`;
  return withAnswerClass(envelope(INTENT, {
    service:serviceShown,
    component_requested:component,component_filtered:component!==null,component_filter_scope:componentDisclosure,
    period: `${days}d`,
    uptime_pct: uptimeRounded,
    status: "found",
    components: summary.components.map((c:any)=>({id:c.id,name:c.name,status:c.status,updated_at:c.updated_at})),
    source_fetched_at:{summary:summaryFetchedAt,incident_pages:pageFetchedAt},
    source_cache_max_age_seconds:300,
    uptime_semantics: "incident-log estimate, not measured availability or component uptime history",
    sla_target_pct: targetPct,
    compliant: met,
    counted_incidents: countedList.length,
    excluded_degradations: excluded.length,
    downtime_minutes: downtimeMin,
    summary: `${service} ${uptimeRounded}% uptime over ${days}d per the disclosed major/critical-only rule (${countedList.length} counted incidents); `+(targetPct!==null?(met===null?`compliant withheld: ${negWithheld}`:`against the published ${targetPct}% target (${tgt!.plan}) it is ${met?'compliant':'NOT compliant'}.`):`sla_target_pct/compliant withheld: ${withheld}`),
  }, receipt, { answer, verdict: "verified", confidence: 0.85, source: upstreamDesc }),INTENT,{service_bound:true,alias_name:aliasName,window_covered:true});
}

export async function handleSlaCompliance(q:Record<string,string|undefined>):Promise<Record<string,unknown>> {
 const service=q.service?.trim().toLowerCase(),period=q.period?.trim();
 const serviceClass=!service?'missing':service.length>64?'invalid':/^https?:\/\//i.test(service)?'url':resolveSlaHost(service)?'bound':'unbound';
 let periodClass='missing';
 if(period){const m=/^(?:(?:the\s+)?(?:last|past)\s+)?(\d{1,3})\s*(?:d|days?)$/i.exec(period);periodClass=m&&Number(m[1])>=1&&Number(m[1])<=90?'rolling_days':/^Q[1-4]\s+\d{4}$|\b(?:january|february|march|april|may|june|july|august|september|october|november|december|month|quarter|year)\b|^\d{4}-\d{2}$/i.test(period)?'calendar':'unsupported';}
 const cls={sla_service_input_class:serviceClass,sla_period_input_class:periodClass};
 try{const out=await handleSlaComplianceInternal(q);return withAnswerClass(out,INTENT,{...answerDiagnostics(INTENT,out).answerClass,...cls});}
 catch(error){
  // The limitation sentence echoes the service only when it is within the length this
  // intent binds: a name past the limit is disclosed by its measured length, not repeated.
  // The period is caller text too: it is repeated only when it fits a short fixed shape a
  // period is written in, otherwise a fixed-wording fallback stands in for it, and the
  // fallback carries no length, so a 33-character period and a 10,000-character one read
  // exactly the same.
  if(error instanceof SlaLimitation)return withAnswerClass(slaLimitationAnswer(serviceEcho(service),periodEcho(period),error),INTENT,{...cls});
  if(error!==null&&typeof error==='object')withAnswerClass(error,INTENT,{...answerDiagnostics(INTENT,error).answerClass,...cls});throw error;}
}
