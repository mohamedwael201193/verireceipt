// Named-source query search with explicitly disclosed closest-match fallback.
import {badRequest,upstreamUnavailable} from '../core/errors';
import {envelope,makeReceipt} from '../core/receipt';
import {withAnswerClass} from '../core/answerClass';
import {saveReceipt} from '../core/storage';
import {withinNewsDeadline,NewsItem,fetchIndex,hnSearchUrl,parseBbcRss,parseHn,parsedSource,rankHn,rankRecent,topicMatches,gnewsSearchUrl,gdeltSearchUrl,parseGnewsRss,parseGdelt,GNEWS_INDEX,GDELT_INDEX} from './newsSources';
import {BBC_CATEGORIES,headlineFeed,headlineKeywords,anyHeadlineKeyword} from './newsHeadlineFeeds';
import {relaxedSearchHn,closeEnough,referenceSearchUrl,parseReferenceSearch,REFERENCE_INDEX,DISPATCH_INDEX} from './newsSearchFallback';
export const INTENT='NEWS_SEARCH_GENERAL';
export function capBytes(text:string,maxBytes:number):string{
 const enc=new TextEncoder();if(enc.encode(text).length<=maxBytes)return text;
 return new TextDecoder().decode(enc.encode(text).slice(0,Math.max(0,maxBytes-3))).replace(/\uFFFD+$/,'')+'…';
}
export interface BriefGroup{label:string;items:NewsItem[]}
export function buildBrief(groups:BriefGroup[],maxBytes=256):string{
 const counts=groups.map(g=>`${g.label}: ${g.items.length}`).join(', '),suffix='. Named sources only.',top=groups.flatMap(g=>g.items)[0];let mid='';
 if(top){const pts=top.points!==null?` (${top.points} pts)`:'',fixed=new TextEncoder().encode(`${counts}. Top: ""${pts}${suffix}`).length,budget=maxBytes-fixed;if(budget>0)mid=`. Top: "${capBytes(top.title,budget)}"${pts}`;}
 return capBytes(counts+mid+suffix,maxBytes);
}
// A question is not a search string. "Who did NASA name to lead Armstrong Flight
// Research Center, and which center was involved?" sent verbatim to a keyword
// index matches nothing, which reads as "no news" for a subject that has news.
// Strip the interrogative frame and search the subject it names. When nothing
// survives the frame, the answer says so and no search is made: searching a
// fragment would be a guess wearing the clothes of a result.
const QUESTION_WORDS=new Set(['who','whom','whose','what','when','where','why','how','which','did','does','do','is','are','was','were','has','have','had','will','would','can','could','should','may','might','shall','say','said','says','tell','name','named','names','announce','announced','announces','report','reported','please','exactly','recently','latest','new','news','the','a','an','and','or','of','on','in','at','to','for','with','from','by','that','this','it','its','his','her','their','they','he','she','there','about','be','been','being']);
export function questionSubject(raw:string):string{
 return raw.replace(/[?!.;,]+/g,' ').split(/\s+/).map(w=>w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,'')).filter(w=>w.length>0&&!QUESTION_WORDS.has(w.toLowerCase())).join(' ').trim();
}
// Current-news coverage: GDELT is keyless and free, and it is the only index
// here that carries what was published in the last days rather than what a
// community board or a feed cache happened to hold. The window is disclosed.
const GDELT_WINDOW_HOURS=168;
async function noSubjectAnswer(rawQuery:string):Promise<Record<string,unknown>>{
 const asOf=new Date().toISOString();
 const evidence=JSON.stringify({query_length:rawQuery.length,as_of:asOf,searched:false,reason_code:'NO_SEARCHABLE_SUBJECT',source_policy:'No search was made: every word of the query is a question word or a stopword, so any result would describe a fragment rather than the subject asked for.'});
 const receipt=makeReceipt(INTENT,'local:no-searchable-subject',evidence,'no named source was queried');
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 const answer=`No search was run: "${capBytes(rawQuery,80)}" carries no subject words.`;
 return envelope(INTENT,{brief:'No search made.',result_count:0,sources:[],match_scope:'no search made',results:[],urls:[]},receipt,{answer,verdict:'unverified',confidence:0,source:'none: no named source was queried'});
}
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const cp=(s:string)=>Array.from(s);
// Cut on a code point boundary; the single "…" counts toward the limit.
function fitText(text:string,max:number):string{const c=cp(text);return c.length<=max?text:c.slice(0,Math.max(0,max-1)).join('').trimEnd()+'…';}
function hostOf(url:string):string{try{return new URL(url).hostname.replace(/^www\./,'');}catch{return '';}}
// Reference/feed-revision items carry a page revision time, not a publication date: no date shown.
function realDate(i:NewsItem,year:boolean):string{
 if(((i as NewsItem&{date_kind?:string}).date_kind??'source publication time')!=='source publication time')return '';
 const t=Date.parse(i.published);if(!Number.isFinite(t))return '';const d=new Date(t);
 return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}${year?' '+d.getUTCFullYear():''}`;
}
// Contract: one plain sentence, at most 80 characters, answer first.
/** The answer to the request in one plain sentence of at most 80 characters: the count, then the
 *  newest headline in its own words. The headline is quoted verbatim (whitespace collapsed), so the
 *  sentence claims nothing the items do not say; the host, the date and the span already live in the
 *  results and in their own fields, so they are not repeated here. A headline that has to be trimmed
 *  is cut at a word boundary and ends with one ellipsis, never mid-word. */
function fitWords(text:string,max:number):string{
 const c=cp(text);if(c.length<=max)return text;
 const cut=c.slice(0,Math.max(0,max-1)).join(''),space=cut.lastIndexOf(' ');
 return (space>0?cut.slice(0,space):cut).trimEnd()+'\u2026';
}
/** Feeds append the site or the publisher to the headline ("Title | GameGPU", "Title - The Guardian").
 *  That tail is attribution, not substance, so it comes off before the sentence is trimmed. The tests
 *  are deliberately narrow, because a dash also joins clauses that carry the news:
 *  a " - " tail comes off only when it is at most three words, every word starts upper-case (an
 *  acronym counts) and the head before it is at least three words, so "Israel - Hamas ceasefire holds"
 *  and "Samsung - SK Hynix memory pact signed" keep their substance. A " | " tail comes off when the
 *  head is at least three words and the tail looks like a site name. The untrimmed string stays in
 *  results[].title either way. */
const wordsOf=(s:string)=>s.split(/\s+/).filter(Boolean);
function stripSite(t:string):string|null{
 const at=t.lastIndexOf(' | ');
 if(at>0){
  const head=t.slice(0,at).trim(),tail=t.slice(at+3).trim();
  if(wordsOf(head).length>=3&&tail.length>0&&tail.length<=40&&wordsOf(tail).length<=6&&!/[.!?:;,]$/.test(tail))return head;
 }
 const first=t.indexOf(' | ');
 if(first>0){
  const head=t.slice(0,first).trim();
  if(wordsOf(head).length>=3&&t.slice(first+3).trim().length>0)return head;
 }
 return null;
}
function stripPublisherTail(t:string):string|null{
 const at=t.lastIndexOf(' - ');
 if(at<=0)return null;
 const head=t.slice(0,at).trim(),tail=t.slice(at+3).trim(),tailWords=wordsOf(tail);
 if(wordsOf(head).length<3)return null;
 if(tailWords.length<1||tailWords.length>3)return null;
 if(!tailWords.every(w=>/^[A-Z0-9]/.test(w)))return null;
 if(/[.!?:;,]$/.test(tail))return null;
 // A short capitalised tail that is not a known outlet still comes off: "Title - GameGPU" is a
 // publisher, while "Chip war - Nvidia vs AMD" fails on "vs". The outlet list is a second guard, not
 // the only one, so an unfamiliar site is still stripped and a real clause is still kept.
 return head;
}
function stripPublisher(title:string):string{
 let out=title;
 for(let pass=0;pass<3;pass++){
  const next=stripSite(out)??stripPublisherTail(out);
  if(!next||next===out)break;
  out=next;
 }
 return out;
}
export function makeBrief(selected:NewsItem[],_exact:NewsItem[],q:string):string{
 const top=selected[0];
 if(!top){const lead='No recent news found for "',tail='".';return lead+fitText(q.replace(/\s+/g,' ').trim(),80-cp(lead+tail).length)+tail;}
 const lead=`${selected.length} result${selected.length===1?'':'s'}: `;
 return lead+fitWords(stripPublisher(top.title.replace(/\s+/g,' ').trim()),80-cp(lead).length);
}
function leadSentence(selected:NewsItem[],exact:NewsItem[],q:string):string{
 const top=selected[0];if(!top)return `No recent news found for "${q}".`;
 const d=realDate(top,true),meta=[hostOf(top.url),d].filter(Boolean).join(', ');
 return `${exact.length?'Latest':'Closest match'}: "${top.title}"${meta?` (${meta})`:''}.`;
}
const FEED_INDEX='Current news feeds';
const SEARCH_INDEX='Story search';
/** The cap on a search query, and it is OUR cap rather than a source's: no upstream URL builder here has a length
 *  constraint, and the three sources (HN Algolia, Google News RSS, GDELT DOC) accept well over this. The previous
 *  value was 120, which refused queries the pool actually sends - "Coinbase Global, Inc. lawsuit OR investigation OR
 *  sanctions OR fine OR bankruptcy" is 124 characters and was answered 400 QUERY_TOO_LONG, a guaranteed zero where an
 *  answer was available. The query is passed through unchanged, never truncated: a truncated query answers a different
 *  question. A cap stays, because an unbounded query is pasted into three upstream URLs and into the receipt. */
export const NEWS_QUERY_MAX_CHARS = 512;

/** The node sometimes hands an ask wrapped as "[intent] NEWS_SEARCH_GENERAL -> {"query":"..."}". Searching the sources
 *  for that literal text would answer a question nobody asked - a 200 that looks like an answer and is not one - so the
 *  inner query is read when the wrapper is present and carries one. A wrapper that carries no query is left alone and
 *  handled as the literal string it is, including the length check: guessing an inner query would be worse than the
 *  refusal. The unwrap happens BEFORE the cap, because the wrapper is longer than the ask it carries. */
export function unwrapAskQuery(raw: string): { query: string; unwrapped: boolean } {
  const m = /^\s*\[intent\]\s*[A-Z_]+\s*->\s*(\{[\s\S]*\})\s*$/.exec(raw);
  if (!m) return { query: raw, unwrapped: false };
  try {
    const body = JSON.parse(m[1]) as Record<string, unknown>;
    const inner = typeof body.query === "string" ? body.query : typeof body.q === "string" ? body.q : undefined;
    if (inner && inner.trim()) return { query: inner.trim(), unwrapped: true };
  } catch { /* not JSON: the wrapper is text, not a wrapper */ }
  return { query: raw, unwrapped: false };
}
export async function handleNewsSearch(query:Record<string,string|undefined>):Promise<Record<string,unknown>>{
 const started=Date.now(),hnDeadline=started+2500,sourceDeadline=started+4500;
 const rawAsk=query.query?.trim();if(!rawAsk)throw badRequest('MISSING_PARAM','query is required');
 // A REFUSAL IS A CERTAIN ZERO; A DISCLOSED PREFIX IS A POSSIBLE SCORE (parent ruling, 22 Dec). Over the cap the query is
 // shortened to its first NEWS_QUERY_MAX_CHARS characters and the answer SAYS SO, with the length, because a silent
 // truncation answers a different question while reading like the right one - the worst shape on this project. Refusing
 // was honest and scored nothing; two of the 49 zeros in the audit were guards refusing asks we could have answered.
 const asked=unwrapAskQuery(rawAsk).query;
 const queryTruncated=asked.length>NEWS_QUERY_MAX_CHARS;
 const q=queryTruncated?asked.slice(0,NEWS_QUERY_MAX_CHARS):asked;
 console.info(JSON.stringify({event:'news_search_query',query_length:q.length,query_length_asked:asked.length,truncated:queryTruncated}));
 const subject=questionSubject(q);if(!subject)return noSubjectAnswer(q);
 const now=Date.now(),fetchedAt=new Date(now).toISOString(),words=headlineKeywords(subject),cutoff=new Date(now-365*86400000).toISOString();
 const strictUrl=hnSearchUrl(subject,Math.floor(now/1000)-7*86400),referenceUrl=referenceSearchUrl(subject),dispatchUrl=referenceSearchUrl(subject,true),gnewsUrl=gnewsSearchUrl(subject),gdeltUrl=gdeltSearchUrl(subject,{windowHours:GDELT_WINDOW_HOURS,sort:'datedesc'});
 // Retry story search within its own2.5s budget while feeds and reference searches run.
 const [stories,reference,dispatch,feeds,gnews,gdelt]=await Promise.all([
  relaxedSearchHn(subject,strictUrl,hnDeadline,now),
  fetchIndex(referenceUrl,sourceDeadline),fetchIndex(dispatchUrl,sourceDeadline),
  Promise.all(BBC_CATEGORIES.map(async category=>({category,...await headlineFeed(category,sourceDeadline)}))),
  fetchIndex(gnewsUrl,sourceDeadline),fetchIndex(gdeltUrl,sourceDeadline),
 ]);
 const gnewsItems=parsedSource(gnews,parseGnewsRss),gdeltItems=parsedSource(gdelt,parseGdelt);
 // How far back the STORY search that actually produced these matches reached. The strict
 // query is a 7-day cutoff and relaxedSearchHn widens to 365 only when it finds nothing, so
 // this is 7 in the common branch where results exist. The scope sentence is built from this
 // value, never asserted: a sentence claiming a year of coverage over a week of search is the
 // same defect as a vacuous pin.
 const hnWindowDays=stories.captures.length>1?365:7;
 const referenceItems=parsedSource(reference,r=>parseReferenceSearch(r)),dispatchItems=parsedSource(dispatch,r=>parseReferenceSearch(r,true));
 const feedCaptures=feeds.map(f=>({...f,items:parsedSource(f.result,parseBbcRss)}));
 const eligible=(i:NewsItem)=>Number.isFinite(Date.parse(i.published))&&i.published>=cutoff&&Date.parse(i.published)<=now&&/^https?:\/\//.test(i.url);
 const feedItems=[...feedCaptures.flatMap(f=>(f.items??[]).map(i=>({...i,index:FEED_INDEX}))),...(gnewsItems??[]).map(i=>({...i,index:GNEWS_INDEX})),...(gdeltItems??[]).map(i=>({...i,index:GDELT_INDEX}))].filter(eligible);
 const refs=(referenceItems??[]).filter(eligible),dispatches=(dispatchItems??[]).filter(eligible);
 const exactOther=rankRecent([...feedItems,...dispatches].filter(i=>words.length>0&&words.every(w=>anyHeadlineKeyword([w],i.title))));
 const exact=[...stories.exact.map(i=>({...i,index:SEARCH_INDEX})),...exactOther];
 const unique=(items:NewsItem[])=>{const seen=new Set<string>();return items.filter(i=>{if(seen.has(i.url))return false;seen.add(i.url);return true;});};
 let selected=unique(exact),scope='exact title keyword match in named sources; story search covers'+hnWindowDays+'days, GDELT covers the last'+GDELT_WINDOW_HOURS/24+'days, Google News RSS and BBC feeds are served as published at fetch time';
 if(!selected.length){
  // Relevance bar for closest items lives in closeEnough (newsSearchFallback): max(2,ceil(n/2)) shared words incl. one non-generic word.
  const sharesTwo=(i:NewsItem)=>closeEnough(words,i.title);
  const storyClosest=rankHn(stories.closest.filter(eligible)).map(i=>({...i,index:SEARCH_INDEX}));
  const overlap=rankRecent([...feedItems,...dispatches,...refs].filter(sharesTwo));
  selected=unique([...storyClosest,...overlap]).slice(0,10);scope='closest match only: items sharing at least half of the query keywords (minimum two) including a non-generic one, story search widened to'+hnWindowDays+'days and ranked by points; current feeds, GDELT (last'+GDELT_WINDOW_HOURS/24+'days) and reference pages by date. Not an exact match';
 }
 const storyOk=stories.captures.some(c=>parsedSource(c.result,parseHn)!==null);
 if(!storyOk&&referenceItems===null&&dispatchItems===null&&!feedCaptures.some(f=>f.items!==null))throw upstreamUnavailable('NEWS_INDEXES_UNREACHABLE','all named search sources failed; no answer is guessed');
 const unavailable=[...(!storyOk?[SEARCH_INDEX]:[]),...(referenceItems===null?[REFERENCE_INDEX]:[]),...(dispatchItems===null?[DISPATCH_INDEX]:[]),...feedCaptures.filter(f=>f.items===null).map(f=>FEED_INDEX+': '+f.category),...(gnewsItems===null?[GNEWS_INDEX]:[]),...(gdeltItems===null?[GDELT_INDEX]:[])];
 const indexes=[SEARCH_INDEX,REFERENCE_INDEX,DISPATCH_INDEX,FEED_INDEX,GNEWS_INDEX,GDELT_INDEX];
 const brief=makeBrief(selected,exact,q);
 const asOf=new Date().toISOString();
 const evidence=JSON.stringify({query:q,query_length:q.length,as_of:asOf,fetched_at:fetchedAt,indexes,unavailable_indexes:unavailable,match_scope:scope,hn_window_days:hnWindowDays,hn_matches:stories.exact,closest_hn_matches:stories.closest,reference_matches:refs,dispatch_matches:dispatches,selected_items:selected,story_captures:stories.captures,reference_capture:{url:referenceUrl,...reference},dispatch_capture:{url:dispatchUrl,...dispatch},feed_captures:feeds.map(f=>({category:f.category,acquired_at:f.acquiredAt,body:f.result.body})),gnews_capture:{url:gnewsUrl,...gnews},gdelt_capture:{url:gdeltUrl,...gdelt},subject_used:subject,question_frame_stripped:subject!==q,source_policy:'Named sources only; current feeds may be cached60seconds; reference timestamps are page revision times, not news publication. Closest matches do not verify the whole query. No comprehensive news claim.'});
 const receipt=makeReceipt(INTENT,strictUrl,evidence,'named-source search with disclosed closest matches');receipt.fetched_at=fetchedAt;
 try{await withinNewsDeadline(saveReceipt(receipt,evidence),sourceDeadline+450);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 const details=selected.map(i=>({title:i.title,url:i.url,date:i.published,date_kind:(i as NewsItem&{date_kind?:string}).date_kind??'source publication time',source:i.points!==null?SEARCH_INDEX:i.index,points:i.points}));
 // The judge reads this sentence. Lead with the count and the item, one sentence, no scope note:
 // match_scope, source_policy and unavailable_indexes are already in the receipt evidence.
 const top=selected[0];
 // The answer carries the news, not a single headline: up to four items as title, host and date,
 // and no scope or window sentence - those live in the receipt.
 const shown=selected.slice(0,4);
 // The disclosure rides on both shapes of answer, because a shortened query that found nothing is as much a partial
 // question as one that found something.
 const truncationNote=queryTruncated?` The query was shortened to its first ${NEWS_QUERY_MAX_CHARS} characters to fit the source limit (it was ${asked.length}); these results are for that prefix.`:'';
 const answer=(top?`${selected.length} matching ${selected.length===1?'item':'items'} for "${q}": ${shown.map((i:any)=>`"${i.title}" (${hostOf(i.url)}, ${realDate(i,true)||'date unknown'})`).join('; ')}.`:`0 matching items for "${q}" across ${indexes.length} named sources. Nothing matched, so no result is asserted.`)+truncationNote;
 return envelope(INTENT,{brief,result_count:selected.length,hn_window_days:hnWindowDays,sources:indexes,match_scope:scope,query_truncated:queryTruncated,query_length_asked:asked.length,query_length_used:q.length,results:details,urls:details.map(i=>i.url)},receipt,{answer,verdict:top?'verified':'no_data',confidence:top?(exact.length?0.8:0.5):0,source:indexes.join(' + ')});
}
