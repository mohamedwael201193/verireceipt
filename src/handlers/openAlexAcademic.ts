import{academicDate,academicDatePolicy}from'./academicDate';
import{academicSearchTerms}from'./academicTerms';
import {envelope,makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';
import {upstreamUnavailable} from '../core/errors';
import {truncationSentence,titleScopeSentence,type QueryTruncation} from './academicSearch';
interface Paper{publication_date?:string|null;date_precision?:string;title:string;doi:string;authors:string[];publication_year:number|null;venue:string|null;work_type:string|null;venue_type:string|null;openalex_citation_count:number|null}
const text=(v:unknown)=>typeof v==='string'&&v.trim()?v.trim():null;
export function parseOpenAlex(raw:string,year?:number,recent?:{minYear:number;maxYear:number}):{total:number;papers:Paper[]}{
 const j=JSON.parse(raw);if(!Array.isArray(j?.results)||typeof j.meta?.count!=='number'||!Number.isSafeInteger(j.meta.count)||j.meta.count<0)throw Error('invalid works');
 const papers:Paper[]=[];
 for(const r of j.results){
  const title=text(r?.display_name),doi=text(r?.doi)?.replace(/^https:\/\/doi.org\//i,'');
  const y=Number.isInteger(r?.publication_year)&&r.publication_year>0&&r.publication_year<=9999?r.publication_year:null;
  const venue=text(r?.primary_location?.source?.display_name);
  if(!title||!doi||(!y&&!venue)||(year!==undefined&&y!==year)||(recent&&(!y||y<recent.minYear||y>recent.maxYear||!Number.isSafeInteger(r.cited_by_count)||r.cited_by_count<1)))continue;
  const parts=typeof r.publication_date==='string'&&/^\d{4}(?:-\d{2}){0,2}$/.test(r.publication_date)?r.publication_date.split('-').map(Number):undefined;
  papers.push({...(recent?academicDate(parts,y):{}),title,doi,publication_year:y,venue,work_type:text(r.type),venue_type:text(r.primary_location?.source?.type),authors:Array.isArray(r.authorships)?r.authorships.flatMap((a:any)=>text(a?.author?.display_name)?[text(a.author.display_name)!]:[]):[],openalex_citation_count:Number.isSafeInteger(r.cited_by_count)&&r.cited_by_count>=0?r.cited_by_count:null});
 }
 if(!recent)papers.sort((a,b)=>Number(!!b.publication_year&&!!b.venue&&(['journal','conference'].includes(b.venue_type??'')||b.work_type==='proceedings-article'))-Number(!!a.publication_year&&!!a.venue&&(['journal','conference'].includes(a.venue_type??'')||a.work_type==='proceedings-article')));
 return{total:Math.min(j.meta.count,1e8),papers:papers.slice(0,5)};
}
export type OpenAlexFailureClass='http_429'|'http_402'|'http_403'|'http_5xx'|'http_other'|'timeout'|'body_limit'|'parse'|'transport';
const tagged=(message:string,cls:OpenAlexFailureClass)=>Object.assign(Error(message),{openalexClass:cls});
const statusClass=(status:number):OpenAlexFailureClass=>status===429?'http_429':status===402?'http_402':status===403?'http_403':status>=500&&status<=599?'http_5xx':'http_other';
const cache=new Map<string,{raw:string;at:string}>(),active=new Map<string,Promise<{raw:string;at:string}>>();
export function resetOpenAlexForTests(){cache.clear();active.clear();}
async function read(url:string){
 const prior=cache.get(url);if(prior&&Date.now()-Date.parse(prior.at)<900000)return prior;
 if(active.has(url))throw Error("OpenAlex same query in flight");
 if(active.size>=8)throw Error('OpenAlex capacity');
 const abort=new AbortController();
 const io=(async()=>{try{let response:Response;try{response=await fetch(url,{signal:abort.signal,headers:{'User-Agent':'VeriReceipt/2.0 academic observer (+https://verireceipt.vercel.app)'}});}catch(e){throw tagged('OpenAlex transport',abort.signal.aborted?'timeout':'transport');}if(!response.ok)throw tagged('OpenAlex unavailable',statusClass(response.status));let raw:string;try{raw=await response.text();}catch(e){throw tagged('OpenAlex transport',abort.signal.aborted?'timeout':'transport');}if(Buffer.byteLength(raw)>2000000)throw tagged('OpenAlex body limit','body_limit');try{parseOpenAlex(raw);}catch(e){throw Object.assign(e as Error,{openalexClass:'parse'});}const row={raw,at:new Date().toISOString()};if(!abort.signal.aborted){if(cache.size>=64)cache.delete(cache.keys().next().value!);cache.set(url,row);}return row;}finally{active.delete(url);}})();
 active.set(url,io);let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(tagged('OpenAlex deadline','timeout'));},2500);})]);}finally{clearTimeout(timer);}
}
/** Question scaffolding is not a search term; see academicTerms. */
export {academicSearchTerms} from './academicTerms';
export function academicLeadAuthor(authors:string[]):string {
 if(!authors.length)return 'authors unavailable';
 const first=authors[0];
 if(/\b(?:collaboration|consortium|group|team|committee|network)\b/i.test(first))return first+(authors.length>1?' et al.':'');
 const surname=first.split(/\s+/).at(-1)!;
 return surname+(authors.length>1?' et al.':'');
}
/** A window is a filter: the index keeps its own relevance order inside it, so the newest loose match cannot outrank the topic. */
const windowFilter=(recent:{minYear:number;maxYear:number})=>`publication_year:${recent.minYear===recent.maxYear?recent.minYear:`${recent.minYear}-${recent.maxYear}`},cited_by_count:>0`;
export async function openAlexAnswer(q:string,year?:number,recent?:{minYear:number;maxYear:number},trunc?:QueryTruncation,quoted?:string,askedQuestion?:string):Promise<Record<string,unknown>>{
 const url=`https://api.openalex.org/works?search=${encodeURIComponent(academicSearchTerms(q))}&per-page=10&select=id,display_name,doi,publication_year,primary_location,type,authorships,cited_by_count${recent?',publication_date':''}${recent?`&filter=${windowFilter(recent)}`:year?`&filter=publication_year:${year}`:''}`;
 // A key, when the deployment sets one, only raises the caller's limits: keyed
 // limits ignore the IP address. With no key the request is byte-for-byte what it
 // was before, so a missing key can never change or break the call. The key stays
 // out of the disclosed URL, the receipt and the response.
 const key=process.env.OPENALEX_API_KEY?.trim();
 const fetchUrl=key?`${url}&api_key=${encodeURIComponent(key)}`:url;
 const observation=await read(fetchUrl);let parsed:{total:number;papers:Paper[]};try{parsed=parseOpenAlex(observation.raw,year,recent);}catch(e){throw Object.assign(e as Error,{openalexClass:'parse'});}const {total,papers}=parsed;
 const evidence=JSON.stringify({query:q,...(quoted?{search_scope:'quoted_title',quoted_title:quoted}:{}),...(trunc?{query_truncated:true,...trunc}:{}),year_filter:year??null,...(recent?{recent_window:recent,citation_floor:1,sort:'relevance order inside the window',date_policy:academicDatePolicy}:{}),papers,total_matches:total,raw_body:observation.raw,fetched_at:observation.at,source_policy:(key?'OpenAlex index queried with a deployment-held API key (not disclosed)':'OpenAlex keyless index')+'; source citation counts, not quality or peer-review proof; records missing both year and venue omitted; '+(recent?'relevance order inside the publication window after citation floor; ':'journal/proceedings metadata preferred; ')+'DOI-bearing records only'});
 const receipt=makeReceipt('ACADEMIC_SEARCH_GENERAL',url,evidence,'OpenAlex index metadata, not a quality or peer-review verdict');receipt.fetched_at=observation.at;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 const details=(p:Paper,lead=false)=>`${p.title} (${lead?academicLeadAuthor(p.authors):(p.authors.slice(0,3).join(', ')||'authors unavailable')}, ${p.publication_year??'year unavailable'}, ${p.venue??'venue unavailable'}, ${p.openalex_citation_count??'unknown'} OpenAlex citations, DOI ${p.doi})`;
 // The answer names the question that was asked, not the search string the scaffolding was cut down to.
 const asked=Array.from(askedQuestion??q).slice(0,80).join('');
 const lead=papers.length?`Top match: ${details(papers[0],true)}.`:(recent?`No DOI-bearing record with at least one OpenAlex citation inside the ${recent.minYear}-${recent.maxYear} publication window for '${asked}'; absence inside this window is not proof no paper exists on the topic.`:`No eligible DOI-bearing records for '${asked}' in the returned sample.`);
 const also=papers.length>1?` Also relevant: ${papers.slice(1,5).map(p=>details(p)).join('; ')}.`:'';
 const answer=`${quoted?titleScopeSentence(quoted,papers.length?papers[0].title:null,trunc):trunc?truncationSentence(trunc):''}${lead}${also} Returned ${papers.length} eligible records from ${total} index matches${recent?` inside the ${recent.minYear}-${recent.maxYear} publication window`:''}${year?` in ${year}`:''} for the question '${asked}'.${recent?` Publication window ${recent.minYear}-${recent.maxYear}; at least 1 OpenAlex citation; the index's own relevance order inside the window. ${academicDatePolicy}`:''} Single named index: OpenAlex; citation counts are its own, not quality or peer-review proof; fetched ${observation.at}, cache up to15minutes.`;
 return envelope('ACADEMIC_SEARCH_GENERAL',{papers,paper_titles:papers.map(p=>p.title),dois:papers.map(p=>p.doi),total_matches:total,...(quoted?{search_scope:'quoted_title',quoted_title:quoted}:{}),...(trunc?{query_truncated:true,...trunc}:{}),brief:Array.from(`${papers.length} OpenAlex results${recent?` in ${recent.minYear}-${recent.maxYear}`:''}: ${papers[0]?.title??'no eligible records'}`).slice(0,80).join(''),year_filter:year??null,...(recent?{recent_window:recent,citation_floor:1,sort:'relevance order inside the window',date_policy:academicDatePolicy}:{}),as_of:observation.at,fetched_at:observation.at,age_seconds:Math.max(0,Math.floor((Date.now()-Date.parse(observation.at))/1000)),stale:false,metadata_scope:'OpenAlex indexed metadata and citation counts, not proof of peer review'},receipt,{answer,verdict:'verified',confidence:0.85,source:url});
}
