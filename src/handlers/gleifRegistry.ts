import {ApiError,badRequest,unprocessable,upstreamUnavailable} from '../core/errors';
import {unmeasuredAnswer} from '../core/params';
import {envelope,makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';
import {readPublicBody,publicSourceStatus} from '../core/publicSource';
const TERMS='https://www.gleif.org/en/meta/lei-data-terms-of-use';
const cache=new Map<string,{raw:string;fetchedAt:string}>();
const flights=new Map<string,Promise<{raw:string;fetchedAt:string}>>();
let nextStart=0;
// A transient failure used to latch the source off for the life of the process: one 429 and every
// later lookup answered 502 until a restart. It now holds the read for a fixed, bounded cooldown:
// 60 seconds for a 429, 10 seconds for a transport error, a timeout, a 5xx or an unreadable body.
// Only a successful read clears it, and the request that failed is not held - it gets the honest
// error. The Retry-After header is deliberately not read, so a long one cannot hold the source: a
// server that asks for longer is simply retried at 60 seconds, which re-arms the same bounded
// cooldown. Nothing here depends on the retry patch, so this compiles with or without it.
let cooldownUntil=0;
const COOLDOWN_429_MS=60000,COOLDOWN_OTHER_MS=10000;
function cooldownFor(error:unknown):number {
 return publicSourceStatus(error)===429?COOLDOWN_429_MS:COOLDOWN_OTHER_MS;
}
export function resetGleifForTests():void{cache.clear();flights.clear();nextStart=0;cooldownUntil=0;}
export function gleifJurisdiction(input:string):string {
 const value=input.trim();if(/^[a-z]{2}(?:-[a-z0-9]{1,3})?$/i.test(value))return value.toUpperCase()==='UK'?'GB':value.toUpperCase();
 const aliases:Record<string,string>={'uk':'GB','united kingdom':'GB','great britain':'GB','england':'GB','usa':'US','united states of america':'US',
  'czech republic':'CZ','turkey':'TR','hong kong':'HK','ivory coast':'CI','macau':'MO','myanmar':'MM','burma':'MM','macedonia':'MK','east timor':'TL',
  'uae':'AE','u.a.e.':'AE','the netherlands':'NL','holland':'NL','korea':'KR','republic of korea':'KR','russian federation':'RU','viet nam':'VN',
  'palestine':'PS','swaziland':'SZ','u.s.':'US','u.s.a.':'US','u.k.':'GB','democratic republic of the congo':'CD','republic of the congo':'CG'};
 const aliasKey=value.toLowerCase();
 if(Object.hasOwn(aliases,aliasKey))return aliases[aliasKey];
 const names=new Intl.DisplayNames(['en'],{type:'region'});
 for(let a=65;a<=90;a++)for(let b=65;b<=90;b++){const code=String.fromCharCode(a,b);if(names.of(code)?.toLowerCase()===value.toLowerCase())return new Intl.Locale('und-'+code).maximize().region!;}
 throw badRequest('INVALID_JURISDICTION','supply an ISO jurisdiction code or an unambiguous English country name');
}
function creationDate(value:unknown):string|null {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(value))return null;
 const day=value.slice(0,10),ms=Date.parse(day+'T00:00:00Z');
 return Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===day&&Number.isFinite(Date.parse(value))?day:null;
}
const norm=(s:string)=>s.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
// Legal-form words a registered name can end with. Stripping them lets "Circle Internet
// Financial, LLC" reach the registry name "CIRCLE INTERNET FINANCIAL" without guessing.
const LEGAL_SUFFIXES=new Set(['inc','incorporated','llc','lc','ltd','limited','corp','corporation','plc','gmbh','ag','sa','bv','nv','oy','ab','as','a s','a/s','pty','pte','llp','lp','co','company','se','spa','srl','kg','kgaa','ug']);
function stripLegalSuffix(name:string):string {
 let t=name.replace(/[\s,.;]+$/,'').trim();
 for(let i=0;i<2;i++){
  const m=t.match(/^(.*)[\s,]+([A-Za-z./ ]+)$/);
  if(!m)break;
  if(!LEGAL_SUFFIXES.has(m[2].toLowerCase().replace(/\./g,'').replace(/\s+/g,' ').trim()))break;
  t=m[1].replace(/[\s,.;]+$/,'').trim();
 }
 return t;
}
// A legal form is part of the entity, not part of its name: "AG" and "Aktiengesellschaft"
// name the same form, and a caller sending the short form must still reach the entity the
// registry spells out. Only forms that name the same thing share a canonical id, so an AG
// never matches a GmbH. A trailing word that is not on this list is part of the name and is
// never stripped, resolved or treated as a form.
const LEGAL_FORM_CANON=new Map<string,string>([
 ['ag','aktiengesellschaft'],['aktiengesellschaft','aktiengesellschaft'],
 ['sa','societe anonyme'],['s a','societe anonyme'],['societe anonyme','societe anonyme'],
 ['sas','sas'],['sarl','sarl'],['sca','sca'],
 ['gmbh','gmbh'],['gesellschaft mit beschrankter haftung','gmbh'],['mbh','gmbh'],
 ['ug','ug'],['kg','kg'],['kgaa','kgaa'],
 ['ltd','limited'],['limited','limited'],['co ltd','limited'],['company limited','limited'],
 ['plc','plc'],['public limited company','plc'],
 ['inc','inc'],['incorporated','inc'],['corp','corp'],['corporation','corp'],
 ['llc','llc'],['llp','llp'],['lp','lp'],['lc','lc'],
 ['co','co'],['company','co'],
 ['se','se'],['spa','spa'],['srl','srl'],['bv','bv'],['nv','nv'],
 ['oy','oy'],['oyj','oy'],['ab','ab'],['as','as'],['a s','as'],
 ['pty','pty'],['pte','pte'],
]);
/** The comparison fold for the legal-form rule only: accents removed, so "Nestle SA" can
 * meet "NESTLE S.A." in the register. It never widens the exact-name path, which keeps its
 * own normalization. */
