import { createHash } from "node:crypto";
import{academicDate,academicSortKey,academicDatePolicy}from'./academicDate';
import {openAlexAnswer} from './openAlexAcademic';
// Closed label for the openalex_failure log line only; the thrown error is tagged in openAlexAcademic.ts. Untagged is 'transport'.
const OPENALEX_FAILURE_CLASSES=['http_429','http_402','http_403','http_5xx','http_other','timeout','body_limit','parse','transport'];
const openAlexFailureClass=(error:unknown):string=>{const c=(error as any)?.openalexClass;return typeof c==='string'&&OPENALEX_FAILURE_CLASSES.includes(c)?c:'transport';};
// ACADEMIC_SEARCH_GENERAL: DOI-bearing scholarly metadata.
// OpenAlex primary, Crossref fallback. Each answer names exactly one index;
// rankings, corpus counts and citation counts are never combined across indexes.
// Both publication year and venue cannot be absent from a returned record.
// Metadata is not proof of quality or peer review. No personal contact is sent.
import { badRequest, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { withAnswerClass, byteLenBucket, resultBucket } from "../core/answerClass";

import {cachedAcademicBody,normalizeAcademicQuery} from './academicSourceCache';
export const INTENT = "ACADEMIC_SEARCH_GENERAL";
const ROWS = 5;
/** Words that switch the search to the recent-publication window. Also read by the refusal log label. */
export const ACADEMIC_RECENT_RE = /\b(?:recent|latest|new|current|this\s+year)\b/i;
/** Onchain request slot caps query at 256 bytes. */
/** The onchain request slot is 256 bytes; the search provider is asked with at most this many. */
const SEARCH_SLOT_BYTES = 256;
/** Longest question accepted at all; above this the request is refused. */
const MAX_QUERY_BYTES = 2000;

/**
 * The search string for a question longer than the 256-byte slot: control
 * characters become spaces, whitespace collapses, and the text is cut at the
 * last whole word that fits. The cut never lands inside a multibyte character.
 * A single word longer than the slot is cut at a character boundary.
 */
export function cleanQuery(q: string): string {
  return q.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}
export function fitSearchQuery(q: string): string {
  const clean = cleanQuery(q);
  if (Buffer.byteLength(clean, "utf8") <= SEARCH_SLOT_BYTES) return clean;
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > SEARCH_SLOT_BYTES) break;
    out += ch;
    used += size;
  }
  if (out.length < clean.length && !/\s/.test(clean[out.length])) {
    const cut = out.lastIndexOf(" ");
    if (cut > 0) out = out.slice(0, cut);
  }
  return out.trimEnd();
}
/** Disclosure for a question that did not fit the search slot. */
export interface QueryTruncation { original_bytes: number; original_sha256: string; used_query: string; used_query_is_prefix: boolean }
export function truncationSentence(t: QueryTruncation): string {
  const n = Buffer.byteLength(t.used_query, "utf8");
  const how = t.used_query_is_prefix ? `the search used only its first ${n} bytes` : `the search used a cleaned and shortened form of the question (${n} of ${t.original_bytes} bytes)`;
  return `The question was longer than the search slot (${t.original_bytes} bytes), so ${how}; these results do not answer the full question. `;
}
/**
 * A question that quotes a title is searched by that title, not by the whole
 * sentence. Only double quotes are read, straight or curly: single quotes also
 * mark contractions and possessives, so they would cut a title in half.
 * A span must be at least 12 characters and at least 3 words to count as a
 * title; a shorter quoted fragment is ordinary prose, not a title.
 */
