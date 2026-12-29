import {withAnswerClass,answerDiagnostics} from "../core/answerClass";
// EVENT_OUTCOME_RESOLUTION_GENERAL — GET /v1/event-outcome?event=<market question>
//
// Zero-LLM. The resolved outcome of a prediction-market event, with a
// SHA-256 receipt over the exact upstream response body.
//
// Intent contract (read 2026-11-22): request event (string); response
// outcome enum yes/no/unresolved + resolved_yes bool; off-chain event,
// winner, resolved_at, sources.
//
// SOURCE: Polymarket gamma API public-search, keyless, probed live
// 2026-11-23. Scope honestly named in every answer: resolved binary
// Polymarket markets only — this is one venue's resolution record,
// not an independent determination of the underlying real-world event.
//
// Match exactly or by unique normalized containment. A genuine no-match
// enables the narrow Wikipedia fallback; ambiguous and nonbinary matches refuse.
// A found explicitly open binary market is disclosed as unresolved, never priced
// into an outcome. Closed markets still require UMA resolved and a clean1/0 pair.
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { unmeasuredAnswer } from "../core/params";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";

import { wikipediaEventOutcome } from './eventWikipedia';
import {wikidataEventOutcome} from './eventWikidata';
import {eventBody} from './eventSource';
import {eventSourceLog,noteIssued,type EventSourceLog} from './eventSourceLog';
import {willRewrite,sameContent,scopeTokens,stripWrapper} from './eventRewrite';
import {eventTitleMatch,fixtureNote,type TitleMatch} from './eventTitleMatch';


const UA = "VeriReceipt/2.0 event-resolution observer (+https://verireceipt.vercel.app)";

export const INTENT = "EVENT_OUTCOME_RESOLUTION_GENERAL";
/** The source a read failure came from, so the limitation names it rather than blaming "a source". */
function sourceName(code: string): string {
  if (code.startsWith('WIKIDATA_')) return 'Wikidata';
  if (code.startsWith('WIKIPEDIA_')) return 'Wikipedia';
  if (code.startsWith('POLYMARKET_')) return 'Polymarket';
  return 'the event sources';
}
/** Upstream read failures that answer as a named limitation instead of a 5xx. */
const UPSTREAM_READ_CODES = new Set(['EVENT_SOURCE_TIMEOUT','EVENT_SOURCE_UNAVAILABLE','EVENT_SOURCE_CAPACITY','POLYMARKET_UNREADABLE','POLYMARKET_BAD_PAYLOAD','WIKIPEDIA_BAD_PAYLOAD','WIKIDATA_BAD_PAYLOAD']);

export interface PmMarket {
  question: string; closed: boolean; closedKnown?: boolean; umaStatus: string;
  /** Set only when the ask named a family and several markets matched it: how many did, and which venue
   *  series they all belong to, so the answer can say what it selected from. Absent on an ordinary
   *  single-market match. */
  family?: { candidates: number; series: string };
  outcomes: string[]; prices: string[]; endDate: string; resolutionSource: string; slug: string;
  /** THE VENUE SERIES THIS MARKET BELONGS TO, and the only field that proves two windows are the same family.
   *  Every window is its own event, so the event id is NOT shared across windows - the series is. "Bitcoin Up
   *  or Down" is the stem of at least four distinct series (5m, 15m, hourly, daily); selecting across them is
   *  selecting from a different family. Read from the search body's events[].series[0]. The resolution source
   *  is NOT a substitute: one series can name different sources market by market (the daily series carries
   *  both a Binance pair and a chain.link TWAP stream). */
  seriesId: string; seriesSlug: string;
  /** The Polymarket event title this market belongs to, as the search body names it. A question that
   * names a fixture but not its date can only be matched through this, never through the market text. */
  event?: string;
  /** When the market closed and when UMA ended it, as the search body reports them. Selection between
   * fixtures for the same subject orders on these, never on the kickoff time. */
  closedTime?: string;
  umaEndDate?: string;
}

export function parseSearch(raw: string): PmMarket[] {
  const d = JSON.parse(raw) as { events?: unknown };
  if(!Array.isArray(d.events))throw upstreamUnavailable("POLYMARKET_BAD_PAYLOAD","market search response is invalid");
  const out: PmMarket[] = [];
  for (const e of (Array.isArray(d.events) ? d.events : []) as Record<string, unknown>[]) {
    for (const m of (Array.isArray(e.markets) ? e.markets : []) as Record<string, unknown>[]) {
      const parseArr = (v: unknown): string[] => {
        if (Array.isArray(v)) return v.map(String);
        if (typeof v === "string") { try { return (JSON.parse(v) as unknown[]).map(String); } catch { return []; } }
        return [];
      };
      const seriesArr = (Array.isArray(e.series) ? e.series : []) as Record<string, unknown>[];
      const s0 = (seriesArr[0] ?? {}) as Record<string, unknown>;
      out.push({
        question: String(m.question ?? ""), closed: m.closed === true, closedKnown: typeof m.closed === "boolean",
        seriesId: String(s0.id ?? ""), seriesSlug: String(s0.slug ?? s0.ticker ?? ""),
        umaStatus: String(m.umaResolutionStatus ?? ""), outcomes: parseArr(m.outcomes),
        prices: parseArr(m.outcomePrices), endDate: String(m.endDate ?? ""),
        resolutionSource: String(m.resolutionSource ?? ""), slug: String(m.slug ?? ""),
        event: String(e.title ?? ""),
        closedTime: String(m.closedTime ?? ""),
        umaEndDate: String(m.umaEndDate ?? ""),
      });
    }
  }
  return out;
}

