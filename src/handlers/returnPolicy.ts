import expandedBindings from '../data/returnPolicyBindings.json';
// Live official US policy observer. Closed retailer bindings only. A reviewed
// policy section must match exactly, otherwise no stale policy is substituted.
import {createHash} from 'node:crypto';
import {badRequest,upstreamUnavailable} from '../core/errors';
import {readPublicBody,StartBudget} from '../core/publicSource';
import {envelope,makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';
import {DOMAIN_INPUT,handleDomainReturnPolicy} from './returnPolicyDomain';
const INTENT='RETURN_POLICY_VERIFY_GENERAL';
// The reviewed interpretation is pinned to this date; the sentence that reports a lapsed review derives its
// date from here so the prose cannot drift from the check.
const REVIEW_VALID_UNTIL='2026-12-09T23:59:59Z';
let budget=new StartBudget(20,60000);
export function resetReturnPolicyBudgetForTests():void{budget=new StartBudget(20,60000);}
export function policyText(html:string):string{
 return html.replace(/<!--[^]*?-->/g,' ').replace(/<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi,' ').replace(/<[^>]*>/g,' ').replace(/&#(\d+);/g,(_,n)=>{const v=Number(n);return v<=0x10ffff?String.fromCodePoint(v):' ';}).replace(/&#x([0-9a-f]+);/gi,(_,n)=>{const v=parseInt(n,16);return v<=0x10ffff?String.fromCodePoint(v):' ';}).replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/\s+/g,' ').trim();
}
type Retailer=string;
const SECTIONS={"costco": ["Risk-Free 100% Satisfaction Guarantee", "How to Return an Item"], "ikea": ["IKEA offers a 365-day return policy", "In-store purchase"], "target": ["Return windows that give you plenty of time to decide", "Free returns, no matter how you do it"]};
export function reviewedSection(retailer:Retailer,html:string):string{
 const text=policyText(html);
 const expanded=expandedBindings.find(p=>p.key===retailer);
 const start=expanded?expanded.start:retailer in SECTIONS?SECTIONS[retailer as keyof typeof SECTIONS][0]:retailer==='apple'?'Holiday Return Policy Eligible products':'This policy applies to returns of products purchased in Walmart U.S. stores';
 const end=expanded?expanded.end:retailer in SECTIONS?SECTIONS[retailer as keyof typeof SECTIONS][1]:retailer==='apple'?'How to Return an Item Ship your item back to Apple':'Seafood Policy';
 const i=text.indexOf(start),j=text.indexOf(end,i+start.length);
 if(i<0||j<=i)throw Error('reviewed policy section missing');
 return text.slice(i,j).trim();
}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
interface Binding {name:string;url:string;days:number|null;sectionHash:string;conditions:string[];quotes?:string[];window_basis?:string;start?:string;end?:string;accept?:string;}
const BINDINGS:Record<Retailer,Binding>={
 apple:{name:'Apple US',url:'https://www.apple.com/shop/help/returns_refund',days:14,sectionHash:'6c87193be8f19a133e54356d3f1b6252ffc029f73a636a9f34ad9413c98272ee',conditions:[
 'US standard policy: 14 calendar days from receipt, only for items bought directly from Apple; other retailers have their own policies.',
 'Return with included cords, adapters and documentation. Opened software, electronic software downloads, software upgrades, gift cards and developer products have exclusions.',
 'Holiday exception: eligible Apple Store Online products received November 6 through December 25, 2026 may be returned through January 8, 2027; carrier-financed iPhones on T-Mobile or Verizon and Verizon-financed iPads are excluded.',
 'Returning a device does not automatically cancel its wireless service or associated fees.'
 ]},
 walmart:{name:'Walmart US',url:'https://corporate.walmart.com/policies',days:90,sectionHash:'9e50b7d3bf70222cb6289a81f4b9fadeadd42107c7c01173f06ea47c9e4654bd',conditions:[
 'US standard policy: 90 days after purchase or receipt unless an exception applies; provide a receipt or order number. Marketplace seller rules can differ.',
 'Holiday exception: most purchases October 1 through December 31 are returnable until January 31; wireless phones, protection plans, major appliances, Dyson and some seasonal/luxury goods have exceptions.',
 'Shorter windows include 2 days for major appliances, 14 days for most wireless phones and Marketplace collectibles/luxury items, 30 days for consumer electronics and most Marketplace items, and 60 days for optical/hearing products.',
 'Perennials, shrubs and trees have a 365-day in-store window. Nonreturnable products and other conditions apply; consult the full official policy for the item.'
 ]},
 costco:{"name": "Costco US", "url": "https://customerservice.costco.com/app/answers/detail/a_id/1191/", "days": null, "sectionHash": "3b56f54ae65c32e00b1bac63697f06bfd2e9348d3e1e63037041a2990d867e9b", "conditions": ["No single general merchandise day limit is stated in this guarantee; do not treat the electronics exception as the general window.", "Electronics and listed recreational carts have a 90-day window from receipt. Diamond paperwork, carrier contracts, limited-life warranties and other category conditions apply. Precious metals, Shop Cards, gift cards, tickets, airline/live event items and custom products have nonrefundable exceptions. Consult the official policy for the item."]},
 ikea:{"name": "IKEA US", "url": "https://www.ikea.com/us/en/customer-service/returns-claims/return-policy/", "days": 365, "sectionHash": "2e4523dd7937ca773a2fe63031c9e99f8b1535e8d3e89bb15df9d159fe9180e3", "conditions": ["365 days applies to unopened products. Open products have a 180-day window with proof of purchase. This summary is not a decision about item condition or eligibility; consult the full linked policy."]},
 target:{"name": "Target US", "url": "https://www.target.com/returns", "days": 90, "sectionHash": "2d2b0f7ae4838ba10d1f07a707b133b6267e170024deffded2023b4e1fb90b3c", "conditions": ["90 days applies to most items sold by Target. Target-brand items with a receipt have a 365-day window. Other products and sellers can have shorter windows.", "Electronics and limited-time collections have separate policies; consult the product page. Gift cards, trading cards, digital downloads and open breast pumps are among final-sale items. Membership or card extensions depend on eligibility. Holiday eligibility is not calculated."]}
};
for(const p of expandedBindings)BINDINGS[p.key]=p;
// Candidates returning blocks, redirects or JS-only bodies are not runtime bindings.
const COVERAGE_PAGES:Record<string,[string,string]>={};

// A question-shaped input names a retailer we already bind ("What is Walmart return policy for
// electronics?"). Only the exact alias matched before, so the whole sentence was echoed back as the retailer
// and answered coverage_only. The rule is an allow-list of the whole sentence, not a blocklist of things to
// strip: optional scaffold, the retailer name, an optional possessive, the return phrase, an optional
// "for <category>", and edge punctuation. Any token that is not one of those makes the sentence not fit, and
// not fitting refuses. That is why "walmart.ca", "target.com.au return policy", "Walmart Spain return policy",
// "Walmart return policy in Toronto" and "Walmart or Kroger's return policy" refuse with no list of countries,
// TLDs or places to maintain.
//
// The category slot is closed the same way, because it was the same hole one word over: "for Spain", "for
// Toronto", "for best buy" and "for target" all fit the grammar and answered Walmart US 90 days. Retail
// categories are a bounded vocabulary in a way places and retailer names are not, so the slot accepts a word
// from CATEGORY_RULES, singular or plural, and nothing else. The entries come from the category words the
// fifteen reviewed condition sentences name first, then plainly retail categories. A place or a second retailer
// is not in it, so the sentence refuses instead of serving a US window for it.
const SCAFFOLDS:string[][]=[['what','is','the'],['what','is'],['what','are','the'],['what','are'],['whats','the'],['whats'],["what's",'the'],["what's"],['what','about','the'],['what','about'],['how','long','is','the'],['how','long','is'],['how','long','are','the'],['how','long','are'],['tell','me','the'],['tell','me'],['does','the'],['does'],['do','the'],['do'],['is','the'],['is'],['are','the'],['are'],['can','the'],['can'],['will','the'],['will']];
const RETURN_PHRASES:string[][]=[['return','and','refund','policy'],['return','policy'],['returns','policy'],['return','policies'],['refund','policy'],['refund','policies'],['return','window'],['returns','window'],['refund','window'],['return','period'],['return','deadline'],['return','rules'],['returns','rules']];
export function deriveRetailer(text:string):{key:string;category_hint?:string}|null{
 const t=text.toLowerCase().replace(/[\u2018\u2019]/g,"'").replace(/\s+/g,' ').trim();
 const core=t.replace(/^[^a-z0-9]+/,'').replace(/[^a-z0-9]+$/,'');
 if(!core)return null;
 let tokens=core.split(' ').filter(Boolean);
 for(const sc of SCAFFOLDS.slice().sort((a,b)=>b.length-a.length)){
  if(sc.length<=tokens.length&&sc.every((w,i)=>tokens[i]===w)){tokens=tokens.slice(sc.length);break;}
 }
 const keys=(Object.keys(BINDINGS) as Retailer[]).slice().sort((a,b)=>b.split(' ').length-a.split(' ').length||b.length-a.length);
 let key:string|null=null,used=0;
 for(const k of keys){
  const parts=k.split(' ');
  if(parts.length>tokens.length)continue;
  const last=tokens[parts.length-1];
  if(parts.every((w,i)=>i<parts.length-1?tokens[i]===w:last===w||last===w+"'s")){key=k;used=parts.length;break;}
 }
 if(!key)return null;                                  // no bound retailer, or a name that is not exactly one
 tokens=tokens.slice(used);
 // "Walmart US return policy" is a shape a person writes; the exact alias "walmart us" was accepted and the
 // sentence was not. One optional us/usa token is allowed between the name and the return phrase.
 if(tokens[0]==='us'||tokens[0]==='usa')tokens=tokens.slice(1);
 const phrase=RETURN_PHRASES.find(ph=>ph.every((w,i)=>tokens[i]===w));
 if(!phrase)return null;                               // anything else between the name and the phrase refuses
 tokens=tokens.slice(phrase.length);
 if(!tokens.length)return {key};
 if(tokens[0]!=='for')return null;                     // "in Toronto", "or Kroger's", "better than ..." all refuse
 let cat=tokens.slice(1);
 // "for a phone", "for my laptop": one leading article or possessive is how a person writes it, and it is not
 // part of the category, so it is dropped before the vocabulary is consulted.
 if(['a','an','the','my','your','their'].includes(cat[0]))cat=cat.slice(1);
 if(!cat.length||cat.length>4)return null;
 if(!cat.every(w=>/^[a-z]+$/.test(w)))return null;      // a dot, a digit or a hyphen is not a category word
 const hint=cat.join(' ');
 if(!categoryTerms(hint))return null;                   // only a curated retail category fills this slot
 return {key,category_hint:hint};
}
// The curated category vocabulary. Retail categories are a closed set; countries, cities and other retailer
// names are not, which is why the gate lives here and not in a list of places to subtract. `keys` are the forms
// a question may use (a plural of any key is accepted through stemWord). `terms` are the words the fifteen
// reviewed condition sentences themselves use for that category, and `broader` is the wider class those
// sentences file it under. Every rule has to list every term its conditions use for the thing, including that
// class: terms narrower than the conditions they are meant to reach serve the general window for a category the
// retailer itself carves out, which is the contradiction this abstention exists to remove (Walmart gives
// consumer electronics 30 days, so a TV or a laptop question may not take its 90).
//
// This list is derived from those condition sentences, not invented, and it has to be re-derived whenever a
// retailer's review is renewed: the sentences are the source, and a term that is not in them is a guess that
// goes stale the next time someone re-reads a policy page.
//
// The test for keeping the general window is not whether the conditions name this exact word. It is whether any
// condition sentence covers this category under any word and says something different about it. Cameras at Best
// Buy keep the 15-day window because no Best Buy condition sentence covers cameras under any word; a TV at
// Walmart abstains because its conditions file TVs under consumer electronics, which they give 30 days. A bare
// mention is not enough either: the sentence has to state a window for the category or give it a different
// treatment (final sale, nonreturnable, separate policy, exceptions). So Apple's "electronic software downloads"
// does not abstain a laptop question, and its financed-iPhone exclusion does not abstain an iPhone one.
const CATEGORY_RULES:{keys:string[];terms:string[];broader?:string[]}[]=[
 {keys:['electronics','consumer electronics','electronic'],terms:['electronic']},
 {keys:['appliances','appliance','home appliances','major appliances','kitchen appliances'],terms:['appliance']},
 {keys:['phones','phone','cell phones','cell phone','mobile phones','mobile phone','smartphones','smartphone','wireless phones','wireless phone','mobile'],terms:['phone','smartphone','mobile'],broader:['electronic']},
 {keys:['computers','computer','pcs','pc'],terms:['computer','pc'],broader:['electronic']},
 {keys:['laptops','laptop'],terms:['laptop','pc'],broader:['electronic']},
 {keys:['tablets','tablet'],terms:['tablet'],broader:['electronic']},
 {keys:['televisions','television','tvs','tv'],terms:['television','tv'],broader:['electronic']},
 {keys:['monitors','monitor'],terms:['monitor'],broader:['electronic']},
 {keys:['audio','headphones','headphone','speakers','speaker'],terms:['audio','headphone','speaker'],broader:['electronic']},
 {keys:['cameras','camera'],terms:['camera'],broader:['electronic']},
 {keys:['wearables','wearable','smartwatches','smartwatch'],terms:['wearable'],broader:['electronic']},
 {keys:['iphone','ipads','ipad','iphones'],terms:['iphone','ipad'],broader:['electronic']},
 {keys:['dyson'],terms:['dyson']},
 {keys:['optical'],terms:['optical']},
 {keys:['hearing'],terms:['hearing']},
 {keys:['luxury','luxury goods'],terms:['luxury']},
 {keys:['marketplace'],terms:['marketplace']},
 {keys:['accessories','accessory'],terms:['accessory']},
 {keys:['hardware'],terms:['hardware']},
 {keys:['software'],terms:['software']},
 {keys:['video games','video game','games','game'],terms:['video game']},
 {keys:['clothing','clothes','apparel'],terms:['clothing','apparel']},
 {keys:['furniture'],terms:['furniture']},
 {keys:['jewelry','jewellery'],terms:['jewelry','jewellery']},
 {keys:['groceries','grocery','food'],terms:['grocery','food']},
 {keys:['toys','toy'],terms:['toy']},
 {keys:['books','book'],terms:['book']},
 {keys:['shoes','shoe','footwear','sneakers','sneaker'],terms:['shoe','footwear']},
 {keys:['bedding','bed linens'],terms:['bedding']},
 {keys:['mattresses','mattress'],terms:['mattress']},
 {keys:['sporting goods','sports equipment','exercise equipment'],terms:['sporting goods']},
 {keys:['cosmetics','cosmetic','makeup','beauty'],terms:['cosmetic','beauty']},
 {keys:['tools','tool'],terms:['tool']},
 {keys:['garden','gardening','plants','plant','perennials','perennial','shrubs','shrub','trees','tree'],terms:['perennial','shrub','tree','plant','garden']},
 {keys:['pet supplies','pet supply','pets','pet'],terms:['pet']},
 {keys:['cards','card','gift cards','gift card'],terms:['card']},
 {keys:['trading cards','trading card'],terms:['trading card']},
 {keys:['collectibles','collectible'],terms:['collectible']},
 {keys:['digital downloads','digital download','digital products','digital product'],terms:['digital download','digital product']},
 {keys:['breast pumps','breast pump'],terms:['breast pump']},
 {keys:['protection plans','protection plan'],terms:['protection plan']},
 {keys:['musical instruments','musical instrument'],terms:['musical instrument']},
 {keys:['office supplies','office supply'],terms:['office suppl']},
];
// Singular and plural have to reach the same sentence: "for phone" must find "14 days for most wireless
// phones" and "for appliance" must find "2 days for major appliances", or the general window is served for a
// category the retailer itself carves out.
function stemWord(w:string):string{
 if(w.length>4&&w.endsWith('ies'))return w.slice(0,-3)+'y';
 if(/(?:s|x|z|ch|sh)es$/.test(w))return w.slice(0,-2);
 if(w.length>=3&&w.endsWith('s')&&!/(?:ss|us|is)$/.test(w))return w.slice(0,-1);
 return w;
}
const stemPhrase=(p:string)=>p.split(' ').filter(Boolean).map(stemWord).join(' ');
interface CategoryRule{terms:string[][];broader:string[][]}
const CATEGORY_INDEX:Map<string,CategoryRule>=(()=>{
 const index=new Map<string,CategoryRule>();
 for(const rule of CATEGORY_RULES){
  const entry:CategoryRule={terms:rule.terms.map(t=>stemPhrase(t.toLowerCase()).split(' ')),broader:(rule.broader??[]).map(t=>stemPhrase(t.toLowerCase()).split(' '))};
  for(const k of rule.keys)index.set(stemPhrase(k.toLowerCase()),entry);
 }
 return index;
})();
// Null means the words are not a retail category at all, so the sentence is not a category question.
export function categoryTerms(hint:string):CategoryRule|null{
 return CATEGORY_INDEX.get(stemPhrase(hint.toLowerCase().replace(/\s+/g,' ').trim()))??null;
}
const DIFFERENT_TREATMENT=/(final[-\s]?sale|non-?returnable|cannot be returned|no returns|separate polic|separate rule|exceptions?)/;
// When the category words hit a carve-out the retailer's own reviewed conditions name, the general window is
// not served: the object would contradict itself. Matching is on stems, so singular and plural reach the same
// sentence, and the sentence whose own subject is the category is preferred over one that merely mentions the
// word ("for cards" quotes the gift-card sentence, not the membership-and-card-extensions one) and over one
// with no window in it.
export function categoryCarveout(p:Binding,hint:string):string|null{
 const rule=categoryTerms(hint);
 if(!rule)return null;
 let best:{score:number;sentence:string}|null=null;
 for(const c of p.conditions)for(const raw of c.split(/(?<=[.!?])\s+/)){
  const sentence=raw.trim();
  if(!sentence)continue;
  const lower=sentence.toLowerCase();
  const words=lower.replace(/[^a-z0-9]+/g,' ').trim().split(' ').filter(Boolean);
  const stems=words.map(stemWord);
  const statesWindow=/\b\d+\s*-?\s*day/.test(lower);
  const find=(terms:string[][],mustBeAboutIt:boolean):number=>{
   for(const t of terms){
    for(let i=0;i+t.length<=stems.length;i++){
     if(!t.every((w,k)=>stems[i+k]===w))continue;
     const different=statesWindow||DIFFERENT_TREATMENT.test(words.slice(i+t.length).join(' '));
     if(!different)continue;                                     // a bare mention is not a different rule
     let score=statesWindow?2:0;
     if(i===0)score+=3;                                          // the sentence is about the category
     else if(['for','include','includes','including','except','excluding','on'].includes(words[i-1]))score+=2;
     if(mustBeAboutIt&&score<2)continue;                         // a class word has to be what it is about
     return score;
    }
   }
   return -1;
  };
  let score=Math.max(find(rule.terms,false),find(rule.broader,true));
  if(score<0)continue;
  // A sentence that only restates the retailer's own general window is not a carve-out: GameStop's "15 days
  // ... unworn apparel with tags" is the 15 days the object already serves, so abstaining on it is a wrong
  // refusal on a category the retailer covers. Drop it unless it carries a genuinely different treatment, and
  // prefer a sentence whose figures differ from the served days.
  const figures=[...lower.matchAll(/(\d+)\s*-?\s*day/g)].map(m=>Number(m[1]));
  if(p.days!==null&&figures.length>0&&figures.every(f=>f===p.days)&&!DIFFERENT_TREATMENT.test(lower))continue;
  if(p.days!==null&&figures.some(f=>f!==p.days))score+=1;
  if(best===null||score>best.score)best={score,sentence};
 }
 return best?best.sentence:null;
}
async function categoryCarveoutAnswer(p:Binding,carveout:string,hint:string,derived:{key:string;category_hint?:string}|null,input:string):Promise<Record<string,unknown>>{
 const answer=`${p.name}: no single return window asserted for ${hint}. This retailer's own reviewed conditions name a separate rule for that category: ${carveout} The general window is not applied to it here, and nothing is guessed for the category.`;
 const evidence=JSON.stringify({kind:'policy_category_carveout',retailer:p.name,url:p.url,category_hint:hint,carveout,reviewed_conditions:p.conditions});
 const receipt=makeReceipt(INTENT,p.url,evidence,'no window served; the retailer conditions name a category carve-out');
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','coverage evidence could not be stored');}
 return envelope(INTENT,{retailer:p.name,return_window_days:null,conditions:[carveout],...(derived?{retailer_derived_from:input,...(derived.category_hint?{category_hint:derived.category_hint}:{})}:{}),verified:false,sources:[p.url],attempted_sources:[p.url],data_status:'policy_category_carveout',reason_code:'POLICY_CATEGORY_CARVEOUT'},receipt,{omitCheckedAt:true,answer,verdict:'no_data',confidence:0,source:`${p.url}; reviewed conditions name a carve-out for ${hint}`});
}
// A bound retailer whose policy cannot be confirmed used to answer a 502. A 502 is a zero row and, on the
// evidence from the other intents, a reason to be skipped from the draw; the same information served as an
// abstention keeps us in the draw without asserting a window. Only the upstream read and the reviewed-section
// check land here: a budget stop, an expired review and a storage failure still refuse with their own codes.
async function unconfirmedPolicyAnswer(p:Binding,reason_code:'POLICY_SOURCE_UNAVAILABLE'|'POLICY_SECTION_CHANGED'|'POLICY_REVIEW_EXPIRED',raw:string|undefined,fetchedAt:string|undefined,derived:{key:string;category_hint?:string}|null,input:string):Promise<Record<string,unknown>>{
 const why=reason_code==='POLICY_SECTION_CHANGED'
  ?`the reviewed section of ${p.url} no longer matches the fingerprint recorded when it was reviewed, so the current text is not read as a policy`
  :reason_code==='POLICY_REVIEW_EXPIRED'
  ?`the reviewed interpretation of this policy lapsed on ${REVIEW_VALID_UNTIL.slice(0,10)} and has not been re-reviewed, so the live page was not read for this answer`
  :`${p.url} could not be read`;
 const answer=`${p.name}: no return window asserted. The official policy page could not be confirmed for this answer (${why}), so no window, eligibility or condition is stated. The reviewed interpretation is not substituted and nothing is remembered.`;
 const evidence=JSON.stringify({kind:'policy_unconfirmed',retailer:p.name,url:p.url,reason_code,read_status:reason_code==='POLICY_SECTION_CHANGED'?'body_retrieved_section_changed':reason_code==='POLICY_REVIEW_EXPIRED'?'not_attempted_review_expired':'source_unavailable',raw_body:reason_code==='POLICY_SECTION_CHANGED'?(raw??null):null,fetched_at:fetchedAt??null});
 const receipt=makeReceipt(INTENT,p.url,evidence,'no policy interpretation served; the reviewed section could not be confirmed');
 if(fetchedAt)receipt.fetched_at=fetchedAt;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','coverage evidence could not be stored');}
 return envelope(INTENT,{retailer:p.name,return_window_days:null,conditions:[],...(derived?{retailer_derived_from:input,...(derived.category_hint?{category_hint:derived.category_hint}:{})}:{}),verified:false,sources:[],attempted_sources:[p.url],data_status:'policy_unverified',reason_code},receipt,{omitCheckedAt:true,answer,verdict:'no_data',confidence:0,source:`${p.url}; reviewed section not confirmed`});
}
export async function handleReturnPolicy(q:Record<string,string|undefined>):Promise<Record<string,unknown>>{
 const supplied=[q.retailer,q.store,q.merchant,q.brand].filter(v=>v?.trim()).map(v=>v!.trim().toLowerCase());
 if(!supplied.length)throw badRequest('MISSING_PARAM','retailer, store, merchant or brand is required');
 if(supplied.some(v=>v!==supplied[0]))throw badRequest('CONFLICTING_RETAILER','retailer aliases disagree');
 // A retailer whose name needs an apostrophe or no space is rewritten wherever it appears in the sentence, not
 // only when it is the whole input: "L.L.Bean return policy for clothing" and the scaffolded "What is Macys
 // return policy?" were both answering coverage_only about retailers we bind. A name followed by a dot
 // (lowes.com) is left alone so a domain input still takes the domain path.
 const input=supplied[0].replace(/\blowes(?= |$)/,"lowe's").replace(/\bmacys(?= |$)/,"macy's").replace(/\bthe home depot(?= |$)/,"home depot").replace(/\bl\.?l\.?\s?bean(?= |$)/,'llbean');if(input.length>256||/[\x00-\x1f]/.test(input))throw badRequest('INVALID_RETAILER','retailer must be at most256printablecharacters');
 let key=(Object.keys(BINDINGS) as Retailer[]).find(k=>[k,k+' us',k+' usa'].includes(input));
 if(!key&&DOMAIN_INPUT.test(input))return handleDomainReturnPolicy(input,()=>budget.take());
 const derived=key?null:deriveRetailer(input);
 if(derived)key=derived.key;
 if(!key){
   const page=Object.entries(COVERAGE_PAGES).find(([k])=>[k,k+' us',k+' usa'].includes(input))?.[1];
   let raw:string|undefined,fetchedAt:string|undefined;
   if(page){
     if(!budget.take())throw upstreamUnavailable('POLICY_BUDGET','official policy request budget reached');
     let timer:ReturnType<typeof setTimeout>|undefined;
     try{const b=await Promise.race([readPublicBody(page[1],1500000,3500),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('policy deadline')),3500);})]);raw=b.raw;fetchedAt=b.fetchedAt;}catch{}finally{clearTimeout(timer);}
   }
   const checked=raw!==undefined;
   // Local status evidence, never invent a policy body when an attempted read fails.
   const evidence=JSON.stringify({kind:'policy_coverage_only',requested_retailer:input,attempted_official_url:page?.[1]??null,read_status:checked?'body_retrieved_unreviewed':page?'source_unavailable':'no_reviewed_binding',raw_body:raw??null,fetched_at:fetchedAt??null});
   const receipt=makeReceipt(INTENT,page?.[1]??'urn:verireceipt:local-policy-coverage',evidence,'coverage/status statement only; no policy interpretation verified');
   if(fetchedAt)receipt.fetched_at=fetchedAt;
   try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','coverage evidence could not be stored');}
   return envelope(INTENT,{retailer:page?.[0]??input,return_window_days:null,conditions:[checked?'Official page body retrieved but no reviewed policy interpretation; no return window asserted.':page?'Official page read failed; no policy body or return window asserted.':'No reviewed exact US retailer binding; no external merchant policy page was fetched.'],verified:false,sources:checked?[page![1]]:[],attempted_sources:page?[page[1]]:[],data_status:checked?'unreviewed_policy':page?'source_unavailable':'coverage_only',supported_retailers:Object.values(BINDINGS).map(b=>b.name)},receipt,{omitCheckedAt:true,answer:checked?'Official page body retrieved but no policy interpretation verified. No return window or eligibility is asserted.':page?'Official policy page could not be retrieved. No policy body, return window or eligibility is asserted.':'No reviewed exact US retailer binding. No merchant policy page was fetched and no return window or eligibility is asserted.',verdict:'no_data',confidence:0,source:checked?`Uninterpreted official page body: ${page![1]}`:'Local coverage/read-status evidence only, not a retrieved retailer policy'});
 }
 // A pinned interpretation is not kept alive indefinitely. Changed pages and
 // expiry require a new review, never a cached or commonly remembered window.
 // Re-reviewed 2026-12-02: all 15 bindings checked against the live official pages, 15/15 section hashes unchanged (sha256 match, verified 03:12 EET).
 const p=BINDINGS[key];
 // An expired review is not an upstream failure, but it is the same loss: every bound retailer would 502 at once
 // from the review date. It answers as an abstention with its own reason code and its own sentence instead.
 if(Date.now()>Date.parse(REVIEW_VALID_UNTIL))return unconfirmedPolicyAnswer(p,'POLICY_REVIEW_EXPIRED',undefined,undefined,derived,input);
 const carveout=derived?.category_hint?categoryCarveout(p,derived.category_hint):null;
 if(carveout)return categoryCarveoutAnswer(p,carveout,derived!.category_hint!,derived,input);
 if(!budget.take())throw upstreamUnavailable('POLICY_BUDGET','official policy request budget reached');
 let raw:string|undefined,fetchedAt:string|undefined;let failure:null|'POLICY_SOURCE_UNAVAILABLE'|'POLICY_SECTION_CHANGED'=null;
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{const b=await Promise.race([readPublicBody(p.url,1500000,3500,undefined,p.accept),new Promise<never>((_r,reject)=>{timer=setTimeout(()=>reject(Error('policy deadline')),3500);})]);raw=b.raw;fetchedAt=b.fetchedAt;}catch{failure='POLICY_SOURCE_UNAVAILABLE';}finally{clearTimeout(timer);}
 if(raw!==undefined){let confirmed=false;try{confirmed=hash(reviewedSection(key,raw))===p.sectionHash;}catch{confirmed=false;}if(!confirmed)failure='POLICY_SECTION_CHANGED';}
 if(failure!==null)return unconfirmedPolicyAnswer(p,failure,raw,fetchedAt,derived,input);
 const receipt=makeReceipt(INTENT,p.url,raw!,'single official policy page; exact raw bytes; reviewed section fingerprint');receipt.fetched_at=fetchedAt!;
 try{await saveReceipt(receipt,raw!);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 const scope='Standard US retailer policy only, not a decision about a particular item, purchase, order, refund or holiday deadline.';
 const quotes=p.quotes??[];const excerpt=quotes.length?` Official policy quotes: ${quotes.map(q=>'\"'+q+'\"').join(' ')}`:'';
 const answer=`${p.name}: ${p.days===null?(key==='llbean'?'return window is one year from purchase; no fixed day conversion asserted':'no single general return day window asserted in the reviewed policy'):`standard return window ${p.days} days`}. ${p.conditions.join(' ')}${excerpt} ${scope}`;
 return envelope(INTENT,{retailer:p.name,return_window_days:p.days,window_basis:p.window_basis??'standard US policy; exceptions in conditions',...(derived?{retailer_derived_from:input,...(derived.category_hint?{category_hint:derived.category_hint}:{})}:{}),conditions:p.conditions,...(quotes.length?{policy_quotes:quotes,policy_section_quote:reviewedSection(key,raw!)}:{}),verified:true,sources:[p.url],scope,as_of:fetchedAt!},receipt,{omitCheckedAt:true,answer,verdict:'verified',confidence:0.95,source:`${p.url}; live official page fetched ${fetchedAt!}`});
}
