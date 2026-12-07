// Named news sources shared by NEWS_HEADLINES_GENERAL and NEWS_SEARCH_GENERAL.
//
// NAMED SOURCES ONLY: coverage is exactly the four keyless sources below,
// and every answer names the sources it used. This is never represented as
// comprehensive news coverage.
//
//  1. Hacker News story index via the Algolia API (hn.algolia.com, keyless):
//     an upstream full-text search over the whole HN story index. Because
//     Algolia relevance can return loose matches, HN hits are additionally
//     filtered locally on the title (every topic token must appear).
//  2. Google News RSS search (news.google.com/rss/search, keyless): an
//     upstream full-text news search; returned items are matches by
//     construction, so no local token filter is applied.
//     Terms risk: the feed notice limits reuse to personal, non-commercial
//     feed readers. Keyless access does not grant republication rights.
//  3. GDELT DOC 2.0 article list (api.gdeltproject.org, keyless): an
//     upstream full-text news search; same trust policy as Google News.
//     GDELT answers rate-limit and overload conditions with a 200 plain-text
//     notice instead of JSON; an unparseable body is treated as a source
//     failure and disclosed, never silently dropped.
//  4. BBC News World RSS (feeds.bbci.co.uk, keyless): NOT a search — only
//     the current feed file (about 35 items), matched locally by topic
//     tokens over title + description. Every answer says the BBC side is
//     its current feed only.
import { upstreamUnavailable } from "../core/errors";

const SOURCE_TIMEOUT_MS = 2500;
const blockedUntil=new Map<string,number>();
const activeSlowHosts=new Set<string>();
export function resetNewsCircuitForTests(): void { blockedUntil.clear();activeSlowHosts.clear(); }
const UA = "VeriReceipt/2.0 news observer (+https://verireceipt.vercel.app)";

export const HN_INDEX = "Hacker News story index (Algolia API)";
export const GNEWS_INDEX = "Google News RSS search";
export const GDELT_INDEX = "GDELT DOC 2.0 article index";
export const BBC_INDEX = "BBC News World RSS (current feed only)";
export const INDEXES = [HN_INDEX, GNEWS_INDEX, GDELT_INDEX, BBC_INDEX];
// Deterministic tie-break order when two sources carry a headline with the
// same timestamp (applied after points and recency rules).
export const SOURCE_PRIORITY = [HN_INDEX, GNEWS_INDEX, GDELT_INDEX, BBC_INDEX];

export interface NewsItem {
  index: string; title: string; url: string;
  points: number | null; published: string; // ISO
  outlet?: string; // publisher name when the source provides one
}

export async function fetchText(url: string, timeoutMs=SOURCE_TIMEOUT_MS,onSettled?:()=>void): Promise<string> {
  const controller = new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const io=(async()=>{
    const res=await fetch(url,{signal:controller.signal,headers:{"User-Agent":UA,Accept:"*/*"}});
    if(!res.ok||res.redirected)throw Object.assign(new Error("source response unavailable"),{safeReason:res.redirected?"redirect":"http_error",safeStatus:res.status});
    return await res.text();
  })().finally(()=>onSettled?.());
  try{return await Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Object.assign(new Error("source deadline"),{name:"TimeoutError"}));},Math.max(1,timeoutMs));})]);}
  finally{clearTimeout(timer);}

}

export function hnSearchUrl(query: string, cutoffUnix: number | null): string {
  const base = `https://hn.algolia.com/api/v1/${cutoffUnix===null?"search":"search_by_date"}?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=10`;
  return cutoffUnix === null ? base : `${base}&numericFilters=${encodeURIComponent(`created_at_i>${cutoffUnix}`)}`;
}

export function gnewsSearchUrl(query: string): string {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
}

export function gdeltSearchUrl(query: string, opts: { windowHours?: number | null; sort?: "datedesc" | "hybridrel" } = {}): string {
  const sort = opts.sort ?? "hybridrel";
  const base = `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=25&format=json&sort=${sort}`;
  return opts.windowHours == null ? base : `${base}&timespan=${opts.windowHours}h`;
}

export function parseHn(raw: string): NewsItem[] {
  const d = JSON.parse(raw) as { hits?: unknown };
  if (!d || !Array.isArray(d.hits)) throw new Error("invalid HN search body");
  const out: NewsItem[] = [];
  for (const h of d.hits as Record<string, unknown>[]) {
    if (!h || typeof h !== "object" || typeof h.title !== "string") throw new Error("invalid HN hit");
    const title = h.title.trim();
    if (!title) throw new Error("invalid HN title");
    let validUrl=false;try{const u=new URL(typeof h.url==='string'?h.url.trim():'');validUrl=(u.protocol==='https:'||u.protocol==='http:')&&Boolean(u.hostname);}catch{/* malformed URL is not a healthy item */}
    const validId=typeof h.objectID==='string'&&/^[1-9][0-9]*$/.test(h.objectID);
    const stamp=typeof h.created_at_i==='number'&&Number.isSafeInteger(h.created_at_i)&&h.created_at_i>0?h.created_at_i*1000:typeof h.created_at==='string'?Date.parse(h.created_at):NaN;
    if((!validUrl&&!validId)||typeof h.points!=='number'||!Number.isSafeInteger(h.points)||h.points<0||!Number.isFinite(stamp)||stamp<=0||stamp>8640000000000000)throw new Error('invalid HN required metadata');
    out.push({
      index: HN_INDEX, title,
      url: validUrl ? String(h.url).trim() : `https://news.ycombinator.com/item?id=${h.objectID}`,
      points: h.points as number,
      published: new Date(stamp).toISOString(),
    });
  }
  return out;
}

