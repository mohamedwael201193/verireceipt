import {withAnswerClass} from "../core/answerClass";
import {unprocessable, upstreamUnavailable} from '../core/errors';
import {eventBody} from './eventSource';
import {envelope, makeReceipt} from '../core/receipt';
import {saveReceipt} from '../core/storage';

/** A body that is not JSON is the source not answering, and it carries its own code so the caller can
 *  answer a named limitation instead of a 5xx. */
function parseSource(raw: string, code: string): any {
    try { return JSON.parse(raw); }
    catch { throw upstreamUnavailable(code, 'source body is not JSON'); }
}
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\bus\b/g, 'united states').replace(/[^a-z0-9]+/g, ' ').trim();
/** Only a named event or a who-won question is supported, never an arbitrary proposition. */
/** A yes/no question about a completed United States presidential election, resolved to the page it
 *  asks about and the candidate whose victory it asserts. Only this exact shape is supported: the
 *  question must name one candidate, one year and this one office, so the comparison below is between
 *  two names and never an inference about what the question meant. Anything else keeps the old
 *  refusal path, which is what stops an arbitrary proposition from being answered. */
export function electionQuestion(event: string): { title: string; candidate: string } | null {
    const text = event.replace(/\bUS\b/gi, 'United States').replace(/\?$/, '').trim();
    const m = /^(?:did|will)\s+(.{2,60}?)\s+win\s+(?:the\s+)?((?:19|20)\d{2})\s+united states presidential election$/i.exec(text);
    if (!m) return null;
    const candidate = m[1].trim();
    if (!/^[A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3}$/.test(candidate)) return null;
    return { title: `${m[2]} United States presidential election`, candidate };
}
/** How a question's candidate compares with the winner the page names. The surname is the last
 *  normalised token, which is how a person is asked about ("Did Biden win"): same surname and the
 *  same full name answers yes, a surname-only question answers yes, a different surname answers no,
 *  and the same surname with a different full name answers nothing at all. That last case is where an
 *  alias or a middle initial lands, and refusing it is the same answer this intent gave before
 *  questions were supported, so the worst case is a refusal rather than a confident wrong no. */
export function candidateVerdict(candidate: string, winner: string): 'yes' | 'no' | 'unresolved' {
    const c = normalize(candidate), w = normalize(winner);
    if (!c || !w) return 'unresolved';
    if (c === w) return 'yes';
    const tokens = c.split(' ');
    if (tokens[tokens.length - 1] !== w.split(' ').slice(-1)[0]) return 'no';
    return tokens.length === 1 ? 'yes' : 'unresolved';
}
export function namedEvent(event: string): string {
    const title = event.replace(/\bUS\b/gi, 'United States').replace(/^who won (?:the )?/i, '').replace(/\?$/, '').trim();
    if (/^(?:did|will|has|was|is|would|could|should|does|can)\b/i.test(title) || !/\b(?:19|20)\d{2}\b/.test(title))
        throw unprocessable('EVENT_NOT_FOUND', 'Wikipedia fallback requires an exact dated event title or who-won question; unsupported conditions are refused');
    return title;
}
export function electionWinner(summary: any, expectedTitle: string): {winner: string; sentence: string; sourceUrl: string} {
    if (!/^(?:19|20)\d{2} United States presidential election$/.test(expectedTitle) || Number(expectedTitle.slice(0, 4)) >= new Date().getUTCFullYear())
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
export async function wikipediaEventOutcome(event: string, primaryBody: string, primaryUrl: string, deadlineAt=Date.now()+2700): Promise<Record<string, unknown>> {
    const question = electionQuestion(event);
    const title = question ? question.title : namedEvent(event);
    const searchUrl = 'https://en.wikipedia.org/w/rest.php/v1/search/page?q=' + encodeURIComponent(title) + '&limit=3';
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
    const verdict = question ? candidateVerdict(question.candidate, result.winner) : 'yes';
    if (verdict === 'unresolved')
        throw unprocessable('EVENT_NOT_FOUND', `the question names ${question!.candidate}, which is not the winner's full name (${result.winner}); a shared surname alone is not enough to answer yes or no, so nothing is asserted`);
    const evidence = JSON.stringify({event, title: summary.title, winner: result.winner, source_url: result.sourceUrl,
        evidence_sentence: result.sentence, source_policy: 'Single-source Wikipedia summary; exact event title and explicit defeated sentence plus election-winner description; no independent corroboration. outcome yes means the named event completed with the cited winner, not an arbitrary proposition.',
        attribution: 'English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged',
        raw_bodies: {primary: primaryBody, search: search.raw, summary: body.raw}, source_urls: [primaryUrl, searchUrl, summaryUrl], fetched_at: body.fetchedAt});
    const receipt = makeReceipt('EVENT_OUTCOME_RESOLUTION_GENERAL', summaryUrl, evidence, 'Wikipedia single-source fallback; no independent corroboration');
    receipt.fetched_at = body.fetchedAt;
    try { await saveReceipt(receipt, evidence); }
    catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'receipt evidence could not be stored; answer unavailable'); }
    // A question that named a candidate is answered by comparing that name with the winner the
    // summary establishes. Both names come from the same body, so "no" is a fact about the question
    // rather than a claim about the election.
    const outcome = verdict;
    const answer = question === null
        ? `${summary.title}: ${result.winner} won. Wikipedia states: "${result.sentence}" Single-source Wikipedia fallback, not independently corroborated. English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged. ${result.sourceUrl}`
        : `${summary.title}: Wikipedia names ${result.winner} the winner, so the question "${event}" resolved ${verdict === 'yes' ? 'YES' : 'NO'}. Wikipedia states: "${result.sentence}" Single-source Wikipedia fallback, not independently corroborated. English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged. ${result.sourceUrl}`;
    return withAnswerClass(envelope('EVENT_OUTCOME_RESOLUTION_GENERAL', {event, outcome, resolved_yes:verdict === 'yes', winner:result.winner, resolved_at:null, sources:[result.sourceUrl]}, receipt,
        {answer, verdict:'verified', confidence:0.75, source:result.sourceUrl + '; single-source Wikipedia; fetched ' + body.fetchedAt}),'EVENT_OUTCOME_RESOLUTION_GENERAL',{outcome,source:'wikipedia'});
}