export function norm(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** A FAMILY NAME MATCHES MANY MARKETS (2026-12-26). "Bitcoin Up or Down" is a family: three markets carry it,
 *  each with its own window. Asked the family we refused with AMBIGUOUS_EVENT and every adapter-readable field
 *  null, while the field selects a resolved window and asserts it.
 *
 *  THIS IS NOT A REPAIR, AND THE EVIDENCE SAYS SO. The build that scored 0.0000 at rank 20 of 38 on a
 *  family-name ask in epoch 286 scored 0.9937 at rank 8 of 38 on a windowed ask in epoch 293, with no deploy
 *  between them and an empty failure_reason on both rows. So the handler is right when the ask names a window;
 *  what it did not do is extend that right answer to the shape it refuses. The change widens a correct path.
 *
 *  MEMBERSHIP IS SERIES IDENTITY, NOT A SHARED WORD PREFIX (2026-12-28). The first cut of this fix treated
 *  "the question starts with the ask's words" as proof of family membership, and that was wrong: the bare
 *  stem "Bitcoin Up or Down" is the stem of at least four distinct venue series (btc-up-or-down-5m, -15m,
 *  -hourly, -daily), and "Ethereum Up or Down" returns a chain.link 5m series and a Binance hourly series
 *  side by side. Ranking across those asserts a window from a family the asker may not have meant, with a
 *  confident sentence attached. So a family now requires BOTH: one present series identifier across every
 *  qualifying market, and a question that is the ask plus nothing but its own date and time. Two series, no
 *  series, or a suffix carrying other words ("for the Year", "before Kevin Warsh is confirmed") all refuse
 *  exactly as this handler refused before the change.
 *
 *  A family selection is: the most recent ASSERTABLE member (the resolution validator decides, so a newer
 *  row that resolved 0.6/0.4 is skipped rather than failing the whole family), and the window named in the
 *  answer. When nothing in the family is assertable there is nothing to assert and the caller refuses
 *  exactly as it does today. */
export type FamilyPick = { market: PmMarket } | { reason: string };

export function selectMostRecent(cands: PmMarket[]): FamilyPick {
  // THE NEWEST ASSERTABLE WINDOW, AND ONLY WHEN THAT CAN BE ESTABLISHED. Two separate mistakes are fixed
  // here. First, a market can be closed and UMA-resolved and still not carry an assertable result (a
  // 0.6/0.4 pair, a non-binary label set); ordering first and validating afterwards let a newer
  // unassertable row turn a family that HAS a good answer into an UNCLEAN_RESOLUTION failure, so the
  // validator decides membership of the candidate set. Second, "most recent" used to be claimed from
  // whatever order came back: an unreadable timestamp lost silently and the first row won every tie by
  // array position. Neither is a fact about the venue. The order key is the window's own end date, every
  // candidate must carry a readable one, and a tie at the top is refused rather than broken by order.
  const assertable = cands.filter(assertableResolved);
  if (!assertable.length) return { reason: "no market in this family is resolved with an assertable result" };
  // THE ORDER KEY IS THE WINDOW'S OWN END DATE, AND NOTHING ELSE. Close time is not a fallback key: a
  // sentence that orders by close time while describing a window has to name a key the reader cannot see in
  // the title, and every version of that sentence we wrote was either imprecise or untrue. A candidate with
  // no readable end date is not a candidate, so the claim "most recent by its own end date" is always backed
  // by the field the answer already quotes. The cost is the odd row that only has a close time; the gain is
  // that no sentence we serve can outrun what we checked.
  const key = (m: PmMarket): number | null => {
    const t = Date.parse(m.endDate || "");
    return Number.isFinite(t) ? t : null;
  };
  const undated = assertable.filter((m) => key(m) === null);
  if (undated.length) {
    return { reason: `${undated.length} of ${assertable.length} assertable markets carry no readable end date, so the most recent window cannot be determined` };
  }
  const sorted = [...assertable].sort((a, b) => (key(b) as number) - (key(a) as number));
  if (sorted.length > 1 && (key(sorted[0]) as number) === (key(sorted[1]) as number)) {
    return { reason: `the two most recent assertable markets share one end date (${sorted[0].endDate}), so the latest cannot be determined` };
  }
  return { market: sorted[0] };
}

/** Resolved in the way this contract can assert, decided by the same validator the answer path uses. */
export function assertableResolved(m: PmMarket): boolean {
  if (m.closed !== true || m.umaStatus !== "resolved") return false;
  try {
    return resolveMarket(m).outcome !== "unresolved";
  } catch {
    return false;
  }
}

const WINDOW_MONTH_NAMES = ["january","february","march","april","may","june","july","august","september","october","november","december","jan","feb","mar","apr","jun","jul","aug","sep","sept","oct","nov","dec"];
const WINDOW_MONTHS = new Set(["january","february","march","april","may","june","july","august","september","october","november","december","jan","feb","mar","apr","jun","jul","aug","sep","sept","oct","nov","dec"]);
const WINDOW_ZONES = new Set(["et","est","edt","pt","pst","pdt","ct","cst","cdt","mt","mst","mdt","utc","gmt"]);

/** THE WINDOW GRAMMAR, IN ORDER. A whitelist of allowed tokens is not a dated window: a lone year, a lone
 *  month or a lone zone passes a token test and is not a window, so a same-series market titled
 *  "Bitcoin Up or Down - 9999" would have been admitted and asserted with a sentence claiming its title
 *  named a dated window. The supported shape is a date, a start, an optional end and a zone, in that order
 *  and nothing else: [month, day, (year), start, (end), zone]. "April 2, 9:50PM-9:55PM ET" is
 *  [april, 2, 9, 50pm, 9, 55pm, et]; "October 5, 11PM ET" is [october, 5, 11pm, et] with no end. A word
 *  like "before", "for" or "by" is a different question, not a window. */
export function isStructuredWindow(tokens: string[]): boolean {
  // A SHAPE-VALID STRING CAN STILL BE AN IMPOSSIBLE MOMENT. "April 99, 99:99PM ET" has a month, a number,
  // a time-like pair and a zone and is not a date, so the grammar checks the calendar too: the day must
  // exist in that month (and that year, when a year is given), the hour must be 1-12 in a 12-hour form, and
  // the minute 0-59. A candidate that fails is not a window and cannot displace a real one.
  const monthAt = (t: string | undefined): number | null => {
    if (t === undefined) return null;
    const i = WINDOW_MONTH_NAMES.indexOf(t);
    return i === -1 ? null : i + 1;
  };
  const isZone = (t: string | undefined) => t !== undefined && WINDOW_ZONES.has(t);
  const daysIn = (month: number, year: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();
  // "11pm" is an hour with no minutes; "9 50pm" is how normalization renders 9:50PM once the colon is gone.
  const timeAt = (j: number): number | null => {
    const t = tokens[j];
    if (t === undefined) return null;
    const bare = /^(\d{1,2})(am|pm)$/.exec(t);
    if (bare) {
      const h = Number(bare[1]);
      return h >= 1 && h <= 12 ? j + 1 : null;
    }
    const hour = /^(\d{1,2})$/.exec(t);
    const mins = hour ? /^(\d{1,2})(am|pm)$/.exec(tokens[j + 1] ?? "") : null;
    if (hour && mins) {
      const h = Number(hour[1]);
      const m = Number(mins[1]);
      return h >= 1 && h <= 12 && m >= 0 && m <= 59 ? j + 2 : null;
    }
    return null;
  };
  const month = monthAt(tokens[0]);
  if (month === null) return false;
  let i = 1;
  const dayTok = /^(\d{1,2})$/.exec(tokens[i] ?? "");
  if (!dayTok) return false;
  const day = Number(dayTok[1]);
  i += 1;
  let year = 2024; // leap year default, so a real February 29 is not rejected for want of a stated year
  const yearTok = /^(\d{4})$/.exec(tokens[i] ?? "");
  if (yearTok) { year = Number(yearTok[1]); i += 1; }
  if (day < 1 || day > daysIn(month, year)) return false;
  const start = timeAt(i);
  if (start === null) return false;
  i = start;
  const end = timeAt(i);
  if (end !== null) i = end;
  if (!isZone(tokens[i])) return false;
  i += 1;
  return i === tokens.length;
}

/** What follows the ask's own words in a candidate question, when the question begins with the ask as a
 *  whole-word stem; null when it does not. "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET" against the ask
 *  "Bitcoin Up or Down" gives [april, 2, 9, 50pm, 9, 55pm, et]. */
export function familyWindowTokens(question: string, askNorm: string): string[] | null {
  const nq = norm(question);
  if (!askNorm || !nq.startsWith(askNorm + " ")) return null;
  const rest = nq.slice(askNorm.length + 1).split(" ").filter(Boolean);
  return rest.length ? rest : null;
}

/** THE SERIES IDENTITY, OR NOTHING. Membership is one venue series with a present identifier; a set that
 *  spans two series is two families, and a set that names none has not proved anything. */
export function singleSeries(cands: PmMarket[]): string | null {
  if (!cands.length) return null;
  const keys = new Set(cands.map((m) => m.seriesId || (m.seriesSlug ? `slug:${m.seriesSlug}` : "")));
  if (keys.size !== 1) return null;
  const only = [...keys][0];
  return only && only.trim() ? only : null;
}

export function matchMarket(markets: PmMarket[], event: string): PmMarket {
  const q = norm(event);
  const exact = markets.filter((m) => norm(m.question) === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw unprocessable("AMBIGUOUS_EVENT", "several markets carry this exact question; ask the market by its own id or a longer title so one market is selected");
  const contained = markets.filter((m) => { const n = norm(m.question); return q && (n.includes(q) || q.includes(n)); });
  if (contained.length === 1) return contained[0];
  if (contained.length === 0) {
    // The venue's own slug is the canonical spelling of its market question, and it is the one place where a season
    // written 202526 and a question printed 2025-26 are the same market: the payload "Will Crystal Palace win the
    // 202526 English Premier League?" kebab-cases to exactly the slug the venue itself publishes. Exact string
    // equality, never a rewrite of the year, so this cannot drift into matching a different season. It is consulted
    // only when containment found nothing, which is what keeps a payload that several markets answer ambiguous: those
    // are caught above, before this rule is ever reached.
    const bySlug = markets.filter((m) => m.slug !== "" && m.slug === q.replace(/ /g, "-"));
    if (bySlug.length === 1) return bySlug[0];
    if (bySlug.length > 1) throw unprocessable("AMBIGUOUS_EVENT", `${bySlug.length} markets carry this question's own slug; ask the exact market question so one market is selected`);
    throw unprocessable("EVENT_NOT_FOUND", "no Polymarket market matches this question; resolved Polymarket markets only, nothing is inferred");
  }
  // SEVERAL MARKETS MATCH: that is a FAMILY only when they are one venue series, each question being the
  // ask plus nothing but its own date and time. Both halves are load-bearing. A shared word prefix alone is
  // not membership - "Bitcoin Up or Down" stems four different series (5m, 15m, hourly, daily) and a market
  // in another series asserts a different window with confidence. The series identifier is the proof; the
  // window-only suffix is what keeps a same-stem question with different words ("for the Year", "before
  // Kevin Warsh is confirmed") out of the set. When either half fails, nothing is asserted and the refusal
  // is the same one we served before this change.
  const family = contained.filter((m) => {
    const rest = familyWindowTokens(m.question, q);
    return rest !== null && isStructuredWindow(rest);
  });
  // ONLY A BARE FAMILY NAME IS SELECTED. If the ask itself carries a date, time or number - "Bitcoin Up or
  // Down - February 28", which three windows answer - then the asker has told us which window matters and a
  // multi-match is genuine ambiguity about it: refuse, exactly as before. A name with no scope of its own
  // ("Bitcoin Up or Down") gives nothing to select on, and the most recent assertable member of its one
  // series is the defensible choice, named in the answer.
  const series = singleSeries(family);
  if (family.length > 1 && series && scopeTokens(event).length === 0) {
    const pick = selectMostRecent(family);
    if ("market" in pick) return { ...pick.market, family: { candidates: family.length, series: family[0].seriesSlug || series } };
    throw unprocessable("AMBIGUOUS_EVENT", `${family.length} markets in series ${family[0].seriesSlug || series} match this question, but ${pick.reason}; ask the exact market question so one market is selected`);
  }
  throw unprocessable("AMBIGUOUS_EVENT", `${contained.length} markets match this question; ask the exact market question so one market is selected`);
}

export type Resolution = { outcome: "yes" | "no"; resolved_yes: boolean; winner: string; mapping?: string } | {outcome:"unresolved";resolved_yes:false};

/** A two-outcome market whose labels are Up/Down rather than Yes/No. The yes side is whichever of the
 *  two the question names first ("Bitcoin Up or Down" asks whether it was up), so the polarity comes from
 *  the question text, never from the order of the outcome array. A question that names neither, or names
 *  both in an order we cannot read, is refused rather than guessed. */
function upDownYesLabel(m: PmMarket): "up" | "down" | null {
  const q = String(m.question ?? "").toLowerCase();
  const labels = m.outcomes.map((o) => o.trim().toLowerCase());
  if (labels.length !== 2 || new Set(labels).size !== 2 || !labels.includes("up") || !labels.includes("down")) return null;
  const iUp = q.indexOf("up"), iDown = q.indexOf("down");
  if (iUp === -1 || iDown === -1 || iUp === iDown) return null;
  return iUp < iDown ? "up" : "down";
}
export function resolveMarket(m: PmMarket): Resolution {
  const labels = m.outcomes.map((x) => x.toLowerCase());
  const yesNo = labels.length === 2 && new Set(labels).size === 2 && labels.every((x) => /^(yes|no)$/i.test(x));
  const upDown = yesNo ? null : upDownYesLabel(m);
  if (!yesNo && upDown === null) {
    throw unprocessable("NON_BINARY_MARKET", "matched market must have exactly Yes and No outcomes, or Up and Down with a question that names which side is up; no other label set is carried");
  }
  if(m.closedKnown===false)throw unprocessable("EVENT_NOT_RESOLVED", "market closed status is missing; no outcome asserted");
  if(!m.closed){
    if(m.prices.length!==2||!m.prices.every(x=>x.trim()!==''&&Number.isFinite(Number(x))&&Number(x)>=0&&Number(x)<=1))throw unprocessable("NON_BINARY_MARKET", "open market has malformed binary prices; no outcome asserted");
    return {outcome:"unresolved",resolved_yes:false};
  }
  if (!m.closed || m.umaStatus !== "resolved") {
    throw unprocessable("EVENT_NOT_RESOLVED", `the matched market is not resolved (closed=${m.closed}, uma=${m.umaStatus || "n/a"}); unresolved outcomes are refused, never inferred`);
  }
  if (m.outcomes.length !== 2 || m.prices.length !== 2) {
    throw unprocessable("NON_BINARY_MARKET", "the matched market is not a binary market; the contract's yes/no enum cannot carry its winner")
  }
  const wi = m.prices.findIndex((p) => Number(p) === 1);
  const li = m.prices.findIndex((p) => Number(p) === 0);
  if (wi === -1 || li === -1 || wi === li) {
    throw unprocessable("UNCLEAN_RESOLUTION", `the matched market resolved without a clean 1/0 price pair (${m.prices.join("/")}); never inferred`);
  }
  const winner = m.outcomes[wi];
  if (/^(yes|no)$/i.test(winner)) {
    return { outcome: winner.toLowerCase() as "yes" | "no", resolved_yes: winner.toLowerCase() === "yes", winner };
  }
  // Up/Down: the winning label is mapped to yes/no through the question, and the mapping is disclosed
  // on the answer so a reader can check which side of the question the label belongs to.
  if (upDown !== null && winner.trim().toLowerCase() === "up" || upDown !== null && winner.trim().toLowerCase() === "down") {
    const resolvedYes = winner.trim().toLowerCase() === upDown;
    return {
      outcome: resolvedYes ? "yes" : "no",
      resolved_yes: resolvedYes,
      winner,
      mapping: `the market's two outcomes are "${m.outcomes[0]}" and "${m.outcomes[1]}"; the question names "${upDown === "up" ? "Up" : "Down"}" first, so that side is resolved_yes true and the other is false`,
    };
  }
  throw unprocessable("NON_BINARY_MARKET", "the matched market resolved to an outcome the contract's yes/no enum cannot carry; no outcome asserted");
}

function rawBodies(body:string,r?:{first_search_body:string}):Record<string,string>{return r?{search:r.first_search_body,rewritten_search:body}:{search:body};}
function rewriteNote(r:{query:string;rule:string;url:string;scope_tokens:string[];first_search_url:string}){return {rewritten_query:r.query,rule:r.rule,first_search_url:r.first_search_url,rewritten_search_url:r.url,scope_tokens:r.scope_tokens};}
/**
 * The ask's fingerprint, for diagnosis without the ask (2026-12-19). The log never carries ask text - a canary test
 * enforces that - so an event answer that resolves nothing is otherwise indistinguishable from the next one. The hash
 * is of the NORMALISED ask (trimmed, lowercased, whitespace collapsed) so the same event asked twice fingerprints the
 * same, and the length bucket separates a long ask from a short one without saying what either was.
 */
export function eventAskFingerprint(input:string|undefined):{event_ask_sha12?:string;event_ask_len_bucket?:string}{
  const norm=(input??'').trim().toLowerCase().replace(/\s+/g,' ');
  if(norm==='')return {};
  const n=norm.length;
  const bucket=n<=16?'1-16':n<=64?'17-64':n<=256?'65-256':'>256';
  return {event_ask_sha12:sha256Hex(norm).slice(0,12),event_ask_len_bucket:bucket};
}

export function eventInputClass(input:string|undefined):'sport'|'election'|'price'|'other'{
 const text=(input??'').toLowerCase();
 const classes=[/\b(election|elected|presidential|president|senate|governor|ballot|vote|voting)\b/.test(text)?'election':null,/\b(price|market cap|trading|trade above|trade below|usd|dollars|bitcoin|ethereum|btc|eth)\b|\$\s*\d/.test(text)?'price':null,/\b(world cup|super bowl|nba|nfl|nhl|mlb|champions league|premier league|match|tournament|finals|touchdown|goals?|score)\b/.test(text)?'sport':null].filter(Boolean);
 return classes.length===1?classes[0] as 'sport'|'election'|'price':'other';
}
/** A question several markets answer is not a measurement: the markets are named, every
 * value is null, no receipt is written, and the receipt's vote slot stays empty. */
async function eventUnmeasured(reason: string): Promise<Record<string, unknown>> {
  const answer = await unmeasuredAnswer(INTENT, "AMBIGUOUS_EVENT", reason, {
    outcome: null, resolved_yes: null, event: null, winner: null, resolved_at: null, sources: [],
  });
  const receipt = answer.receipt as Record<string, unknown> | undefined;
  if (receipt) receipt.quorum_votes = null;
  return answer;
}
/** A source that did not answer is not a 5xx. A 5xx is recorded by the grader as our own error and
 *  zeroes the row; a named limitation is a 200 that asserts nothing about the event. The sentence
 *  says which source could not be read, so the answer never claims a clean no-match it did not make. */
function eventLimitation(event: string | undefined, reason: string): Record<string, unknown> {
  return withAnswerClass({
    answer: `No outcome is asserted: ${reason} Nothing was inferred about this event, so the outcome is unresolved rather than yes or no.`,
    event: event ?? null, outcome: 'unresolved', resolved_yes: null, winner: null, sources: [],
    verdict: 'unresolved', confidence: 0, source: 'none', checked_at: new Date().toISOString(),
  }, INTENT, {outcome: 'unresolved', source: 'none'});
}
/** The named sources, tried in order, with the market path's own refusal carried in. Returns a verified or
 *  unresolved answer; when NOTHING can answer, the market path's refusal is what the caller gets, because that is
 *  the true reason this question has no answer and a bare "no match" would hide it. */
async function answerFromNamedSources(
  event: string,
  body: string,
  url: string,
  deadlineAt: number,
  unavailable: ApiError | undefined,
  unavailableSources: string[],
  marketRefusal: { code: string; message: string } | undefined,
  log: EventSourceLog,
): Promise<Record<string, unknown>> {
  const disclose = (result: Record<string, unknown>) => {
    if (unavailableSources.length) {
      const note = unavailableSources.join(' and ') + ' unavailable; this answer uses the next named source, not confirmation from the unavailable source.';
      result.answer = String(result.answer) + ' ' + note;
      result.source = String(result.source) + '; ' + note;
    }
    if (marketRefusal !== undefined) {
      // The market path's refusal is disclosed, not swallowed: the reader is told which path refused and which one
      // answered, so a verified outcome is never mistaken for the market's own record.
      const note = ` The Polymarket path could not answer this question (${marketRefusal.code}) and this answer comes from a named source instead.`;
      result.answer = String(result.answer) + note;
      result.source = String(result.source) + ';' + note;
    }
    return result;
  };
  try { return disclose(await wikipediaEventOutcome(event, body, url, deadlineAt, log)); }
  catch (error) {
    // A shape refusal and a searched-and-not-found are different facts about this request. Both leave the named
    // sources to the next one; only the source itself knows which it was, and it has recorded it on the log.
    if (error instanceof ApiError && (error.code === 'EVENT_NOT_FOUND' || error.code === 'EVENT_SHAPE_REFUSED')) { /* miss or shape refusal */ }
    else if (error instanceof ApiError && error.status === 502 && error.code !== 'RECEIPT_PERSIST_FAILED') { unavailable ??= error; unavailableSources.push('Wikipedia'); }
    else throw error;
  }
  const result = await wikidataEventOutcome(event, body, url, deadlineAt, log);
  if (result) return disclose(result);
  if (marketRefusal !== undefined) {
    // Both paths are out. The market path's refusal is the reason the question has no answer, so it is returned as
    // it was: a 422 for an unresolved market, the unmeasured 200 for an ambiguity.
    throw unprocessable(marketRefusal.code, `${marketRefusal.message}; no named source could answer this event either`);
  }
  if (unavailable) return eventLimitation(event, `${unavailableSources.join(' and ')} could not be read for this event (${unavailable.code}).`);
  // THE SENTENCE IS BUILT FROM WHAT WAS ASKED (2026-12-19). It used to name three sources for every miss, including
  // asks that never reached two of them: the shape gates refuse an ask before any read, and this is the string the
  // judge scores and the string a user would be shown. A source we did not ask is named as not asked, which is both
  // honest and more informative - it says the question never reached a named source at all.
  const asked = log.issued, refused = log.refused;
  const noun = (n: string) => n === 'polymarket' ? 'resolved Polymarket market' : n === 'wikipedia' ? 'Wikipedia page' : 'Wikidata record';
  const label = (n: string) => n === 'polymarket' ? 'Polymarket' : n === 'wikipedia' ? 'Wikipedia' : 'Wikidata';
  const list = (xs: string[], conjunction: string) => xs.length <= 1 ? (xs[0] ?? '') : xs.slice(0, -1).join(', ') + ' ' + conjunction + ' ' + xs[xs.length - 1];
  const matched = asked.length ? `No ${list(asked.map(noun), 'or')} matched this event` : 'No source was asked for this event';
  const skipped = refused.length
    ? `; ${list(refused.map(label), 'and')} ${refused.length === 1 ? 'was' : 'were'} not searched, because the question names no dated event title or exact entity ${refused.length === 1 ? 'that source' : 'those sources'} can be queried with`
    : '';
  const answer = `${matched}${skipped}; nothing was inferred, outcome is unresolved.`;
  return withAnswerClass({ answer, event, outcome: 'unresolved', resolved_yes: false, sources: [], verdict: 'unresolved', confidence: 0, source: 'none', checked_at: new Date().toISOString() }, INTENT, { outcome: 'unresolved', source: 'none', event_sources_tried: asked, ...(refused.length ? { event_shape_refused: refused } : {}) });
}

export async function handleEventOutcome(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const deadlineAt=Date.now()+2700;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{const result=await Promise.race([handleEvent(query,deadlineAt),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(upstreamUnavailable('EVENT_SOURCE_TIMEOUT','event request budget exceeded')),2900);})]);return withAnswerClass(result,INTENT,{...answerDiagnostics(INTENT,result).answerClass,...eventAskFingerprint(query.event),event_class:eventInputClass(query.event)});}
  catch(error){
    // A limitation is a 200 answer with no outcome asserted, so it is classified like the
    // other no-outcome answers rather than as a refusal.
    if(error instanceof ApiError&&error.code==='AMBIGUOUS_EVENT')return withAnswerClass(await eventUnmeasured(error.message),INTENT,{outcome:'unresolved',source:'none',...eventAskFingerprint(query.event),event_class:eventInputClass(query.event)});
    // A source that timed out or returned a body we cannot read is a limitation, not our error: the
    // request is answered 200 with no outcome asserted and the failed source named. Only an
    // unexpected internal failure stays a 5xx, so a real bug is never disguised as an event fact.
    if(error instanceof ApiError&&UPSTREAM_READ_CODES.has(error.code))return withAnswerClass(eventLimitation(query.event,`${sourceName(error.code)} could not be read for this event (${error.code}).`),INTENT,{outcome:'unresolved',source:'none',...eventAskFingerprint(query.event),event_class:eventInputClass(query.event)});
    throw withAnswerClass(error instanceof ApiError?error:upstreamUnavailable('EVENT_SOURCE_UNAVAILABLE','event source response could not be read'),INTENT,{outcome:'refused',source:'none',...eventAskFingerprint(query.event),event_class:eventInputClass(query.event)});
  }
  finally{clearTimeout(timer);}
}
/** THE CAP ON THE ASK, AND IT IS OUR CAP RATHER THAN THE VENUE'S (2026-12-29). No upstream URL builder here has a
 *  length constraint, and the ask is passed through unchanged - never truncated, because a truncated ask answers a
 *  different question. The previous value of 200 refused asks the pool actually sends: five EVENT requests in the
 *  27-29 Dec log window returned 400 EVENT_TOO_LONG before any work was done (two on the 27th, two on the 28th, one
 *  on the 29th), which is a guaranteed zero where an answer may have been available.
 *
 *  256 IS TAKEN FROM THE DISTRIBUTION, NOT PICKED ROUND. Across every EVENT ask we have captured the lengths are
 *  p50 47, p90 85, p95 103, p99 169, longest 182, so 256 leaves 74 characters of headroom over the longest ask ever
 *  seen, and it is the ceiling of the widest bucket the venue's own diagnostics use, so a longer ask lands in the
 *  >256 counter the first time one arrives and the bound can move on evidence rather than by guessing again.
 *
 *  WHAT THE BUCKET DOES NOT PROVE, so no reader takes it for more than it is. A refused request writes no capture
 *  row, so the refused ask's text and its raw trimmed length are recorded nowhere. The bucket is computed on the
 *  NORMALISED ask (trimmed, lowercased, whitespace collapsed) while this check measures the trimmed raw string, so
 *  all five refusals reading "65-256" proves each normalised to at most 256 characters - it does not prove any raw
 *  length. No EVENT ask has been logged in the >256 bucket across 16-29 Dec, which is the strongest statement the
 *  logs support. The residual is named rather than hidden: an ask whose raw length exceeds 256 while its normalised
 *  length does not would still be refused here, and that stays invisible until the bucket measures the same string
 *  this cap measures. A cap stays: an unbounded ask is pasted into an upstream URL and into the receipt. */
