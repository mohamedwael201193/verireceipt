import {withAnswerClass} from "../core/answerClass";
import {ApiError, unprocessable, upstreamUnavailable} from '../core/errors';
import {eventBody} from './eventSource';
import {noteIssued,noteRefused,type EventSourceLog} from './eventSourceLog';
import {envelope, makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';

/** A body that is not JSON is the source not answering, and it carries its own code so the caller can
 *  answer a named limitation instead of a 5xx. */
function parseSource(raw: string, code: string): any {
    try { return JSON.parse(raw); }
    catch { throw upstreamUnavailable(code, 'source body is not JSON'); }
}
// THE COUNTRY SPELLINGS ARE THE SAME TOKEN. "US" was mapped to "united states" but "U.S." lowercased to
// "u.s." and the \bus\b rule could not fire across the dots, so it collapsed to "u s"; "USA" stayed "usa". Both
// then failed the election gate for a spelling the article title never uses, which costs exactly what the capital
// P cost. The three spellings are reduced before punctuation is stripped, and each is bounded so a name that
// merely contains those letters ("Russia", "USAF") is untouched.
const normalize = (s: string) => s.normalize('NFKC').toLowerCase()
  .replace(/\bu\.s\.a?\.?(?=\s|$)/g, 'united states')
  .replace(/\busa\b/g, 'united states')
  .replace(/\bus\b/g, 'united states')
  .replace(/[^a-z0-9]+/g, ' ').trim();
/** Only a named event or a who-won question is supported, never an arbitrary proposition. */
export function namedEvent(event: string): string {
    // The node's questions arrive as prose ("Resolve official outcome for the US Presidential Election
    // held on November 5, 2024"), so the wrapper is stripped and a year carried only by the date clause
    // is moved to the front, where it names the article ("2024 United States presidential election").
    let title = event.trim()
        .replace(/^resolve\s+(?:the\s+)?official\s+outcome\s+(?:of|for)\s+/i, '')
        .replace(/^the\s+/i, '')
        .replace(/\bUS\b/gi, 'United States')
        .replace(/^who won (?:the )?/i, '')
        .replace(/\s*[?.]+\s*$/, '')
        .trim();
    const dated = /^(.*?)\s+(?:held|scheduled|taking place)\s+on\s+.*?\b((?:19|20)\d{2})\b\.?$/i.exec(title);
    if (dated && !/\b(?:19|20)\d{2}\b/.test(dated[1])) title = `${dated[2]} ${dated[1]}`.trim();
    // A TRAILING NOUN THAT NAMES THE FIELD, NOT THE EVENT (2026-12-21). "2024 United States presidential
    // election winner" is the same event as "2024 United States presidential election" asked for its winner,
    // and the exact-title lookup missed on the appended word alone: the whole question was answered
    // "unresolved" while the same event without it verified three times in the same window. The suffix is
    // stripped only when it is the entire tail and a year still names the event, so an ask whose own title
    // ends in one of these words keeps it ("... runoff winner" is not reduced to "... runoff").
    const askedField = /^(.*?)[\s,]+(?:winner|winners|result|results|outcome|outcomes|final result|final outcome)$/i.exec(title);
    if (askedField && /\b(?:19|20)\d{2}\b/.test(askedField[1])) title = askedField[1].trim();
    if (/^(?:did|will|has|was|is|would|could|should|does|can)\b/i.test(title) || !/\b(?:19|20)\d{2}\b/.test(title))
        // A SHAPE refusal, not a miss: nothing was read, so the caller must not report Wikipedia as searched.
        throw unprocessable('EVENT_SHAPE_REFUSED', 'Wikipedia fallback requires an exact dated event title or who-won question; unsupported conditions are refused');
    return title;
}
export function electionWinner(summary: any, expectedTitle: string): {winner: string; sentence: string; sourceUrl: string} {
    // THE GATE READS THE SAME NORMALISED FORM THE ARTICLE LOOKUP DOES. namedEvent builds the title from the
    // node's prose ("...for the US Presidential Election held on November 3, 2020") by moving the year to the
    // front, and it keeps the asker's capitalisation: the result is "2020 United States Presidential Election",
    // which this gate rejected on the capital P alone while the sentence below it claimed only past-year
    // elections were unsupported. A guard that refuses a supported question is the same defect as one that
    // cannot fire. normalize() lowercases, maps US to United States and collapses punctuation, so every
    // capitalisation of the same title now reaches the same decision.
    // THE GATE ADMITS THE SHAPE; THE IDENTITY CHECK REJECTS THE WRONG ELECTION. This regex deliberately accepts any
    // past-year national presidential election, including a year that is not the one asked about - "2016 United
    // States presidential election" passes here and is refused one line below, because summary.title must equal the
    // expected title. That split is the point: the gate's job is to refuse the wrong KIND of question (a Senate
    // race, a state race, a prospective year), and the identity line's job is to refuse a different election of the
    // right kind. A reader who looks only at this gate would think 2016 was supported; it is not, and tightening
    // this regex to the asked-about year would move the identity refusal up into a place that cannot see the
    // article and would leave the identity check untested.
    const normalisedTitle = normalize(expectedTitle);
    if (!/^(?:19|20)\d{2} united states presidential election$/.test(normalisedTitle) || Number(normalisedTitle.slice(0, 4)) >= new Date().getUTCFullYear())
        throw unprocessable('EVENT_NOT_FOUND', 'Wikipedia fallback currently supports completed past-year United States presidential elections only');
    if (summary.type !== 'standard' || normalize(summary.title ?? '') !== normalize(expectedTitle))
        throw unprocessable('EVENT_NOT_FOUND', 'Wikipedia event identity is not exact');
    const winner = /^(?:Election|Re-election|Second election|First election) of ([A-Z][A-Za-z .'-]{2,70})$/.exec(summary.description ?? '')?.[1];
    const text = typeof summary.extract === 'string' ? summary.extract : '';
    const sentence = text.split(/(?<=[.!?])\s+/).find((s: string) => winner && s.includes(winner) && s.indexOf(winner) < s.indexOf(' defeated ') && !/\b(?:not|never|if|would|could|may|might|expected|projected)\b/i.test(s));
    const sourceUrl = summary.content_urls?.desktop?.page;
    if (!winner || !sentence || typeof sourceUrl !== 'string' || !sourceUrl.startsWith('https://en.wikipedia.org/wiki/'))
        throw unprocessable('EVENT_NOT_FOUND', 'Wikipedia summary does not explicitly establish a supported winner; no outcome is guessed');
    return {winner, sentence, sourceUrl};
}
export async function wikipediaEventOutcome(event: string, primaryBody: string, primaryUrl: string, deadlineAt=Date.now()+2700, log?:EventSourceLog): Promise<Record<string, unknown>> {
    // A shape refusal is recorded where it happens: namedEvent refuses before any read, so this source was never asked.
    let title: string;
    try { title = namedEvent(event); }
    catch (error) { if (error instanceof ApiError && error.code === 'EVENT_SHAPE_REFUSED') noteRefused(log, 'wikipedia'); throw error; }
    const searchUrl = 'https://en.wikipedia.org/w/rest.php/v1/search/page?q=' + encodeURIComponent(title) + '&limit=3';
    noteIssued(log,'wikipedia');
    const search = await eventBody(searchUrl, deadlineAt);
    const pages = parseSource(search.raw, 'WIKIPEDIA_BAD_PAYLOAD').pages;
    if(!Array.isArray(pages))throw upstreamUnavailable('WIKIPEDIA_BAD_PAYLOAD','encyclopedia search response is invalid');
    const matches = Array.isArray(pages) ? pages.filter((p: any) => typeof p.title === 'string' && normalize(p.title) === normalize(title)) : [];
    if (matches.length !== 1 || typeof matches[0].key !== 'string')
        throw unprocessable('EVENT_NOT_FOUND', 'Wikipedia search has no unique exact event-title match');
    const summaryUrl = 'https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(matches[0].key);
    const body = await eventBody(summaryUrl, deadlineAt);
    const summary = parseSource(body.raw, 'WIKIPEDIA_BAD_PAYLOAD');
    const result = electionWinner(summary, title);
    const evidence = JSON.stringify({event, title: summary.title, winner: result.winner, source_url: result.sourceUrl,
        evidence_sentence: result.sentence, source_policy: 'Single-source Wikipedia summary; exact event title and explicit defeated sentence plus election-winner description; no independent corroboration. outcome yes means the named event completed with the cited winner, not an arbitrary proposition.',
        attribution: 'English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged',
        raw_bodies: {primary: primaryBody, search: search.raw, summary: body.raw}, source_urls: [primaryUrl, searchUrl, summaryUrl], fetched_at: body.fetchedAt});
    const receipt = makeReceipt('EVENT_OUTCOME_RESOLUTION_GENERAL', summaryUrl, evidence, 'Wikipedia single-source fallback; no independent corroboration');
    receipt.fetched_at = body.fetchedAt;
    try { await saveReceipt(receipt, evidence); }
    catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'receipt evidence could not be stored; answer unavailable'); }
    const answer = `${summary.title}: ${result.winner} won. Wikipedia states: "${result.sentence}" Single-source Wikipedia fallback, not independently corroborated. English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged. ${result.sourceUrl}`;
    return withAnswerClass(envelope('EVENT_OUTCOME_RESOLUTION_GENERAL', {event, outcome:'yes', resolved_yes:true, winner:result.winner, resolved_at:null, sources:[result.sourceUrl]}, receipt,
        {answer, verdict:'verified', confidence:0.75, source:result.sourceUrl + '; single-source Wikipedia; fetched ' + body.fetchedAt}),'EVENT_OUTCOME_RESOLUTION_GENERAL',{outcome:'yes',source:'wikipedia'});
}
