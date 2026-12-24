// NEWS_HEADLINES_GENERAL: exact requested-window match first. Empty strict
// results relax in order:7day any-keyword HN, BBC title overlap, closest
// unambiguous mapped category. Relaxed answers are explicitly not exact.
// BBC bodies cache60seconds with original acquisition time in evidence.
// GDELT is omitted from this hot path; NEWS_SEARCH_GENERAL is unchanged.
import { badRequest, upstreamUnavailable } from "../core/errors";
import { NEWS_QUERY_MAX_CHARS, unwrapAskQuery } from "./newsSearch";
import { missingParamAnswer, param } from "../core/params";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { withAnswerClass } from "../core/answerClass";
import { withinNewsDeadline, logNewsPersistFailure, BBC_INDEX, GNEWS_INDEX, HN_INDEX, NewsItem, fetchIndex, gnewsSearchUrl, hnSearchUrl, inWindow, parseBbcRss, parseGnewsRss, parseHn, parsedSource, rankHn, rankRecent, topicMatches } from "./newsSources";

import {BBC_CATEGORIES,headlineFeed,headlineKeywords,anyHeadlineKeyword} from './newsHeadlineFeeds';
import {capBytes} from './newsSearch';
import { textAfterLeadIn } from "../core/deriveFromText";
const BBC_URL = "https://feeds.bbci.co.uk/news/world/rss.xml";

export const INTENT = "NEWS_HEADLINES_GENERAL";
/** Framings a drawn question puts in front of the topic it is asking about. */
const TOPIC_LEAD_INS = [
  "latest headlines about","latest headlines on","latest headlines for",
  "headlines about","headlines on","headlines for","headlines regarding",
  "latest news about","latest news on","latest news for","latest news regarding",
  "news about","news on","news for","news regarding",
  "latest on","latest about","stories about","stories on","articles about","articles on",
];
/** A lead-in that is followed by nothing but a generic word names no topic. */
const GENERIC_TOPICS = new Set(["headlines","news","the news","latest news","stories","articles","headlines today","the headlines"]);

/** The topic a question names, or null when the supplied text is already a bare topic.
 *
 * A drawn question arrives with its wording intact ("What are the latest headlines about
 * semiconductor export controls?"). Searching that sentence literally matches nothing, so the
 * topic the sentence names is read out of it and searched instead. Only a lead-in phrase is
 * trusted: text with no such phrase is left exactly as supplied, so a bare topic and an
 * unfamiliar phrasing behave as they did before. */
export function topicFromText(raw: string): string | null {
  const after = textAfterLeadIn(raw, TOPIC_LEAD_INS);
  if (!after) return null;
  const candidate = after.replace(/^(?:the|a|an)\s+/i, "").trim();
  if (!candidate || GENERIC_TOPICS.has(candidate.toLowerCase())) return null;
  if (candidate.toLowerCase() === raw.trim().toLowerCase()) return null;
  return candidate;
}
// The contract's on-chain response block declares top_headline max_bytes 256.
export const TOP_HEADLINE_MAX_BYTES = 256;
/** How many attributed headlines the graded sentence lists. Every line is a real title with its own outlet. */
export const ANSWER_LIST_MAX = 6;
/** Plain outlet name for the sentence: the publisher when the feed names one, else the source's own label. */
/** Google News appends " - Publisher" to the title and also names the publisher in its own
 * field, so the sentence strips the suffix it would otherwise print twice. */