// The span must sit flush against both quotes. Without that, a closing quote in one
// place and an opening quote in another read as one span: in
// 'What do "LLMs" mean for the future of "work"?' the words between the two pairs
// would be taken for a title.
const QUOTED_SPAN_RE = /["\u201c\u201d\u201e\u00ab\u00bb]([^\s"\u201c\u201d\u201e\u00ab\u00bb](?:[^"\u201c\u201d\u201e\u00ab\u00bb]{10,598})[^\s"\u201c\u201d\u201e\u00ab\u00bb])["\u201c\u201d\u201e\u00ab\u00bb]/g;
export function quotedTitle(q: string): string | null {
  let best: string | null = null;
  for (const match of q.matchAll(QUOTED_SPAN_RE)) {
    const span = match[1].replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "").trim();
    if (span.split(" ").length < 3) continue;
    if (!best || span.length > best.length) best = span;
  }
  return best;
}
/** True when the index's own top record is the title that was asked for. Punctuation, case and accents are not the question. */
export function sameTitle(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return norm(a) === norm(b);
}
/** Disclosure for a question that named a title: what was searched, and whether the index returned that title. */
export function titleScopeSentence(quoted: string, topTitle: string | null, trunc?: QueryTruncation): string {
  if (trunc) {
    const n = Buffer.byteLength(trunc.used_query, "utf8");
    const how = trunc.used_query_is_prefix ? `the search used only its first ${n} bytes` : `the search used a cleaned and shortened form of it (${n} of ${trunc.original_bytes} bytes)`;
    return `The question quoted a title longer than the search slot (${trunc.original_bytes} bytes), so ${how}; these results do not answer the full title. `;
  }
  const head = `The question quoted a title, so the search used that title: "${quoted}". `;
  if (topTitle === null) return head;
  return sameTitle(quoted, topTitle) ? head : head + `The index's top record is a different title, so this is the closest record it holds, not an exact title match. `;
}
/** Public pool, no mailto (maintainer decision 2026-11-23: no
 * personal address in a public repo or third-party logs). The
 * User-Agent identifies the project by its public site instead. */
const UA = "VeriReceipt/2.0 academic-search observer (+https://verireceipt.vercel.app)";

export interface AcademicPaper {
  publication_date?: string|null;
  date_precision?:string;
  title: string;
  doi: string;
  authors: string[];
  publication_year: number | null;
  venue: string | null;
  work_type: string | null;
  crossref_citation_count: number | null;
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function paperMetadata(item: Record<string, unknown>): Omit<AcademicPaper, "title" | "doi"> {
  const authors = Array.isArray(item.author) ? item.author.flatMap((author: unknown) => {
    if (!author || typeof author !== "object" || Array.isArray(author)) return [];
    const a = author as Record<string, unknown>;
    const name = text(a.name) ?? [text(a.given), text(a.family)].filter(Boolean).join(" ");
    return name ? [name] : [];
  }) : [];
  // Only the source's published date. Never substitute deposit/index/create dates.
  const date = item.published as { "date-parts"?: unknown } | null;
  const parts = date && typeof date === "object" ? date["date-parts"] : undefined;
  const year = Array.isArray(parts) && Array.isArray(parts[0]) ? parts[0][0] : undefined;
  const count = item["is-referenced-by-count"];
  return {
    authors,
    publication_year: typeof year === "number" && Number.isInteger(year) && year >= 1 && year <= 9999 ? year : null,
    venue: Array.isArray(item["container-title"]) ? text(item["container-title"][0]) : null,
    work_type: text(item.type),
    crossref_citation_count: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null,
  };
}
export function parseCrossrefWorks(raw: string, limit: number = ROWS,includeDates=false): { total: number; papers: AcademicPaper[]; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw upstreamUnavailable("CROSSREF_BAD_BODY", "Crossref returned a non-JSON body");
  }
  const message = (parsed as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) {
    throw upstreamUnavailable("CROSSREF_BAD_BODY", "Crossref body has no message object");
  }
  const totalRaw = (message as { "total-results"?: unknown })["total-results"];
  if (typeof totalRaw !== "number" || !Number.isSafeInteger(totalRaw) || totalRaw < 0 || totalRaw > 1e8) {
    throw upstreamUnavailable("CROSSREF_BAD_BODY", "Crossref body has no numeric total-results");
  }
  const items = (message as { items?: unknown }).items;
  if(!Array.isArray(items))throw upstreamUnavailable("CROSSREF_BAD_BODY","Crossref body has no items array");
  const papers: AcademicPaper[] = [];
  let skipped = 0;
  if (Array.isArray(items)) {
    for (const item of items.slice(0, limit)) {
      if(!item || typeof item!=="object"){skipped++;continue;}
      const titles = (item as { title?: unknown }).title;
      const doi = (item as { DOI?: unknown }).DOI;
      const title = Array.isArray(titles) && typeof titles[0] === "string" ? titles[0].trim() : "";
      if (!title || typeof doi !== "string" || !doi.trim()) { skipped++; continue; }
      const metadata=paperMetadata(item as Record<string, unknown>);
      const parts=(item as any).published?.['date-parts']?.[0];
      papers.push({ title, doi: doi.trim(), ...metadata,...(includeDates?academicDate(parts,metadata.publication_year):{}) });
    }
  }
  return { total: Math.floor(totalRaw), papers, skipped };
}