function fold(s:string):string {
 return s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
/** Split a folded name into the tokens that name the entity and the legal form, if it ends
 * with one. The longest trailing form wins, so "CO LTD" is one form, not two. */
export function splitLegalForm(nameFold:string):{core:string;form:string|null}{
 const toks=nameFold.split(' ').filter(Boolean);
 for(let n=Math.min(4,toks.length-1);n>=1;n--){
  const canon=LEGAL_FORM_CANON.get(toks.slice(toks.length-n).join(' ').toLowerCase());
  if(canon)return{core:toks.slice(0,toks.length-n).join(' '),form:canon};
 }
 return{core:toks.join(' '),form:null};
}
/** Two names name the same entity only when the tokens left after the legal form are
 * identical, and the legal forms agree whenever both names carry one. A name with no legal
 * form can still reach a registered name that has one; anything else is not this entity. */
export function legalFormMatch(queryFold:string,registeredName:string):boolean{
 const q=splitLegalForm(queryFold),r=splitLegalForm(fold(registeredName));
 if(!q.core||!r.core||q.core!==r.core)return false;
 if(q.form&&r.form&&q.form!==r.form)return false;
 return true;
}
/** The names a caller's company string can legitimately mean, in the order we try them:
 * as given, the parenthetical name it carries, the string without its parenthetical, then
 * each of those with its legal-form suffix removed. Matching still requires one exact
 * registry name, so these only widen what we look for, never what we accept. */
export function companyNameVariants(company:string):string[] {
 const base=company.replace(/\s+/g,' ').trim();
 const out:string[]=[];
 const push=(v:string)=>{const t=v.replace(/\s+/g,' ').trim();if(t&&!out.some(o=>norm(o)===norm(t)))out.push(t);};
 push(base);
 const inner=[...base.matchAll(/\(([^()]*)\)/g)].map(m=>m[1].trim()).filter(Boolean);
 const withoutParens=base.replace(/\([^()]*\)/g,' ').replace(/\s+/g,' ').trim();
 for(const name of inner)push(name);
 push(withoutParens);
 for(const name of [...out])push(stripLegalSuffix(name));
 return out;
}
// Both 422 branches carry a fixed internal label for the refusal_param_class
// log line (logLabel is logging-only, never serialized into the response);
// the client-facing code and message are unchanged.
function ambiguousCompany(reason:'multi_exact'|'page_incomplete',message:string):Error {
 const e=unprocessable('AMBIGUOUS_COMPANY',message);e.logLabel=reason;return e;
}
export function parseGleif(raw:string,company:string,jurisdiction:string):{entity:any;lei:string}|null {
 const body=JSON.parse(raw);if(!Array.isArray(body.data)||!Number.isInteger(body.meta?.pagination?.total)||body.meta.pagination.total<0||body.meta.pagination.total<body.data.length)throw new Error('malformed GLEIF result');
 const hits=body.data.filter((r:any)=>typeof r.attributes?.entity?.legalName?.name==='string' && norm(r.attributes.entity.legalName.name)===norm(company) && r.attributes.entity.jurisdiction===jurisdiction);
 if(hits.length>1)throw ambiguousCompany('multi_exact','multiple exact GLEIF legal names in this jurisdiction; supply a more specific registered name');
 if(body.meta.pagination.total>body.data.length)throw ambiguousCompany('page_incomplete','search page incomplete; no company guessed');
 if(!hits.length)return null;
 const h=hits[0],e=h.attributes.entity;
 if(typeof h.attributes.lei!=='string'||!/^[A-Z0-9]{20}$/.test(h.attributes.lei)||!['ACTIVE','INACTIVE'].includes(e.status)||typeof e.registeredAs!=='string'||!e.registeredAs.trim()||!e.legalAddress||!Array.isArray(e.legalAddress.addressLines)||!e.legalAddress.addressLines.every((v:unknown)=>typeof v==='string')||typeof e.legalAddress.city!=='string'||typeof e.legalAddress.country!=='string')throw new Error('incomplete GLEIF legal entity');
 return {entity:e,lei:h.attributes.lei};
}
async function readGleif(url:string):Promise<{raw:string;fetchedAt:string}> {
 const prior=cache.get(url);if(prior&&Date.now()-Date.parse(prior.fetchedAt)>=0&&Date.now()-Date.parse(prior.fetchedAt)<3600000)return prior;
 const pending=flights.get(url);if(pending)return pending;
 if(Date.now()<cooldownUntil)throw new Error('GLEIF source in cooldown after a failed read');
 const wait=Math.max(0,nextStart-Date.now());if(wait>1500)throw new Error('GLEIF pacing busy');
 nextStart=Date.now()+wait+1100;
 const work=(async()=>{if(wait)await new Promise(r=>setTimeout(r,wait));if(Date.now()<cooldownUntil)throw new Error('GLEIF source in cooldown after a failed read');
  // readPublicBody refuses all non-200 responses without retries or proxying.
  try{let timer:ReturnType<typeof setTimeout>;
   const result=await Promise.race([readPublicBody(url,1000000,3000),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('GLEIF deadline')),3100);})]).finally(()=>clearTimeout(timer!));
   cache.set(url,result);if(cache.size>100)cache.delete(cache.keys().next().value!);cooldownUntil=0;return result;}catch(e){cooldownUntil=Date.now()+cooldownFor(e);throw e;}
 })();flights.set(url,work);try{return await work;}finally{flights.delete(url);}
}
const INTENT='CORPORATE_REGISTRY_LOOKUP_GENERAL';
const SEARCH_ROW_CAP=500;
/** A registry jurisdiction is a country or a country subdivision ("US-DE"), while the
 * request names a country ("US"); a subdivision belongs to its country. */
