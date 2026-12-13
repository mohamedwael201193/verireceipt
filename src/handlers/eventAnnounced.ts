// EVENT_OUTCOME_RESOLUTION_GENERAL — announced-outcome fallback.
//
// A proposition that asks for the outcome of an announced award or decision
// ("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.")
// names a subject and a year, and the encyclopedia's own article for that year's award states
// the recipient in one sentence. This resolver answers only when all three hold:
//
//   1. the proposition yields exactly one year and a proper-noun subject,
//   2. a page exists under the exact constructed title ("2024 Nobel Peace Prize"),
//   3. the summary's own sentence explicitly says the award went to a named recipient.
//
// Anything else abstains with EVENT_NOT_FOUND, which the caller turns into today's unresolved
// answer. Abstention is the feature: a wrong outcome is worse than a refusal, and this route
// has to be able to say "I do not know" in the same breath as "Nihon Hidankyo".
import { withAnswerClass } from "../core/answerClass";
import { unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { eventBody } from "./eventSource";

export const INTENT = "EVENT_OUTCOME_RESOLUTION_GENERAL";

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// A sentence that asks for an outcome rather than stating one. Only these prefixes are removed, and
// each removal is anchored at the start, so a proposition that does not open this way is untouched.
const INSTRUCTION = /^(?:resolve|determine|establish|report|state|find|give)(?:\s+the)?\s+(?:outcome|result|winner|recipient)s?\s+(?:of|for)\s+(?:the\s+)?/i;
const QUESTION = /^(?:what|who)\s+(?:was|were|is|are)\s+(?:the\s+)?(?:outcome|result|winner|recipient)s?\s+(?:of|for)\s+(?:the\s+)?/i;
const WHO_WON = /^who\s+won\s+(?:the\s+)?/i;
// An announcement clause names when it was said, not what the subject is: "announced on October 11, 2024"
// or "in March 2024". Removed only at the end of the sentence, and only when a year remains before it.
const TRAILING_ANNOUNCEMENT = /,?\s+(?:announced|awarded|declared|revealed|decided|held|presented|given|made)\s+(?:on|in|at|by)\b[^]*$/i;

export interface AnnouncedTitle {
  subject: string;
  year: number;
  /** Exact encyclopedia titles to try, most specific first. Both are the conventional forms for an
   *  annual award or event; neither is a search guess, and a match must equal one of them exactly. */
  titles: string[];
}

/** The subject and year a proposition names, or null when it does not name exactly one of each. */
export function announcedTitle(event: string): AnnouncedTitle | null {
  let s = event.trim().replace(/[?.!]+$/, "").replace(/\s+/g, " ");
  s = s.replace(QUESTION, "").replace(INSTRUCTION, "").replace(WHO_WON, "").trim();
  const beforeAnnouncement = s.replace(TRAILING_ANNOUNCEMENT, "").trim();
  // Strip the announcement clause only when a year survives it; otherwise the clause may be carrying
  // the only year in the sentence and removing it would leave an undated proposition.
  if (/\b(?:19|20)\d{2}\b/.test(beforeAnnouncement)) s = beforeAnnouncement;
  const years = s.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  if (years.length !== 1) return null;
  const year = Number(years[0]);
  // A future year has no announced outcome yet, whatever an article might say about a scheduled event.
  if (year > new Date().getUTCFullYear()) return null;
  let subject = s
    .replace(/\b(?:19|20)\d{2}\b/, " ")
    .replace(/\b(?:of|for|the)\b/gi, " ")
    // A preposition left dangling where the year was ("Nobel Peace Prize in 2024") is not part of the name.
    .replace(/\s+\b(?:in|for|of|at|on|during|from)\s*$/i, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[^A-Za-z0-9)]+$/, "");
  if (subject.length < 3 || subject.length > 80) return null;
  // A proper-noun subject, not a lowercase fragment left over from stripping.
  if (!/^[A-Z]/.test(subject)) return null;
  return { subject, year, titles: [`${year} ${subject}`, `${subject} ${year}`] };
}