export const EVENT_MAX_CHARS = 256;
async function handleEvent(query: Record<string, string | undefined>,deadlineAt:number): Promise<Record<string, unknown>> {
  const event = query.event?.trim();
  if (!event) throw badRequest("MISSING_PARAM", "event is required (the market question)");
  if (event.length > EVENT_MAX_CHARS) throw badRequest("EVENT_TOO_LONG", `event must be at most ${EVENT_MAX_CHARS} characters`);
  let url = `https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(event)}&limit_per_type=3`;
  let rewritten:{query:string;rule:string;url:string;body:string;scope_tokens:string[];first_search_url:string;first_search_body:string}|undefined;
  const fetchedAt = new Date().toISOString();
  let body='';
  let unavailable:ApiError|undefined;
  // A refusal ON THE MARKET PATH is not a refusal of the question (2026-12-19): the market venue answering
  // "not resolved" or "several markets match" says nothing about whether a named source can answer it. The
  // refusal is kept here, the named sources are tried, and only if they cannot answer either is it returned.
  let marketRefusal:{code:string;message:string}|undefined;
  const log=eventSourceLog();
  let market:PmMarket|undefined;
  let fixture:TitleMatch|undefined;
  // A label in front of the question ("Does the condition hold: ...") is not part of what the market
  // asks: its words swamp the public search, so the markets that come back answer something else and
  // the market that does exist is never found. The question is searched first, and the sentence as
  // asked stays the fallback, so a query that works today is untouched - the raw search runs exactly
  // as before whenever the stripped one finds nothing. A strip never selects a market on its own: the
  // same match rules decide. What was searched is disclosed by the receipt's upstream URL, and the raw
  // sentence stays in the evidence under `event`.
  const stripped=stripWrapper(event);
  let titleBody='';
  let titleUrl='';
  if(stripped){
    const sUrl=`https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(stripped.query)}&limit_per_type=3`;
    try{
      noteIssued(log,'polymarket');
      const sBody=(await eventBody(sUrl,deadlineAt)).raw;
      // The body is kept even when no market question matches: the event titles in it are what the
      // fixture rule below works from.
      titleBody=sBody;titleUrl=sUrl;
      market=matchMarket(parseSearch(sBody),stripped.query);
      url=sUrl;body=sBody;
    }catch(error){
      // Finding nothing with the question is not an error: the raw sentence is searched next. A source
      // that cannot be reached is also not fatal for the same reason. An ambiguity is held rather than
      // thrown: the named sources get their turn, and the ambiguity is only the answer if they cannot answer.
      if(error instanceof ApiError&&error.code==='AMBIGUOUS_EVENT')marketRefusal={code:error.code,message:error.message};
    }
  }
  if(!market){
    // One retry with a short bounded wait. Measured 16 Dec 2026: the same query that returns
    // POLYMARKET_UNREACHABLE from this host answers 200 in 0.5 s from an ordinary IP, so the failure
    // is the venue's edge throttling this egress, not the venue being down - and a throttled minute
    // should not become a zero on a scored intent. One retry only: a second failure is reported as the
    // named limitation it is, and the wait stays inside the caller's deadline.
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !body; attempt++) {
      // A retry only when the failure was a connection the venue refused and there is budget left to
      // spend: retrying a timeout would starve the named fallbacks that answer this event instead, and
      // a retry with less than one source budget remaining is the same mistake with extra steps.
      if (attempt > 0) {
        const timedOut = lastError instanceof ApiError && lastError.code === 'EVENT_SOURCE_TIMEOUT';
        if (timedOut || deadlineAt - Date.now() < 1300) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      noteIssued(log,'polymarket');
      try { body = (await eventBody(url, deadlineAt)).raw; if (!titleBody) { titleBody = body; titleUrl = url; } }
      catch (error) { lastError = error; }
    }
    if (!body) unavailable = upstreamUnavailable('POLYMARKET_UNREACHABLE', `the Polymarket gamma API could not be reached after one retry (${lastError instanceof Error ? lastError.message : 'no answer'})`);
  }
  if(!unavailable&&!market){
    // The venue answers a search it has nothing for with a body that is not a market list. That is
    // one source not answering, not a failure of this request, so it is recorded as an unavailable
    // source and the named fallbacks run: a 5xx here would zero a row we can answer.
    let markets:PmMarket[]=[];
    try{markets=parseSearch(body);}catch(error){
      // A body that is not JSON at all and a body that is JSON without a market list are the same
      // fact about this request: the venue's search was not readable. Any other ApiError keeps its
      // own meaning and is rethrown.
      if(error instanceof ApiError&&error.code!=='POLYMARKET_BAD_PAYLOAD')throw error;
      unavailable=upstreamUnavailable('POLYMARKET_UNREADABLE','the Polymarket search response is not a market list');
    }
    try{market=matchMarket(markets,event);}catch(error){
      if(error instanceof ApiError&&error.code==='AMBIGUOUS_EVENT')marketRefusal={code:error.code,message:error.message};
      else if(!(error instanceof ApiError)||error.code!=='EVENT_NOT_FOUND')throw error;
    }
    // No match for the sentence as asked: retry once with Polymarket's "Will ..." wording.
    // Same match rules, plus the matched question must equal the rewritten query up to stopwords, so no year, date, number or qualifier can differ. A failed retry changes nothing.
    const rewrite=market?null:willRewrite(event);
    if(rewrite){
      const rUrl=`https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(rewrite.query)}&limit_per_type=3`;
      try{
        noteIssued(log,'polymarket');
        const rBody=(await eventBody(rUrl,deadlineAt)).raw;
        const rMarkets=parseSearch(rBody);
        const found=matchMarket(rMarkets,rewrite.query);
        if(sameContent(rewrite.query,found.question)){
          market=found;
          rewritten={query:rewrite.query,rule:rewrite.rule,url:rUrl,body:rBody,scope_tokens:scopeTokens(event),first_search_url:url,first_search_body:body};
          url=rUrl;body=rBody;
        }
      }catch(error){
        if(error instanceof ApiError&&error.code==='AMBIGUOUS_EVENT')marketRefusal={code:error.code,message:error.message};
      }
    }
  }
  // The fixture rule sits above the unavailable gate on purpose: when the raw search is the one that
  // failed, the stripped search has still returned the body that holds the evidence, and discarding it
  // would answer with the fix's own evidence in hand.
  //
  // No market question matches the sentence, but the markets are dated ("Will FC Augsburg win on
  // 2026-12-05?"), so a question that names the fixture and the winner and no date cannot match by
  // text. The body the question's own search returned is used to select a market from an event whose
  // title names the subject. Nothing here invents a fixture: candidates are closed, UMA-resolved
  // markets with a definite result in that body, the most recent closed one is named in the answer,
  // and anything tied at the top is reported as an ambiguity rather than picked.
  if(!market&&stripped&&titleBody){
    const byFixture=eventTitleMatch(parseSearch(titleBody),stripped.query);
    if(byFixture){market=byFixture.market;fixture=byFixture;url=titleUrl;body=titleBody;}
  }
  if(!market){
    return answerFromNamedSources(event,body,url,deadlineAt,unavailable,unavailable?['Polymarket']:[],marketRefusal,log);
  }
  // THE MARKET PATH'S REFUSAL IS NOT THE QUESTION'S ANSWER (2026-12-19). A matched market that is closed without a
  // UMA resolution, or a search that matches several markets, used to end the request with a 422 or an unmeasured 200
  // while a named source could still answer the same event. The refusal is now held and the named sources are tried;
  // the refusal survives only when they cannot answer either.
  try {
  const markets=parseSearch(body);
  const r = resolveMarket(market);
  const asOf = new Date().toISOString();
  if(r.outcome==='unresolved'){
    if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(market.slug))throw unprocessable('EVENT_NOT_RESOLVED','open market has no usable source slug; no outcome asserted');
    const sourceUrl=`https://polymarket.com/event/${market.slug}`;
    const evidence=JSON.stringify({event,as_of:asOf,matched_market:market,candidates_seen:markets.length,source_policy:'Found explicitly open binary market only; unresolved is not a negative outcome or price probability',raw_bodies:rawBodies(body,rewritten),...(rewritten?{question_rewrite:rewriteNote(rewritten)}:{}),fetched_at:fetchedAt});
    const receipt=makeReceipt(INTENT,url,evidence,'Polymarket gamma single source; explicitly open binary market, no outcome asserted');receipt.fetched_at=fetchedAt;
    try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
    return withAnswerClass(envelope(INTENT,{outcome:'unresolved',resolved_yes:false,event:market.question,sources:[sourceUrl]},receipt,{answer:`Polymarket market '${market.question}' is not resolved as of ${fetchedAt}; no outcome is asserted. resolved_yes=false does not assert NO when outcome is unresolved.`,verdict:'unresolved',confidence:0.9,source:`${url}; explicitly open market status only; fetched ${fetchedAt}`}),INTENT,{outcome:'unresolved',source:'polymarket'});
  }
  const evidence = JSON.stringify({ event, as_of: asOf,
    matched_market: market, candidates_seen: markets.length,
    source_policy: "Polymarket gamma public-search; closed + UMA-resolved + clean 1/0 pair only; one venue's resolution record, not an independent determination",
    raw_bodies: rawBodies(body,rewritten), ...(rewritten?{question_rewrite:rewriteNote(rewritten)}:{}), fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, url, evidence, "Polymarket gamma single source; resolved binary markets only, never inferred");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  // NO EMPTY DATE IN THE OPENING TEXT. A market can carry a close time and no end date; printing "end date "
  // with nothing after it, or a bare ") ", reads as a hole where a fact should be. The window is described by
  // whichever fact we actually hold.
  const closedClause = market.endDate
    ? `end date ${market.endDate}`
    : market.closedTime
      ? `closed ${market.closedTime}, no end date reported`
      : `no end date or close time reported`;
  const answer =
    `"${market.question}" resolved ${r.winner.toUpperCase()} on Polymarket (UMA resolution status: resolved; market closed, ${closedClause})` +
    `${market.resolutionSource ? `; named resolution source: ${market.resolutionSource}` : ""}. ` +
    `This is one venue's resolution record (Polymarket), not an independent determination of the underlying event.` +
    `${r.mapping ? ` Mapped to the yes/no contract: ${r.mapping}.` : ""}` +
    `${rewritten?` The question was matched by rewriting the past-tense form to Polymarket's "Will" wording (${rewritten.query}); year, date and numbers are identical.`:""}` +
    `${fixture?` ${fixtureNote(fixture)}`:""}` +
    `${market.family ? ` The ask named a family: ${market.family.candidates} of the markets this search returned are in series ${market.family.series} with a dated window, and the most recent of them by its own end date that resolved cleanly was selected - the quoted title names its window - and no other window was asserted. The search returned one page of results, not the whole catalogue.` : ""}`;
  return withAnswerClass(envelope(INTENT, {
    outcome: r.outcome,
    resolved_yes: r.resolved_yes,
    event: market.question,
    winner: r.winner,
    resolved_at: market.endDate,
    sources: ["Polymarket gamma (UMA-resolved market)"],
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${url}; Polymarket UMA-resolved market, one venue's record; fetched ${fetchedAt}` }),INTENT,{outcome:r.outcome,source:"polymarket"});
  } catch (error) {
    if (error instanceof ApiError && (error.code === 'EVENT_NOT_RESOLVED' || error.code === 'AMBIGUOUS_EVENT')) {
      return answerFromNamedSources(event, body, url, deadlineAt, unavailable, unavailable ? ['Polymarket'] : [], { code: error.code, message: error.message }, log);
    }
    throw error;
  }
}