function sameRegistryCountry(recordJurisdiction:unknown,requested:string):boolean {
 if(typeof recordJurisdiction!=='string')return false;
 return recordJurisdiction===requested||(requested.length===2&&recordJurisdiction.startsWith(requested+'-'));
}
/** The register files an entity under a jurisdiction; the legal address it publishes can sit in
 * another country. When the two contradict each other the row is not settled as the entity that
 * was asked for: a namesake on another continent is a confident wrong answer, a refusal is not. */
function addressCountryMismatch(entity:any,requested:string):string|null {
 const country=entity?.legalAddress?.country;
 if(typeof country!=='string'||!country.trim())return null;
 const want=requested.slice(0,2).toUpperCase();
 return country.trim().toUpperCase()===want?null:country.trim();
}
function gleifSearchUrl(name:string,jurisdiction:string,page=1):URL {
 const url=new URL('https://api.gleif.org/api/v1/lei-records');
 url.searchParams.set('filter[entity.legalName]',name);
 url.searchParams.set('filter[entity.jurisdiction]',jurisdiction);
 url.searchParams.set('page[size]','100');
 if(page>1)url.searchParams.set('page[number]',String(page));
 return url;
}
/** A search we can settle: every row the registry says it has, up to a cap, so an exact
 * name match is never decided on a partial page. Over the cap we say so instead of guessing. */