/** Sentences that state where an award went, and nothing looser. Each capture stops at the first
 *  comma, full stop or semicolon, so a trailing clause about the recipient's work is never part of the
 *  name. A sentence that merely mentions the award without a recipient matches none of these. */
const RECIPIENT_PATTERNS = [
  /(?:was|were)\s+awarded\s+to\s+([^,.;]{2,80})/i,
  /(?:was|were)\s+won\s+by\s+([^,.;]{2,80})/i,
  /(?:winner|recipient)\s+(?:was|is)\s+([^,.;]{2,80})/i,
  /awarded\s+the\s+[^,.;]{2,60}\s+to\s+([^,.;]{2,80})/i,
];

export interface AnnouncedOutcome { winner: string; sentence: string; sourceUrl: string; title: string }

/** The recipient a summary states for the named title, or a refusal. Never a guess. */
export function announcedOutcome(summary: Record<string, unknown>, want: AnnouncedTitle): AnnouncedOutcome {
  const title = typeof summary.title === "string" ? summary.title : "";
  if (summary.type !== "standard" || !want.titles.some((t) => normalize(t) === normalize(title)))
    throw unprocessable("EVENT_NOT_FOUND", "no encyclopedia article carries the exact announced-event title");
  const text = typeof summary.extract === "string" ? summary.extract : "";
  const sourceUrl = (summary.content_urls as { desktop?: { page?: string } } | undefined)?.desktop?.page;
  if (typeof sourceUrl !== "string" || !sourceUrl.startsWith("https://en.wikipedia.org/wiki/"))
    throw unprocessable("EVENT_NOT_FOUND", "the article carries no citable page URL");
  // The subject's own head words must appear in the sentence that names the recipient: an article about
  // something else must never lend its winner to this question.
  const head = normalize(want.subject).split(" ").filter((w) => w.length > 3);
  const sentences = text.split(/(?<=[.!?])\s+/);
  const namesSubject = (sentence: string) => {
    const n = normalize(sentence);
    return head.length > 0 && head.every((w) => n.includes(w));
  };
  // A sentence that carries a year other than the one asked about is about a different instalment of
  // this award ("the 2019 prize was awarded to ..."), so it can never answer this question.
  const namesOtherYear = (sentence: string) =>
    (sentence.match(/\b(?:19|20)\d{2}\b/g) ?? []).some((y) => Number(y) !== want.year);
  const PRONOUN_START = /^(?:it|this|the\s+(?:prize|award|event|race|title|championship|election|competition))\b/i;
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (namesOtherYear(sentence)) continue;
    // The recipient clause is bound to the requested award, not merely present somewhere in the
    // article. Either this sentence names the award itself, or it opens with a pronoun and the
    // sentence immediately before it names the award ("The 2024 Nobel Peace Prize ... It was awarded
    // to ..."). Any other sentence in the article states something else, so it cannot answer this
    // question however clearly it names a recipient.
    const bound = namesSubject(sentence) || (i > 0 && PRONOUN_START.test(sentence.trim()) && namesSubject(sentences[i - 1]));
    if (!bound) continue;
    // A sentence hedged as conditional or expected states no outcome, whatever else it contains.
    if (/\b(?:would|could|might|may|expected|projected|if|unless|not|never|no)\b/i.test(sentence)) continue;
    for (const pattern of RECIPIENT_PATTERNS) {
      // A capture runs to the end of the clause, so a trailing prepositional phrase about the
      // recipient's work ("... to Nihon Hidankyo for the organization's activism") is cut off the name.
      const raw = pattern.exec(sentence)?.[1]?.trim().replace(/\s+/g, " ");
      const winner = raw?.replace(/\s+(?:for|in|after|following|which|who|whose|as|at|on|when|because)\s+.*$/i, "").trim();
      if (!winner || winner.length < 2 || !/^[A-Z]/.test(winner)) continue;
      return { winner, sentence: sentence.trim(), sourceUrl, title };
    }
  }
  throw unprocessable("EVENT_NOT_FOUND", "the article does not state an announced recipient in its own words");
}