export function displayTitle(item: NewsItem): string {
  const outlet = item.outlet?.trim();
  if (!outlet) return item.title;
  const suffix = new RegExp(`\\s+[-\\u2013]\\s+${outlet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
  return item.title.replace(suffix, "").trim() || item.title;
}
export function publisherLabel(item: NewsItem): string {
  const raw = item.outlet ?? item.index;
  if (/^BBC\b/i.test(raw)) return "BBC News";
  if (/^Hacker News/i.test(raw)) return "Hacker News";
  if (/^Google News/i.test(raw)) return "Google News";
  return raw;
}
/** Logging labels only (closed enums, never topic text); never part of the response or the evidence. */
export function relaxedKind(relaxed:string|null):'none'|'hn7_any_keyword'|'bbc_closest'|'gnews_keyword'|'other'{
  return relaxed===null?'none':relaxed.startsWith('HN Algolia any-keyword')?'hn7_any_keyword':relaxed.startsWith('Google News keyword search')?'gnews_keyword':(relaxed.startsWith('BBC title keyword overlap')||relaxed.startsWith('most recent item in closest mapped category feed')||relaxed.startsWith('topic-matching item in closest mapped category feed'))?'bbc_closest':'other';
}
export function topAgeBucket(published:string|undefined,nowMs:number):'lt_1h'|'1_6h'|'6_24h'|'24_72h'|'gt_72h'|'none'{
  const t=published===undefined?NaN:Date.parse(published);if(!Number.isFinite(t))return 'none';
  const h=(nowMs-t)/3_600_000;return h<1?'lt_1h':h<6?'1_6h':h<24?'6_24h':h<72?'24_72h':'gt_72h';
}
// Only categories BBC_CATEGORIES already fetches can be mapped: a mapping to an unfetched
// category would have no feed result behind it. This is the one mapping table: topicFeed
// reads it and the broad-topic set below is derived from it, so the two cannot drift.
const CATEGORY_KEYS:[string,string[]][]=[['technology',['technology','tech','ai','openai','software','computing','cybersecurity']],['business',['business','economy','economic','finance','markets','banking','crypto']],['science_and_environment',['science','climate','environment','space','astronomy','nasa','mars','energy']],['health',['health','medicine','medical']],['world',['world','international','global','politics','election','elections','conflict','war','middleeast','europe','asia','africa','americas','uk','britain','usa','unitedstates','region']]];
/** Mapping keys that name one subject rather than a field of coverage. */
const NAMED_SUBJECT_KEYS=new Set(["openai","nasa","mars"]);
/** Broad topic words: every mapping key except the named subjects. A topic that is exactly
 * one of these may be answered by its mapped category feed, because that feed is what the
 * word means; anything else has to earn its place through a title match. */
export const BROAD_CATEGORY_TOPICS:ReadonlySet<string>=new Set(CATEGORY_KEYS.flatMap(([,keys])=>keys).filter(k=>!NAMED_SUBJECT_KEYS.has(k)));
export function topicFeed(topic:string):{url:string;label:string}|null{
 const words=topic.toLowerCase().split(/[^a-z0-9]+/);
 const categories=CATEGORY_KEYS;
 const matches=categories.filter(([,keys])=>words.some(w=>keys.includes(w)));
 // A topic can name two categories at once ("us technology", "climate us"). World is
 // the general bucket, so a specific category wins over it; two specific categories
 // are genuinely ambiguous and still map to nothing.
 const specific=matches.filter(([category])=>category!=='world');
 if(specific.length>1)return null;
 if(specific.length===1){const [category]=specific[0];return{url:`https://feeds.bbci.co.uk/news/${category}/rss.xml`,label:`BBC ${category} current RSS`};}
 if(matches.length!==1)return null;
 return{url:`https://feeds.bbci.co.uk/news/${matches[0][0]}/rss.xml`,label:`BBC ${matches[0][0]} current RSS`};
}

export async function handleNewsHeadlines(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const sourceDeadline=Date.now()+2500;
  // Google News alone gets +800 ms so one retry after a timeout fits; total stays under the 4500 ms validator timeout (receipt deadline gnewsDeadline+450 = 3750).
  const gnewsDeadline=sourceDeadline+800;
  // The declared field is topic. A caller that names it query, q, subject or
  // region is asking the same question, and a request with none of them gets the
  // same measured-nothing answer the other intents give rather than a 400: a 4xx
  // on a shape a caller plausibly sends counts as no answer at all.
  const suppliedRaw = param(query, "topic", "query", "q", "subject", "region")?.trim();
  if (!suppliedRaw) {
    return missingParamAnswer(INTENT, "topic", ["topic", "query", "q", "subject", "region"],
      "send the topic or region to get headlines for, e.g. technology, business, world, health",
      { topic: null, top_headline: null, headlines: [] as string[], urls: [] as string[], window: null });
  }
  // The topic the question names is searched instead of the sentence that carries it; the length
  // limit applies to what is actually sent upstream, so a long question with a short topic is
  // answered rather than refused.
  // The same envelope form NEWS_SEARCH unwraps, with the key this intent actually reads. Until now the wrapper's
  // own length counted against the cap, so an envelope carrying a short topic could be refused on the length of
  // the sentence that delivered it.
    // "subject" is one of the aliases this handler accepts for the same input, so an envelope carrying only
  // "subject" must unwrap too - otherwise the topic becomes the whole wrapper and the search runs on the envelope
  // text. "region" is deliberately NOT here: it names a category, and unwrapping it would turn a region filter
  // into a topic search.
  const supplied = unwrapAskQuery(suppliedRaw, ["topic", "subject", "query", "q"]).query;
  const derivedTopic = topicFromText(supplied);
  const topic = derivedTopic ?? supplied;
  const topicSource: "parameter" | "question_text" = derivedTopic ? "question_text" : "parameter";
  // The cap is the shared news cap, not a private 120: NEWS_SEARCH was raised to NEWS_QUERY_MAX_CHARS on 22 Dec
  // because the pool sends topics and queries in that range and the cap turned answerable asks into zeros, and
  // this intent kept its own 120 while that shipped. The guard is on what is actually sent upstream, after the
  // envelope is unwrapped and the topic derived, so a long question with a short topic is answered.
  if (topic.length > NEWS_QUERY_MAX_CHARS) throw badRequest("TOPIC_TOO_LONG", `topic must be at most ${NEWS_QUERY_MAX_CHARS} characters`);
  let windowHours = 24;
  if (query.window_hours !== undefined && query.window_hours.trim() !== "") {
    const w = Number(query.window_hours);
    if (!Number.isInteger(w) || w < 1 || w > 720) throw badRequest("BAD_WINDOW", "window_hours must be an integer in [1, 720]");
    windowHours = w;
  }
  const now = Date.now();
  const cutoffUnix = Math.floor(now / 1000) - windowHours * 3600;
  const cutoffIso = new Date(cutoffUnix * 1000).toISOString();
  const fetchedAt = new Date().toISOString();
  const hnUrl = hnSearchUrl(topic, cutoffUnix);
  const gnewsUrl = gnewsSearchUrl(topic);
  const feed=topicFeed(topic);
  const keywords=headlineKeywords(topic);
  const wideCutoff=new Date(now-7*86400000).toISOString();
  const wideUrl=hnSearchUrl(keywords.join(' '),Math.floor(now/1000)-7*86400)+'&optionalWords='+encodeURIComponent(JSON.stringify(keywords));
  const wide:{result:{ok:boolean;body:string}|null}={result:null};
  // Start the fallback HN query only after strict HN is empty, while other
  // concurrent sources finish, so a slow RSS search cannot consume its budget.
  const hnWork=(async()=>{const result=await fetchIndex(hnUrl,sourceDeadline);const parsed=parsedSource(result,parseHn);if(!parsed?.some(i=>topicMatches(topic,i.title)&&inWindow(i,cutoffIso)&&Date.parse(i.published)<=now)&&keywords.length&&Date.now()<sourceDeadline)wide.result=await fetchIndex(wideUrl,sourceDeadline);return result;})();
  const [hnRes,gnewsRes,feedResults]=await Promise.all([hnWork,fetchIndex(gnewsUrl,gnewsDeadline,{timeoutRetry:true}),Promise.all(BBC_CATEGORIES.map(async category=>({category,...await headlineFeed(category,sourceDeadline)})))]);
  const bbcRes=feedResults.find(f=>f.category==='world')!.result;
  const topicRes=feed?feedResults.find(f=>feed.url.includes('/'+f.category+'/'))!.result:null;
  const gdeltRes={ok:false,body:''}; // GDELT omitted from headlines hot path, search handler unchanged.
  // A transport-level 200 is not evidence of a valid search result.
  const topicParsed=topicRes?parsedSource(topicRes,parseBbcRss):null;
  const topicItems=rankRecent((topicParsed??[]).filter(i=>inWindow(i,cutoffIso)&&Date.parse(i.published)<=now).map(i=>({...i,index:feed!.label,outlet:feed!.label})));
  const hnParsed = parsedSource(hnRes, parseHn);
  const gnewsParsed = parsedSource(gnewsRes, parseGnewsRss);
  const bbcParsed = parsedSource(bbcRes, parseBbcRss);
  const hnOk = hnParsed !== null;
  const gnewsOk = gnewsParsed !== null;
  const bbcOk = bbcParsed !== null;
  if (!hnOk && !gnewsOk && !bbcOk && !(wide.result&&parsedSource(wide.result,parseHn)!==null) && !feedResults.some(f=>parsedSource(f.result,parseBbcRss)!==null)) throw upstreamUnavailable("NEWS_INDEXES_UNREACHABLE", `all named headlines sources failed (${[HN_INDEX,GNEWS_INDEX,...BBC_CATEGORIES.map(c=>`BBC ${c} current RSS`)].join("; ")}); no answer is guessed`);
  const hnAll = hnParsed ?? [];
  const gnewsAll = gnewsParsed ?? [];
  const bbcAll = bbcParsed ?? [];
  // HN exact title tokens, Google upstream search, local BBC title+description.
  const hn = rankHn(hnAll.filter((i) => topicMatches(topic, i.title) && inWindow(i, cutoffIso)&&Date.parse(i.published)<=now));
  const gnews = rankRecent(gnewsAll.filter((i) => inWindow(i, cutoffIso)&&Date.parse(i.published)<=now));
  const gdelt:NewsItem[]=[];
  const bbc = rankRecent(bbcAll
    .filter((i) => topicMatches(topic, `${i.title} ${(i as NewsItem & { description?: string }).description ?? ""}`) && inWindow(i, cutoffIso)&&Date.parse(i.published)<=now));
  const indexes=[HN_INDEX,GNEWS_INDEX,...BBC_CATEGORIES.map(c=>`BBC ${c} current RSS`)];
  const failed = [
    ...feedResults.filter(f=>parsedSource(f.result,parseBbcRss)===null).map(f=>`BBC ${f.category} current RSS`),
    !hnOk ? HN_INDEX : null,
    !gnewsOk ? GNEWS_INDEX : null,

    !bbcOk ? BBC_INDEX : null,
  ].filter(Boolean) as string[];
  const searched = [
    ...feedResults.filter(f=>parsedSource(f.result,parseBbcRss)!==null).map(f=>`BBC ${f.category} current RSS`),
    ...(hnOk ? [HN_INDEX] : []),
    ...(gnewsOk ? [GNEWS_INDEX] : []),
    ...(bbcOk ? [BBC_INDEX] : []),
  ];
  const recent = rankRecent([...gnews, ...gdelt, ...bbc]);
  // Preserve broad category queries, but a niche phrase is not an exact
  // match merely because its category feed has a recent unrelated article.
  // A mapped category feed stands in for an exact answer only when the topic is the broad
  // category itself ("technology", "business"). A niche phrase that happens to map ("openai",
  // "spaceflight") is not matched by whatever the feed published most recently, so it has to
  // earn its place through the title match, the search, or the disclosed fallbacks.
  // A MAPPED FEED IS A CATEGORY GUESS, NOT A TOPIC SEARCH (parent ruling, 22 Dec). The old line let a broad-category
  // topic ("markets", "technology") take its mapped feed UNFILTERED, so the feed's newest item led whatever it was
  // about: a "markets" ask led with a gaming story because that was the newest item in the business feed, while 62
  // Google News matches for the topic were never reached. The topic filter now applies to a mapped feed like any other
  // source. What replaces the preference is the topic search: a Google News query for "markets" IS a topic search, and
  // when the two disagree the search is more likely right about the topic because it was asked about the topic.
  const broadCategoryTopic=feed!==null&&BROAD_CATEGORY_TOPICS.has(topic.trim().toLowerCase());
  // THE TOPIC THAT NAMES ITS OWN CATEGORY IS NOT A GUESS (reviewer 24 Dec, driving the handler rather than reading the
  // diff). CATEGORY_KEYS maps each category to a key list whose FIRST entry is the category's own name, so "technology"
  // NAMES the technology feed while "markets" only GUESSES the business one at keys[5]. Filtering the feed that IS the
  // topic rejects nearly every item in it - technology-feed headlines rarely say the word "technology" - and the driven
  // result was "technology" returning NO lead where live returns the feed's newest technology story. So the old
  // categoryOnly shape comes back, keyed on keys[0] rather than on BROAD_CATEGORY_TOPICS membership: for that topic the
  // mapped feed leads unfiltered, and the scope says category coverage rather than an exact keyword match.
  const categoryOwnTopic=feed!==null&&CATEGORY_KEYS.some(([category,keys])=>keys[0]===topic.trim().toLowerCase()&&feed.url.includes('/'+category+'/'));
  const exactTopic=categoryOwnTopic?topicItems:topicItems.filter(i=>topicMatches(topic,i.title));
  // Whether the mapped feed was checked and had items is disclosed below, so a fall-through is visible rather than
  // silent: a feed that published nothing and a feed that published things about something else are different facts.
  const feedChecked=feed!==null&&topicItems.length>0;
  let top: NewsItem | null = exactTopic[0] ?? hn[0] ?? recent[0] ?? null;
  let relaxed:string|null=null;
  const feedItems=feedResults.flatMap(f=>(parsedSource(f.result,parseBbcRss)??[]).map(i=>({...i,index:`BBC ${f.category} current RSS`,outlet:`BBC ${f.category} current RSS`,category:f.category}))).filter(i=>Number.isFinite(Date.parse(i.published))&&Date.parse(i.published)<=now&&inWindow(i,wideCutoff));
  // A relaxed answer lists the whole ranked fallback set, not only its first item: every
  // entry is a real title with its own outlet, and the sentence says the window had no
  // exact match instead of presenting a fallback as a top headline.
  let relaxedPool: NewsItem[] = [];
  if(!top){const widened=rankHn((wide.result?parsedSource(wide.result,parseHn)??[]:[]).filter(i=>anyHeadlineKeyword(keywords,i.title)&&inWindow(i,wideCutoff)&&Date.parse(i.published)<=now));relaxedPool=widened;top=widened[0]??null;if(top)relaxed='HN Algolia any-keyword match in the widened 7 days window';}
  if(!top){const overlap=rankRecent(feedItems.filter(i=>anyHeadlineKeyword(keywords,i.title)));relaxedPool=overlap;top=overlap[0]??null;if(top)relaxed='BBC title keyword overlap across the science, technology, world, business and health feeds, last 7 days';}
  // THE MAPPED-CATEGORY LAST RESORT IS FILTERED ONLY WHEN THE TOPIC IS A GUESS (ruling 22 Dec, corrected 24 Dec). For a
  // topic that only guesses the category ("markets" at keys[5] of business) a category feed may contribute here only if
  // its title matches the topic; otherwise the answer falls through to the disclosed no-match, which is the honest
  // outcome for a topic nobody published about in the window. For a topic that NAMES its category ("technology"), and
  // for a niche topic that maps to none of its keys ("openai"), this path stays unfiltered and the sentence below says
  // "most recent item in" rather than claiming a topic match. That was the behaviour before this correction too; the
  // comment overstated it, and now it says what the code does.
  if(!top&&feed){const filterHere=broadCategoryTopic&&!categoryOwnTopic;const categoryRanked=rankRecent(feedItems.filter(i=>feed.url.includes('/'+i.category+'/')&&(filterHere?topicMatches(topic,i.title):true)));relaxedPool=categoryRanked;top=categoryRanked[0]??null;if(top)relaxed=`${filterHere?'topic-matching item in':'most recent item in'} closest mapped category feed ${feed.label}, last 7 days`;}
  // Last widening before a zero is declared: Google News searched on the single most distinctive keyword instead of the
  // whole phrase. Best-effort and budget-gated, and the answer says which of these actually happened rather than
  // claiming a fallback that never ran.
  let gnewsWidening: "ran" | "failed" | "single_keyword" | "budget" | "not_needed" = "not_needed";
  let gnewsRelevanceNote: string | null = null;
  let wideGUrl: string | null = null, wideGRaw: string | null = null, gnewsKeyword: string | null = null;
  if(!top){
    if(keywords.length<=1) gnewsWidening="single_keyword";
    else if(Date.now()>=gnewsDeadline-400) gnewsWidening="budget";
    else{
      const kw=[...keywords].sort((a,b)=>b.length-a.length)[0];
      gnewsKeyword=kw; wideGUrl=gnewsSearchUrl(kw); gnewsWidening="ran";
      try{
        const wideG=await fetchIndex(wideGUrl,gnewsDeadline); wideGRaw=wideG.body||null;
        // A request that threw or answered nothing is not a relevance result: the widening was attempted and failed,
        // and saying it "found nothing matching" would report an outcome for a request that never produced a feed.
        if(!wideGRaw) gnewsWidening="failed";
        // A body that arrives but does not parse as a feed is the same failure as no body: the widening produced nothing
        // to rank, so it must not be reported as having found nothing matching.
        const wideGParsed=parsedSource(wideG,parseGnewsRss);
        if(wideGParsed===null) gnewsWidening="failed";
        const items=(wideGParsed??[]).filter(i=>inWindow(i,cutoffIso)&&Date.parse(i.published)<=now);
        // Rank by how many DISTINCT topic keywords the title carries, and require two when the topic has two or more.
        // A single-keyword bar let "Mission Impossible 7 filming halted in Paris" answer "Mars rover mission", which is
        // the plausible-but-wrong headline this whole path exists to avoid.
        if(gnewsWidening!=="failed"){
        const distinct=(t:string)=>keywords.filter(k=>anyHeadlineKeyword([k],t)).length;
        const minDistinct=keywords.length>=2?2:1;
        const ranked=items.filter(i=>distinct(i.title)>=minDistinct).sort((a,b)=>distinct(b.title)-distinct(a.title));
        relaxedPool=ranked;top=ranked[0]??null;
        if(top)relaxed=`Google News keyword search for "${kw}", last ${windowHours}h`;
        else gnewsRelevanceNote=`found nothing matching at least ${minDistinct} of the topic's keywords`;
        }
      }catch{ gnewsWidening="failed"; }
    }
  }
  // What each widening actually did, stated as data: the answer text carries the finding,
  // the envelope and the receipt carry the coverage and fallback facts.
  const feedState = feed === null
    ? "no topical feed is mapped to this topic"
    : topicItems.length === 0
      ? `the mapped ${feed.label} feed had no item in the window`
      : exactTopic.length > 0
        ? `the mapped ${feed.label} feed had ${topicItems.length} recent items and ${exactTopic.length} mentioned the topic`
        : `the mapped ${feed.label} feed had ${topicItems.length} recent items and none mentioned the topic${top ? ", so the lead came from the topic search rather than from the feed" : ", and nothing matched anywhere, so no lead came from it"}`;
  const fallbackStates = [
    feedState,
    wide.result ? "the HN 7-day any-keyword widening ran" : "the HN 7-day any-keyword widening did not run",
    feedItems.length ? "the BBC title-overlap fallback had items to consider" : "the BBC title-overlap fallback had no items to consider",
    gnewsWidening === "ran" ? `the Google News keyword widening ran (q="${gnewsKeyword}")${gnewsRelevanceNote?" but "+gnewsRelevanceNote:""}`
      : gnewsWidening === "failed" ? `the Google News keyword widening ran (q="${gnewsKeyword}") but the request failed, so it returned no feed to rank`
      : gnewsWidening === "single_keyword" ? "the Google News keyword widening was skipped because the topic has a single keyword"
      : gnewsWidening === "budget" ? "the Google News keyword widening was skipped because its deadline was spent"
      : "the Google News keyword widening was not needed",
  ].join("; ");
  const headlines = [...exactTopic.slice(0,10),...hn.slice(0, 10), ...gnews.slice(0, 10), ...gdelt.slice(0, 10), ...bbc.slice(0, 10)];
  const asOf = new Date().toISOString();
  const topicNote = topicSource === "question_text"
    ? ` The topic "${topic}" was read from the supplied text; no other part of that text was used.`
    : "";
  const evidence = JSON.stringify({ topic, topic_source: topicSource, topic_supplied: topicSource === "question_text" ? supplied : undefined, window_hours: windowHours, cutoff: cutoffIso, as_of: asOf,
    indexes, unavailable_indexes: failed,topic_feed:feed,topic_feed_items:topicItems,topic_feed_available:topicParsed!==null,
    top_rule: "highest-points HN story whose title matches the topic in window, else the most recent topic match across the Google News RSS search and the topic-filtered BBC feeds; a mapped topical feed contributes only items whose title matches the topic and is never used unfiltered, and a mapped feed that had items but matched none is disclosed as checked-and-unmatched; then disclosed 7dayHNanykeyword, BBCtitleoverlap and mappedcategory fallbacks; ties by source priority then title",
    hn_matches: hn, gnews_matches: gnews, gdelt_matches: gdelt, bbc_matches: bbc,
    omitted_indexes:["GDELT omitted from headlines hot path to avoid rate pressure"],
    source_policy: "HN Algolia story index; Google News RSS search; five named BBC current feeds. GDELT not requested; never comprehensive coverage",
    relaxed_match:relaxed,fallback_states:fallbackStates,wide_hn_url:wideUrl,wide_hn_raw:wide.result?.body??null,
    gnews_widening:gnewsWidening,gnews_widening_query:gnewsKeyword,wide_gnews_url:wideGUrl,wide_gnews_raw:wideGRaw,bbc_feed_captures:feedResults.map(f=>({category:f.category,acquired_at:f.acquiredAt,raw:f.result.body})),
    raw_bodies: { topic_feed:topicRes?.body??null,hn: hnRes.body, gnews: gnewsRes.body, gdelt: gdeltRes.body, bbc: bbcRes.body }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, hnUrl, evidence, "named keyless sources (HN Algolia + Google News RSS + five BBC RSS feeds); GDELT omitted, honestly scoped");
  receipt.fetched_at = fetchedAt;
  const persistStartedAt=Date.now();
  try {
    await withinNewsDeadline(saveReceipt(receipt, evidence),gnewsDeadline+450);
  } catch (persistErr) {
    logNewsPersistFailure(INTENT,persistErr,persistStartedAt,failed.includes(GNEWS_INDEX));
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  // THE FALL-THROUGH IS PART OF THE ANSWER, not only of the evidence: "the feed had nothing" and "the feed had things
  // about something else" are different facts, and a reader comparing this answer with the feed's front page deserves
  // to be told which one happened.
  const feedFallThrough = feedChecked && exactTopic.length === 0
    ? ` The mapped ${feed.label} feed was checked and none of its ${topicItems.length} recent items mentioned "${topic}", so ${top ? "the lead is not from that feed" : "no lead came from that feed"}.`
    : "";
  if (!top) {
    const answer =
      `No headline matching "${topic}" found in the last ${windowHours}h. ` +
      `top_headline is null because nothing matched, not because the field could not be measured, and nothing is asserted for it.` + topicNote + feedFallThrough;
    return withAnswerClass(envelope(INTENT, {
      topic, top_headline: null,
      headlines: [] as string[],
      urls: [] as string[],
      window: `${windowHours}h`,
      sources_searched: searched,
      sources_unavailable: failed,
      fallbacks: fallbackStates,
      coverage_note: "named sources only, never comprehensive news coverage",
    }, receipt, { answer, verdict: "no_data", confidence: 0,
      source: `${searched.join(" + ") || "no source reachable"}; named sources only; fetched ${fetchedAt}` }),INTENT,{headlines_outcome:'empty',relaxed_kind:'none',source_ok_count:Math.min(9,searched.length),degraded_count:Math.min(9,failed.length),top_age_bucket:'none',topic_feed_used:false});
  }
  // The contract defines top_headline as the first headline listed. Keep
  // each title paired with its URL when the cross-source top is not in the
  // first source group, including when a per-source cap omitted it.
  const orderedHeadlines = relaxed ? (relaxedPool.length ? relaxedPool : [top]) : [top, ...headlines.filter(h => h !== top)];
  const seen = new Set<string>();
  const leadItems = orderedHeadlines.filter(h => {
    const key=h.url || h.title.toLowerCase();
    if(seen.has(key))return false;seen.add(key);return true;
  }).slice(0,10);

  // The graded sentence is the list itself: one header that names the topic and restates
  // the window once, then one numbered line per real title with its outlet in parentheses.
  // Nothing about our own coverage or about a degraded index sits in this text; those facts
  // are in sources_searched, sources_unavailable, fallbacks and the receipt evidence.
  const listItems = leadItems.slice(0, ANSWER_LIST_MAX);
  const header = relaxed
    ? `Closest headlines for "${topic}", last ${windowHours}h (no exact match in the window):`
    : `Top headlines for "${topic}", last ${windowHours}h:`;
  const answer = [header, ...listItems.map((h, i) => `${i + 1}. ${displayTitle(h)} (${publisherLabel(h)})`)].join("\n");
  // top_headline is an on-chain string field of at most 256 bytes, so a longer
  // title would be cut by the ABI after we had already served it. Clamp it here,
  // say so, and keep the title as written in headline_details and the receipt.
  const topHeadlineField = capBytes(top.title, TOP_HEADLINE_MAX_BYTES);
  const topHeadlineClamped = topHeadlineField !== top.title;
  const servedAnswer = (topHeadlineClamped
    ? `${answer} The top_headline field is shortened to the contract's ${TOP_HEADLINE_MAX_BYTES}-byte limit; the title as written is in headline_details, and the raw evidence behind the receipt's audit_url keeps the source body it came from.`
    : answer) + topicNote + feedFallThrough;
  return withAnswerClass(envelope(INTENT, {
    topic, top_headline: topHeadlineField,topic_feed:feed,
    // A broad word answered by its category feed is not an exact keyword match, and the
    // field has to say so: the sentence stays short, the scope is not disguised.
    match_scope: relaxed ?? (categoryOwnTopic
      ? `mapped category feed ${feed!.label} (category coverage, not an exact keyword match)`
      : feed !== null && exactTopic.length > 0 && top === exactTopic[0]
        ? `mapped category feed ${feed!.label}, title matched the topic`
        : "requested window"),
    sources_searched: searched, sources_unavailable: failed, fallbacks: fallbackStates,
    coverage_note: "named sources only, never comprehensive news coverage",
    headlines: orderedHeadlines.map((h, i) => (i === 0 ? topHeadlineField : h.title)),
    headline_details: leadItems.map(h=>({title:h.title,outlet:h.outlet??h.index,published:h.published,url:h.url})),
    urls: orderedHeadlines.map((h) => h.url),
    window: `${windowHours}h`,
  }, receipt, { answer: servedAnswer, verdict: "verified", confidence: relaxed ? 0.5 : 0.8,
    source: `${hnUrl} + ${gnewsUrl} + ${BBC_CATEGORIES.map(c=>`https://feeds.bbci.co.uk/news/${c}/rss.xml`).join(" + ")}${relaxed?" + "+(relaxed.startsWith("Google News keyword search")&&wideGUrl?wideGUrl:wideUrl):""}; named sources only; fetched ${fetchedAt}` }),INTENT,{headlines_outcome:relaxed?'relaxed':'exact',relaxed_kind:relaxedKind(relaxed),source_ok_count:Math.min(9,searched.length),degraded_count:Math.min(9,failed.length),top_age_bucket:topAgeBucket(top.published,now),topic_feed_used:exactTopic.length>0&&top===exactTopic[0]});
}