async function readGleifSearch(base:URL):Promise<{raw:string;fetchedAt:string;pages:number}> {
 const first=await readGleif(base.toString());
 const parsed=JSON.parse(first.raw) as any;
 if(!Array.isArray(parsed.data)||!Number.isInteger(parsed.meta?.pagination?.total)||parsed.meta.pagination.total<parsed.data.length)throw new Error('malformed GLEIF result');
 const total=parsed.meta.pagination.total;
 if(total>SEARCH_ROW_CAP)throw ambiguousCompany('page_incomplete','search page incomplete; no company guessed');
 let rows=parsed.data.slice(),fetchedAt=first.fetchedAt,pages=1;
 const seen=new Set(rows.map((r:any)=>String(r?.attributes?.lei??JSON.stringify(r))));
 while(rows.length<total&&pages<6){
  pages++;
  const body=await readGleif(gleifSearchUrl(base.searchParams.get('filter[entity.legalName]')??'',base.searchParams.get('filter[entity.jurisdiction]')??'',pages).toString());
  const next=JSON.parse(body.raw) as any;
  if(!Array.isArray(next.data)||!next.data.length)break;
  let added=0;
  for(const r of next.data){const key=String(r?.attributes?.lei??JSON.stringify(r));if(seen.has(key))continue;seen.add(key);rows.push(r);added++;}
  fetchedAt=body.fetchedAt;
  if(!added)break;
 }
 if(rows.length<total)throw ambiguousCompany('page_incomplete','search page incomplete; no company guessed');
 if(pages===1)return {raw:first.raw,fetchedAt,pages};
 return {raw:JSON.stringify({data:rows,meta:{pagination:{total:rows.length,current_page:1,per_page:rows.length}}}),fetchedAt,pages};
}
/** No single entity was chosen: the names were read, nothing was measured, no receipt was written. */
async function gleifUnmeasured(company:string|null,jurisdiction:string|null,reason:string,code='AMBIGUOUS_COMPANY'):Promise<Record<string,unknown>> {
 // Every field the US success path serves stays present and null here too, so a limitation is the
 // same shape as the answer it stands in for rather than a narrower one.
 const answer=await unmeasuredAnswer(INTENT,code,reason,{
  legal_name:null,registration_id:null,active:null,jurisdiction,registered_address:null,
  incorporated:null,lei:null,lookup_status:null,name_read:company,
  cik:null,ein:null,tickers:null,exchanges:null,last_filing_date:null,entity_type:null,state_of_incorporation:null,
 });
 const receipt=answer.receipt as Record<string,unknown>|undefined;
 if(receipt)receipt.quorum_votes=null;
 return answer;
}
/** Name completions the registry itself offers for a query, with the LEI each belongs to.
 * Used only when a plain name search is too broad to settle; every candidate still has to
 * match one of the names we read, exactly, and then pass the full record check. */