export async function announcedEventOutcome(event: string, primaryBody: string, primaryUrl: string, deadlineAt = Date.now() + 2700): Promise<Record<string, unknown>> {
  const want = announcedTitle(event);
  if (!want) throw unprocessable("EVENT_NOT_FOUND", "the proposition names no single subject and year to look up");
  let lastError: unknown = null;
  for (const title of want.titles) {
    // The route answers inside a fixed budget, and this resolver runs last. A title attempt that cannot
    // finish inside what is left is not started: the answer abstains instead of arriving late, because a
    // correct answer that misses the window scores the same as no answer.
    if (deadlineAt - Date.now() < 600) break;
    const searchUrl = "https://en.wikipedia.org/w/rest.php/v1/search/page?q=" + encodeURIComponent(title) + "&limit=3";
    let search;
    try { search = await eventBody(searchUrl, deadlineAt); }
    catch (error) { throw error; }
    let pages: unknown;
    try { pages = (JSON.parse(search.raw) as { pages?: unknown }).pages; }
    catch { throw upstreamUnavailable("WIKIPEDIA_BAD_PAYLOAD", "encyclopedia search response is not JSON"); }
    if (!Array.isArray(pages)) throw upstreamUnavailable("WIKIPEDIA_BAD_PAYLOAD", "encyclopedia search response is invalid");
    const page = pages.find((p: { title?: unknown }) => typeof p.title === "string" && normalize(p.title) === normalize(title)) as { key?: string } | undefined;
    if (!page || typeof page.key !== "string") { lastError = unprocessable("EVENT_NOT_FOUND", "no page carries this exact title"); continue; }
    const summaryUrl = "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(page.key);
    const body = await eventBody(summaryUrl, deadlineAt);
    let summary: Record<string, unknown>;
    try { summary = JSON.parse(body.raw) as Record<string, unknown>; }
    catch { throw upstreamUnavailable("WIKIPEDIA_BAD_PAYLOAD", "encyclopedia summary is not JSON"); }
    const result = announcedOutcome(summary, want);
    const evidence = JSON.stringify({
      event, looked_up_title: title, article_title: result.title, recipient: result.winner,
      evidence_sentence: result.sentence,
      source_policy: "Single-source Wikipedia summary; the article title must equal the constructed year-and-subject title exactly, and the article must state the recipient in its own sentence. No independent corroboration, nothing inferred.",
      attribution: "English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged",
      raw_bodies: { primary: primaryBody, search: search.raw, summary: body.raw },
      source_urls: [primaryUrl, searchUrl, summaryUrl], fetched_at: body.fetchedAt,
    });
    const receipt = makeReceipt(INTENT, summaryUrl, evidence, "Wikipedia single-source announced-outcome resolution; exact constructed title, stated recipient, no inference");
    receipt.fetched_at = body.fetchedAt;
    try { await saveReceipt(receipt, evidence); }
    catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
    const answer = `${result.title}: ${result.winner}. Wikipedia states: "${result.sentence}" Single-source encyclopedia answer for an announced outcome, not independently corroborated. English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged. ${result.sourceUrl}`;
    return withAnswerClass(envelope(INTENT, {
      event, outcome: "yes", resolved_yes: true, winner: result.winner, resolved_at: null, sources: [result.sourceUrl],
    }, receipt, { answer, verdict: "verified", confidence: 0.7, source: `${result.sourceUrl}; single-source Wikipedia; fetched ${body.fetchedAt}` }),
    INTENT, { outcome: "yes", source: "wikipedia" });
  }
  throw lastError instanceof Error ? lastError : unprocessable("EVENT_NOT_FOUND", "no encyclopedia article carries the exact announced-event title");
}