export async function handleAcademicSearch(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  let q = query.query?.trim();
  if (!q) throw badRequest("MISSING_PARAM", "query is required");
  const originalBytes = Buffer.byteLength(q, "utf8");
  if (originalBytes > MAX_QUERY_BYTES) {
    throw badRequest("QUERY_TOO_LONG", `query must be at most ${MAX_QUERY_BYTES} bytes (got ${originalBytes} bytes)`);
  }
  // A longer question is searched by its first words, and the answer says so.
  const cleaned = cleanQuery(q);
  if (!cleaned) throw badRequest("MISSING_PARAM", "query has no searchable words");
  // A quoted title is the search string; only a question without one is cut to the slot.
  const quoted = quotedTitle(cleaned);
  const quotedBytes = quoted ? Buffer.byteLength(quoted, "utf8") : 0;
  const fitted = fitSearchQuery(quoted ?? cleaned);
  // A quoted title longer than the slot is cut like a long question, and the answer says so.
  const trunc: QueryTruncation | undefined = quoted !== null
    ? (quotedBytes > SEARCH_SLOT_BYTES
        ? { original_bytes: quotedBytes, original_sha256: createHash("sha256").update(quoted, "utf8").digest("hex"), used_query: fitted, used_query_is_prefix: quoted.startsWith(fitted) }
        : undefined)
    : originalBytes > SEARCH_SLOT_BYTES
      ? { original_bytes: originalBytes, original_sha256: createHash("sha256").update(q, "utf8").digest("hex"), used_query: fitted, used_query_is_prefix: q.startsWith(fitted) }
      : undefined;
  const asked = q;
  // A word inside a quoted title is part of the title, not a request for recent work:
  // "A New Method ..." is a 2006 paper, not a question about this year.
  const recentText = quoted ? cleaned.split(quoted).join(" ") : cleaned;
  q = fitted;
  let year:number|undefined;
  if(query.year!==undefined){year=Number(query.year);if(!/^\d{4}$/.test(query.year)||!Number.isInteger(year)||year<1000||year>new Date().getUTCFullYear())throw badRequest('INVALID_YEAR','year must be a four-digit publication year, not in the future');}
  const currentYear=new Date().getUTCFullYear();
  const recent=ACADEMIC_RECENT_RE.test(recentText)?{minYear:year??currentYear-3,maxYear:year??currentYear}:undefined;
  const lenClass=byteLenBucket(asked);
  try{const answered=await openAlexAnswer(q,year,recent,trunc,quoted??undefined);const n=Array.isArray(answered.papers)?answered.papers.length:0;return withAnswerClass(answered,INTENT,{source:'openalex',result_bucket:resultBucket(n),query_len_bucket:lenClass});}catch(error){if((error as any)?.code==='RECEIPT_PERSIST_FAILED')throw error;console.warn(JSON.stringify({event:'openalex_failure',class:openAlexFailureClass(error),fell_back_to:'crossref'}));}
  const url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(normalizeAcademicQuery(q))}&rows=${recent?20:ROWS}${recent?`&filter=from-pub-date:${recent.minYear}-01-01,until-pub-date:${recent.maxYear}-12-31&sort=published&order=desc`:year?`&filter=from-pub-date:${year}-01-01,until-pub-date:${year}-12-31`:""}`;
  const observation = await cachedAcademicBody(recent?`${q} recent:${recent.minYear}-${recent.maxYear} citations:1`:year?`${q} year:${year}`:q,url,UA,body=>{parseCrossrefWorks(body);}).catch((err:unknown)=>{
    if(err&&typeof err==='object'&&'code' in err)throw err;
    throw upstreamUnavailable('CROSSREF_UNREACHABLE','Both scholarly sources unavailable');
  });
  const {body:raw,fetchedAt,staleReason}=observation;
  const ageSeconds=Math.floor((Date.now()-Date.parse(fetchedAt))/1000),stale=Boolean(staleReason);
  const parsedWorks=parseCrossrefWorks(raw,recent?20:ROWS,Boolean(recent));
  const total=parsedWorks.total,eligible=parsedWorks.papers.filter(p=>(p.publication_year!==null||p.venue!==null)&&(year===undefined||p.publication_year===year)&&(!recent||(p.publication_year!==null&&p.publication_year>=recent.minYear&&p.publication_year<=recent.maxYear&&p.crossref_citation_count!==null&&p.crossref_citation_count>=1)));
  if(recent)eligible.sort((a,b)=>academicSortKey(b).localeCompare(academicSortKey(a))||(b.crossref_citation_count??0)-(a.crossref_citation_count??0));
  const papers=eligible.slice(0,ROWS),skipped=parsedWorks.skipped+parsedWorks.papers.length-eligible.length;
  const asOf = fetchedAt;
  const titles = papers.map((p) => p.title);
  const dois = papers.map((p) => p.doi);
  const listing = papers.map((p, i) => `${i + 1}. ${p.title} (` + [
    p.authors.length ? p.authors.join(", ") : "authors unavailable",
    p.publication_year === null ? "publication year unavailable" : String(p.publication_year),
    p.venue ?? "venue unavailable",
    p.work_type ? `type ${p.work_type}` : "work type unavailable",
    p.crossref_citation_count === null ? "Crossref citation count unavailable" : `${p.crossref_citation_count} Crossref citations`,
    `DOI ${p.doi}`,
  ].join("; ") + ")").join("; ");
  // Code-point-safe 80-cell brief: a naive .slice(0, 80) can split a
  // UTF-16 surrogate pair and emit a lone surrogate.
  const briefRaw = papers.length
    ? `${papers.length} of ${total} Crossref matches; top: ${papers[0].title}`
    : `No Crossref matches for this query`;
  const brief = Array.from((stale ? "STALE cached search; " : "")+briefRaw).slice(0, 80).join("");
  const evidence = JSON.stringify({ query: q, ...(quoted ? { search_scope: 'quoted_title', quoted_title: quoted } : {}), ...(trunc ? { query_truncated: true, ...trunc } : {}), as_of: asOf, total_matches: total,...(recent?{recent_window:recent,citation_floor:1,sort:'publication date descending',date_policy:academicDatePolicy}:{}),
    papers, skipped_items: skipped, stale, stale_reason:staleReason, age_seconds:ageSeconds,
    source_policy: "Crossref REST API, keyless public pool (no mailto: maintainer decision 2026-11-23; project User-Agent instead); single source; sorting mode disclosed",
    raw_body: raw, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, url, evidence, recent?'Crossref recent bibliographic search; publication date order with citation floor':"Crossref bibliographic search; relevance order and match count are Crossref's own");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    // A search result is not a receipted answer until its evidence is stored.
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  // The contract's "answer" response field is the envelope's own
  // answer (meta below); the fields object carries the off-chain lists.
  const crossrefResult = envelope(INTENT, {
    papers,...(recent?{recent_window:recent,citation_floor:1,sort:'publication date descending',date_policy:academicDatePolicy}:{}),
    metadata_scope: "Crossref deposited metadata; work type is not proof of peer review; citation counts are Crossref-only",
    paper_titles: titles,
    dois,
    total_matches: total,
    ...(quoted ? { search_scope: 'quoted_title', quoted_title: quoted } : {}),
    ...(trunc ? { query_truncated: true, ...trunc } : {}),
    brief, as_of:asOf, fetched_at:fetchedAt, age_seconds:ageSeconds, stale, ...(stale?{stale_reason:staleReason}:{}),
  }, receipt, {
    answer: (quoted ? titleScopeSentence(quoted, papers.length ? papers[0].title : null, trunc) : trunc ? truncationSentence(trunc) : "") + (recent?`Recent publication window ${recent.minYear}-${recent.maxYear}; at least 1 Crossref citation; newest publication first. ${academicDatePolicy} `:'') + (stale ? `STALE CACHED SEARCH, not a current index query. ${staleReason}; exact result acquired ${fetchedAt}, age ${ageSeconds}s, no titles or counts updated. ` : `Crossref observation acquired ${fetchedAt}, age ${ageSeconds}s; may be cached up to15minutes. `) + (papers.length
      ? `Crossref index: ${total} works match "${q}". Top ${papers.length} by ${recent?'publication date':'Crossref relevance'}: ${listing}. ` +
        (skipped ? `${skipped} returned item(s) lacked title/DOI or both publication year and venue, or did not meet the year/citation filter, and were skipped. ` : "") +
        (recent?"The ranking uses publication date after the citation floor, not a quality judgment;":"The ranking is Crossref's own relevance order, not a quality judgment;")+ " the count is Crossref's index match count, not all scholarly papers on the topic. Metadata is as deposited; work type is not proof of peer review, and citation counts are Crossref-only."
      : `Crossref index: ${total} query matches, but no eligible DOI-bearing records in the returned sample${year?` for ${year}`:""}. Records missing both publication year and venue are omitted. Absence in this sample is not proof no paper exists.`),
    verdict: stale ? "stale" : "verified",
    confidence: stale ? 0.5 : 0.9,
    source: `${url}; Crossref REST API single source, ${recent?'publication date order with citation floor':'Crossref relevance order'}; fetched ${fetchedAt}; acquired ${asOf}`,
  });
  return withAnswerClass(crossrefResult, INTENT, { source: 'crossref', result_bucket: resultBucket(papers.length), query_len_bucket: lenClass });
}