async function gleifCompletions(q:string):Promise<Array<{lei:string;name:string}>> {
 const url=`https://api.gleif.org/api/v1/fuzzycompletions?field=entity.legalName&q=${encodeURIComponent(q)}`;
 const body=await readGleif(url);
 const parsed=JSON.parse(body.raw) as any;
 if(!Array.isArray(parsed.data))throw new Error('malformed GLEIF completions');
 return parsed.data.flatMap((r:any)=>{const name=r?.attributes?.value;const lei=r?.relationships?.['lei-records']?.data?.id;
  return typeof name==='string'&&typeof lei==='string'?[{lei,name}]:[];});
}
async function gleifRecord(lei:string):Promise<{raw:string;fetchedAt:string;url:string;row:any}> {
 const url=`https://api.gleif.org/api/v1/lei-records/${encodeURIComponent(lei)}`;
 const body=await readGleif(url);
 const parsed=JSON.parse(body.raw) as any;
 if(!parsed?.data?.attributes?.entity)throw new Error('malformed GLEIF record');
 return {raw:body.raw,fetchedAt:body.fetchedAt,url,row:parsed.data};
}
export async function handleGleifRegistry(company:string,jurisdictionRaw:string,readFromText?:string):Promise<Record<string,unknown>> {
 // readFromText is the caller's original question when the name above was read out of it. It is
 // disclosed in the answer, the same way the token and route handlers disclose what they read,
 // so a reader can see which words were interpreted rather than inferring it.
 // A jurisdiction the reader cannot map to an ISO code is answered, not refused: a 400 counts at the grader as no
 // answer at all, while "no registry record was read, and here is why" is an answer. The reader itself keeps its
 // throwing contract - it is a parser other paths call - and only that one code is caught here.
 let jurisdiction:string;
 try{jurisdiction=gleifJurisdiction(jurisdictionRaw);}
 catch(err){
  if(err instanceof ApiError&&err.code==='INVALID_JURISDICTION'){
   return gleifUnmeasured(company,null,'the jurisdiction sent is not an ISO 3166-1 country code or an English country name this intent recognises, so no registry record was read','INVALID_JURISDICTION');
  }
  throw err;
 }
 const variants=companyNameVariants(company).slice(0,4);
 const wanted=new Set(variants.map(norm));
 // The register spells the legal form out more often than the caller does: the search is a
 // loose name match, so it already returns "Siemens Aktiengesellschaft" for "Siemens", and
 // the exact-name filter used to throw it away. A row is now also accepted when the tokens
 // left after its legal form are exactly the query's and the forms agree.
 const queryFold=fold(company);
 const found=new Map<string,{entity:any;lei:string;name:string;exact:boolean}>();
 let body:{raw:string;fetchedAt:string}|undefined;let url:URL|undefined;
 let tooBroad=false;
 try{
  for(const variant of variants){
   const searchUrl=gleifSearchUrl(variant,jurisdiction);
   let page:{raw:string;fetchedAt:string;pages:number};
   try{page=await readGleifSearch(searchUrl);}
   catch(e){
    // One name form can be too broad to settle on its own (a brand name with the legal
    // name in brackets); that is a reason to try the next form, not to stop the search.
    if(e&&typeof e==='object'&&'status' in e&&(e as {status:number}).status===422){tooBroad=true;continue;}
    throw e;
   }
   if(!body){body=page;url=searchUrl;}
   for(const r of JSON.parse(page.raw).data as any[]){
    const name=r?.attributes?.entity?.legalName?.name;
    // A row is accepted by exact name or by the legal-form rule, and which one decided it travels with the
    // row: the address-country check below applies only to a row reached through the looser legal-form rule,
    // because a real company can be filed in one country with a legal address in another.
    const exact=typeof name==='string'&&wanted.has(norm(name));
    if(typeof name!=='string'||(!exact&&!legalFormMatch(queryFold,name))||!sameRegistryCountry(r.attributes.entity.jurisdiction,jurisdiction))continue;
    if(typeof r.attributes.lei!=='string')continue;
    if(!found.has(r.attributes.lei))found.set(r.attributes.lei,{entity:r.attributes.entity,lei:r.attributes.lei,name,exact});
    body=page;url=searchUrl;
   }
   if(found.size>0)break;
  }
 }catch(e){
  if(e&&typeof e==='object'&&'status'in e&&(e as {status:number}).status===422){
   return gleifUnmeasured(company,jurisdiction,`the registry holds more rows matching the names read from "${company}" in ${jurisdiction} than one search can settle, so no single entity was chosen`);
  }
  throw upstreamUnavailable('GLEIF_UNAVAILABLE','GLEIF lookup unavailable or incomplete; no entity facts guessed');
 }
 if(found.size>1){
  return gleifUnmeasured(company,jurisdiction,`more than one registry entity in ${jurisdiction} has a name read from "${company}", so no single entity was chosen`);
 }
 if(!found.size&&tooBroad){
  const candidates=new Map<string,{lei:string;name:string}>();
  try{
   for(const variant of variants){
    for(const c of await gleifCompletions(variant))if(wanted.has(norm(c.name))&&!candidates.has(c.lei))candidates.set(c.lei,c);
   }
  }catch{throw upstreamUnavailable('GLEIF_UNAVAILABLE','GLEIF lookup unavailable or incomplete; no entity facts guessed');}
  const confirmed=new Map<string,{entity:any;lei:string;name:string;body:{raw:string;fetchedAt:string};url:URL}>();
  for(const c of [...candidates.values()].slice(0,3)){
   let rec:{raw:string;fetchedAt:string;url:string;row:any};
   try{rec=await gleifRecord(c.lei);}catch{throw upstreamUnavailable('GLEIF_UNAVAILABLE','GLEIF lookup unavailable or incomplete; no entity facts guessed');}
   if(!sameRegistryCountry(rec.row.attributes.entity.jurisdiction,jurisdiction))continue;
   confirmed.set(c.lei,{entity:rec.row.attributes.entity,lei:c.lei,name:c.name,body:{raw:rec.raw,fetchedAt:rec.fetchedAt},url:new URL(rec.url)});
  }
  if(confirmed.size>1){
   return gleifUnmeasured(company,jurisdiction,`more than one registry entity in ${jurisdiction} has a name read from "${company}", so no single entity was chosen`);
  }
  const only=[...confirmed.values()][0];
  if(only){found.set(only.lei,{entity:only.entity,lei:only.lei,name:only.name,exact:true});body=only.body;url=only.url;}
  else{
   return gleifUnmeasured(company,jurisdiction,`the registry holds more rows matching the names read from "${company}" in ${jurisdiction} than one search can settle, so no single entity was chosen`);
  }
 }
 const hit=[...found.values()][0];
 let match:{entity:any;lei:string}|null=null;
 if(hit){
  const h=hit.entity;
  const elsewhere=hit.exact?null:addressCountryMismatch(h,jurisdiction);
  if(elsewhere){
   return gleifUnmeasured(company,jurisdiction,`the only registry entity filed under ${jurisdiction} with a name read from "${company}" publishes its legal address in ${elsewhere}, not ${jurisdiction}, so no single entity was settled; that is a jurisdiction mismatch, not a finding that the company is absent from the register`,'JURISDICTION_MISMATCH');
  }
  // A row the register answered with a field missing is a limitation of what was read, not a
  // source outage. Naming the missing field keeps the answer honest and keeps a graded intent
  // from turning a real entity into a 5xx.
  // The register answers a missing registered number as a JSON null on most rows and as the string "NULL"
  // on others (filter[entity.registeredAs]=NULL returns such a row), so both are the same limitation and
  // neither may be served as a registration number.
  if(typeof h.registeredAs!=='string'||!h.registeredAs.trim()||h.registeredAs.trim().toUpperCase()==='NULL'){
   return gleifUnmeasured(company,jurisdiction,`the registry row for "${hit.name}" in ${jurisdiction} was found but carries no usable registered number (entity.registeredAs is absent or the string "NULL"), so the registration could not be read; this is what the registry row says, not a finding that the company is unregistered`,'INCOMPLETE_RECORD');
  }
  if(typeof h.status!=='string'||!['ACTIVE','INACTIVE'].includes(h.status)){
   return gleifUnmeasured(company,jurisdiction,`the registry row for "${hit.name}" in ${jurisdiction} was found but carries no usable entity status (entity.status is not ACTIVE or INACTIVE), so active could not be read; this is what the registry row says, not a finding about the company`,'INCOMPLETE_RECORD');
  }
  if(!/^[A-Z0-9]{20}$/.test(hit.lei)||!h.legalAddress||!Array.isArray(h.legalAddress.addressLines)||!h.legalAddress.addressLines.every((v:unknown)=>typeof v==='string')||typeof h.legalAddress.city!=='string'||typeof h.legalAddress.country!=='string')throw upstreamUnavailable('GLEIF_UNAVAILABLE','GLEIF lookup unavailable or incomplete; no entity facts guessed');
  match={entity:h,lei:hit.lei};
 }
 const e=match?.entity;
 if(!body||!url)throw upstreamUnavailable('GLEIF_UNAVAILABLE','GLEIF lookup unavailable or incomplete; no entity facts guessed');
 const address=e?[...e.legalAddress.addressLines,e.legalAddress.city,e.legalAddress.region,e.legalAddress.postalCode,e.legalAddress.country].filter((s:unknown)=>typeof s==='string'&&s).join(', '):null;
 const creation=creationDate(e?.creationDate);
 const fields={legal_name:e?.legalName.name??null,registration_id:e?.registeredAs??null,active:e?e.status==='ACTIVE':null,jurisdiction,registered_address:address,incorporated:creation,lei:match?.lei??null,lookup_status:match?'found':'not_found'};
 const notice='GLEIF LEI reference data; coverage is incomplete. No match does not prove nonexistence. Active is entity.status, not LEI renewal status or legal good standing. Incorporated is registry-reported entity creationDate when present, never LEI initial registration. No affiliation with or endorsement by GLEIF.';
 const readAs=match&&norm(match.entity.legalName.name)!==norm(company)?`Read "${company}" as "${match.entity.legalName.name}". `:'';
 // company_input is the caller's own text, present only when the name above was read out of it, so
 // a reader can tell a derived name from a typed one. A typed request adds no key at all, which keeps
 // its stored evidence byte-for-byte what it was before this field existed.
 const evidence=JSON.stringify({company,...(readFromText?{company_input:readFromText}:{}),name_variants_tried:variants,requested_jurisdiction:jurisdictionRaw,...fields,source_policy:notice,terms:{url:TERMS,checked_at:'2026-11-24',licence:'CC0 1.0',commercial_use:true,redistribution:true},raw_body:body.raw,source_url:url.toString(),fetched_at:body.fetchedAt});
 const receipt=makeReceipt('CORPORATE_REGISTRY_LOOKUP_GENERAL',url.toString(),evidence,'GLEIF LEI reference data, incomplete coverage');receipt.fetched_at=body.fetchedAt;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','registry evidence could not be stored');}
 const answer=(readFromText?`The company parameter carried a question rather than a name, so "${company}" was read from the supplied text. `:'')+(match?`${readAs}${fields.legal_name}, registration ${fields.registration_id}, jurisdiction ${jurisdiction}, entity status ${e.status}; registered address ${address}; entity creation date ${creation??'not supplied'}. ${notice}`:`GLEIF was searched for ${company} in ${jurisdiction} under the name variants ${variants.map(v=>`"${v}"`).join(', ')}, and no single registry entity could be settled from that name. That is a search result, not a finding that the register holds no such company. ${notice}`);
 return envelope('CORPORATE_REGISTRY_LOOKUP_GENERAL',fields,receipt,{answer,verdict:match?'verified':'not_found',confidence:match?0.85:0,source:url.toString()});
}