function cdata(s: string): string {
  const m = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(s);
  return (m ? m[1] : s).trim();
}

/** Reject non-RSS bodies and truncated/misnested XML before regex extraction.
 * This is the restricted RSS subset used by these feeds, not a general XML
 * reader. Unsupported declarations fail closed rather than implying zero hits.
 */
function validateRss(raw: string): void {
  const text = raw.replace(/<\?xml[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  if (!/^\s*<rss(?:\s[^<>]*)?>[\s\S]*<\/rss>\s*$/.test(text)) throw new Error("invalid RSS root");
  const stack: string[] = [];
  const tags = text.match(/<[^>]*>/g) ?? [];
  const remainder = text.replace(/<[^>]*>/g, "");
  if (/[<>]/.test(remainder)) throw new Error("invalid XML text");
  let channels = 0;
  for (const tag of tags) {
    const close = /^<\/([A-Za-z_][\w:.-]*)\s*>$/.exec(tag);
    if (close) {
      if (stack.pop() !== close[1]) throw new Error("misnested RSS XML");
      continue;
    }
    const open = /^<([A-Za-z_][\w:.-]*)(?:\s+[^<>]*)?\/?>$/.exec(tag);
    if (!open) throw new Error("unsupported XML declaration");
    if (open[1] === "channel" && stack.join("/") === "rss") channels++;
    if (!/\/>$/.test(tag)) stack.push(open[1]);
  }
  if (stack.length || channels !== 1) throw new Error("incomplete RSS channel");
}

export function parsedSource(result: FetchResult, parser: (raw: string) => NewsItem[] | null): NewsItem[] | null {
  if (!result.ok) return null;
  try { return parser(result.body); } catch { return null; }
}

function parseRssItems(raw: string, index: string): NewsItem[] {
  validateRss(raw);
  const out: NewsItem[] = [];
  // An item element may carry attributes, so match the open tag loosely rather
  // than only the bare <item> form. A body that names items but yields no
  // complete item block is a failed parse, not an empty index: it must not be
  // reported as a source that answered with zero results.
  const items = raw.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/g) ?? [];
  if (!items.length && /<item[\s>]/.test(raw)) throw new Error("items present but none complete");
  for (const it of items) {
    const t = /<title>([\s\S]*?)<\/title>/.exec(it);
    const l = /<link>([\s\S]*?)<\/link>/.exec(it);
    const p = /<pubDate>([\s\S]*?)<\/pubDate>/.exec(it);
    const dsc = /<description>([\s\S]*?)<\/description>/.exec(it);
    const src = /<source[^>]*>([\s\S]*?)<\/source>/.exec(it);
    const title = t ? cdata(t[1]) : "";
    if (!title || !l || !p) throw new Error("invalid RSS item");
    const pub = p ? new Date(cdata(p[1])) : null;
    if (!pub || Number.isNaN(pub.getTime())) throw new Error("invalid RSS date");
    out.push({
      index, title,
      url: l ? cdata(l[1]) : "",
      points: null,
      published: pub && !Number.isNaN(pub.getTime()) ? pub.toISOString() : "",
      ...(src ? { outlet: cdata(src[1]) } : {}),
      // description retained only for topic matching via the raw block
      ...(dsc ? { description: cdata(dsc[1]) } : {}),
    } as NewsItem);
  }
  return out;
}

export function parseBbcRss(raw: string): NewsItem[] {
  return parseRssItems(raw, BBC_INDEX);
}

export function parseGnewsRss(raw: string): NewsItem[] {
  return parseRssItems(raw, GNEWS_INDEX);
}

/** GDELT seendate ("20261123T104500Z") to ISO; "" when unparseable. */
export function gdeltSeendateToIso(seendate: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(seendate.trim());
  if (!m) return "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`;
}

/**
 * Parse a GDELT DOC 2.0 artlist body. Returns null when the body is not the
 * expected JSON (GDELT serves rate-limit/overload notices as 200 plain
 * text); callers treat null as a source failure and disclose it.
 */
export function parseGdelt(raw: string): NewsItem[] | null {
  let d: { articles?: unknown };
  try {
    d = JSON.parse(raw) as { articles?: unknown };
  } catch {
    return null;
  }
  if (!d || !Array.isArray(d.articles)) return null;
  const out: NewsItem[] = [];
  for (const a of d.articles as Record<string, unknown>[]) {
    if (!a || typeof a !== "object" || typeof a.title !== "string") return null;
    const title = String(a.title ?? "").trim();
    if (!title) continue;
    out.push({
      index: GDELT_INDEX, title,
      url: String(a.url ?? ""),
      points: null,
      published: typeof a.seendate === "string" ? gdeltSeendateToIso(a.seendate) : "",
      ...(typeof a.domain === "string" && a.domain ? { outlet: a.domain } : {}),
    });
  }
  return out;
}

/** Topic match: every token of the topic must appear (normalized, case-insensitive). */
export function topicMatches(topic: string, text: string): boolean {
  const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const tokens = norm(topic).split(" ").filter(Boolean);
  if (!tokens.length) return false;
  const hay = ` ${norm(text)} `;
  return tokens.every((t) => hay.includes(` ${t} `));
}

/** Deterministic HN ranking: points desc, then recency, then title. */
export function rankHn(items: NewsItem[]): NewsItem[] {
  return [...items].sort((a, b) =>
    (b.points ?? 0) - (a.points ?? 0) || b.published.localeCompare(a.published) || a.title.localeCompare(b.title));
}

/** Deterministic recency ranking across non-HN sources: published desc, then source priority, then title. */
export function rankRecent(items: NewsItem[]): NewsItem[] {
  const prio = (i: NewsItem) => SOURCE_PRIORITY.indexOf(i.index);
  return [...items].sort((a, b) =>
    b.published.localeCompare(a.published) || prio(a) - prio(b) || a.title.localeCompare(b.title));
}

export function inWindow(item: NewsItem, cutoffIso: string): boolean {
  return item.published !== "" && item.published >= cutoffIso;
}

export interface FetchResult { ok: boolean; body: string; failure_reason?: string }

export const TIMEOUT_RETRY_RESERVE_MS=1200;
/** opts.timeoutRetry: Google News only, one retry after a timeout, only when TIMEOUT_RETRY_RESERVE_MS remains; the first attempt leaves that reserve. */
export async function fetchIndex(url:string,deadlineAt=Date.now()+SOURCE_TIMEOUT_MS,opts:{timeoutRetry?:boolean}={}):Promise<FetchResult>{
 const host=new URL(url).hostname,slow=host==='api.gdeltproject.org'||host==='news.google.com';
 if(slow&&(Date.now()<(blockedUntil.get(host)??0)||activeSlowHosts.has(host)))return{ok:false,body:"",failure_reason:"circuit_open"};
 if(Date.now()>=deadlineAt)return{ok:false,body:"",failure_reason:"timeout"};
 let outstanding=0,workflowDone=false;
 const release=()=>{if(slow&&workflowDone&&outstanding===0)activeSlowHosts.delete(host);};
 if(slow)activeSlowHosts.add(host);
 try{
  const retryable=!!opts.timeoutRetry&&host==='news.google.com';
  const attempt=async(first=false)=>{outstanding++;return fetchText(url,Math.min(SOURCE_TIMEOUT_MS,deadlineAt-Date.now()-(first&&retryable?TIMEOUT_RETRY_RESERVE_MS:0)),()=>{outstanding--;release();});};
  let body:string;
  try{body=await attempt(true);}catch(e){
   const timedOut=retryable&&((e as any).name==='TimeoutError'||(e as any).name==='AbortError');
   if(timedOut){if(deadlineAt-Date.now()<TIMEOUT_RETRY_RESERVE_MS-100)throw e;body=await attempt();}
   else{
   if(host!=='news.google.com'||(e as any).safeStatus!==429||deadlineAt-Date.now()<=1100)throw e;
   await new Promise(r=>setTimeout(r,1000));body=await attempt();
   }
  }
  return{ok:true,body};
 }catch(error){
  const e=error as {name?:string;safeReason?:string;safeStatus?:number};
  const reason=e.name==='AbortError'||e.name==='TimeoutError'?'timeout':e.safeReason??'transport_error';
  if(slow)blockedUntil.set(host,Date.now()+60000);
  console.warn(JSON.stringify({event:'news_source_failure',source:host,reason,...(e.safeStatus?{status:e.safeStatus}:{})}));
  return{ok:false,body:"",failure_reason:reason};
 }finally{workflowDone=true;release();}
}

export function allDown(): never {
  throw upstreamUnavailable("NEWS_INDEXES_UNREACHABLE", `all named news sources failed (${INDEXES.join("; ")}); no answer is guessed`);
}

/** One closed-vocabulary log line when a receipt save fails. The thrown refusal is unchanged; no text, URL, count or hash is logged. */
export function logNewsPersistFailure(intent:string,err:unknown,startedAt:number,gnewsUnavailable:boolean):void{
 try{
  const ms=Date.now()-startedAt;
  console.warn(JSON.stringify({event:'news_receipt_persist_failed',intent,persist_outcome:err instanceof Error&&err.message==='news persistence deadline'?'deadline':'error',persist_ms_bucket:ms<=450?'le_450':ms<=1000?'le_1000':'gt_1000',gnews_unavailable:gnewsUnavailable}));
 }catch{/* logging never changes the refusal */}
}
export async function withinNewsDeadline<T>(work:Promise<T>,deadline:number):Promise<T>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('news persistence deadline')),Math.max(1,deadline-Date.now()));})]);}finally{clearTimeout(timer);}
}