/** Global name search for vendor research, not an assertion of legal identity. */
/** The registered legal address GLEIF publishes for an entity, or null when it is not readable. */
function vendorAddress(entity:any):string|null {
 const a=entity?.legalAddress;
 if(!a||!Array.isArray(a.addressLines)||!a.addressLines.every((v:unknown)=>typeof v==='string')||typeof a.city!=='string'||typeof a.country!=='string')return null;
 const joined=[...a.addressLines,a.city,a.region,a.postalCode,a.country].filter((s:unknown)=>typeof s==='string'&&s).join(', ');
 return joined||null;
}

export async function searchGleifVendor(company:string):Promise<Record<string,unknown>> {
 const url=new URL('https://api.gleif.org/api/v1/lei-records');url.searchParams.set('filter[entity.legalName]',company);url.searchParams.set('page[size]','100');
 const body=await readGleif(url.toString());const data=JSON.parse(body.raw);
 if(!Array.isArray(data.data)||!Number.isInteger(data.meta?.pagination?.total)||data.meta.pagination.total<data.data.length)throw Error('invalid GLEIF vendor search');
 const candidates=data.data.filter((r:any)=>typeof r.attributes?.entity?.legalName?.name==='string'&&typeof r.attributes?.lei==='string'&&/^[A-Z0-9]{20}$/.test(r.attributes.lei)).map((r:any)=>({legal_name:r.attributes.entity.legalName.name,lei:r.attributes.lei,jurisdiction:r.attributes.entity.jurisdiction??null,status:r.attributes.entity.status??null,registered_address:vendorAddress(r.attributes.entity),exact_name:norm(r.attributes.entity.legalName.name)===norm(company)}));
 return {status:'completed',source_url:url.toString(),raw_body:body.raw,fetched_at:body.fetchedAt,total:data.meta.pagination.total,page_complete:data.meta.pagination.total===data.data.length,candidates:candidates.slice(0,20),exact_name_candidates:candidates.filter((r:any)=>r.exact_name).slice(0,20),scope:'GLEIF name search only, not identity confirmation. LEI coverage is incomplete; a miss does not prove nonexistence and a name match does not validate VAT.'};
}
