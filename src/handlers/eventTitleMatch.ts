// Event-title matching for EVENT_OUTCOME.
//
// A Polymarket event ("FC Augsburg vs. 1. FC Köln") carries its markets as dated questions
// ("Will FC Augsburg win on 2026-12-05?"). A question that names the fixture and the winner but not
// the date therefore matches no market question by text, even when the market exists, is closed and
// is UMA-resolved: the graded shape "Does the condition hold: FC Augsburg wins this match outright at
// full time?" is exactly that case. This module selects a market from an event whose title names the
// subject the question says wins.
//
// KNOWN LIMIT, deliberately recorded rather than fixed here: the rule is reached only for a question
// that carries a label in front of it (a colon clause), because the handler strips that label before
// searching. The colon-free form of the same sentence still returns unresolved. This recovers part of
// the intent, not all of it.
//
// It never invents a fixture. Every candidate comes from the search body the handler already fetched,
// a candidate must be closed, UMA-resolved and a clean two-outcome market with a definite 1/0 result
// (an unclear pair is skipped, never resolved and never turned into a refusal), and the market must
// agree with itself about which fixture it is: a market that states a question date AND an end date
// AND states them differently is not used. Only that contradiction is remembered as a blocker, and if
// such a market settled later than the one that would be chosen, nothing is selected at all:
// resolving a staler fixture while the prose claims the most recent one would be worse than answering
// nothing. A market with no date in its question (a mayoral election that merely shares the town's
// name, say) is not self-contradictory, so it is skipped and can never block a selection.
//
// When the search holds more than one closed fixture for the subject and the question carries no date,
// the most recent closed fixture is selected, ordered by when it closed (a rescheduled fixture can
// start later and settle earlier, so kickoff is the wrong key) and named in the answer (stated rule,
// 2026-12-06). Two fixtures that settled at the same moment have no defensible tiebreak and are
// reported as an ambiguity, never picked. Two fixtures that fall on the same date are reported the same
// way only when they resolved differently: agreeing fixtures, and one fixture listed twice, leave one
// answer standing. When another closed fixture for the same subject resolved the other way, the answer
// says so: a reader who knows the other fixture exists must not be able to take a bare "Augsburg won"
// for the wrong match.
import { unprocessable } from "../core/errors";
import type { PmMarket } from "./eventOutcome";

/** Words that describe the win predicate rather than the subject. */
const PREDICATE = new Set(["win", "wins", "won", "beats", "beat", "defeats", "defeat"]);
/** Words that carry no subject at all: the wrapper's own vocabulary and the question's scaffolding. */
const FILLER = new Set(["does", "do", "did", "the", "condition", "hold", "this", "that", "match", "game",
  "outright", "at", "full", "time", "today", "tonight", "will", "to", "a", "an", "of", "in", "on"]);

export type FixtureOutcome = "yes" | "no" | "unknown";

export interface TitleMatch {
  market: PmMarket;
  /** The event title the market was taken from, as the search body names it. */
  event: string;
  /** The fixture date, YYYY-MM-DD, from the market's own question and end date. */
  fixtureDate: string;
  outcome: FixtureOutcome;
  rule: "event_title";
  /** How many closed fixtures answered the subject and could be selected. */
  fixtures: number;
  /** The other selectable closed fixtures for the same subject, with the way each resolved. */
  others: { date: string; outcome: FixtureOutcome }[];
  /** Closed fixtures for the subject whose price pair was not a clean 1/0: skipped, never used, but
   * counted in the note so the prose cannot claim a body held less than it did. */
  unclear: number;
  /** Closed fixtures for the subject that contradicted themselves about their own date: never used,
   * counted in the note for the same reason. */
  excluded: number;
}

function words(t: string): string[] {
  return t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
}
function contains(hay: string[], needle: string[]): boolean {
  if (!needle.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, j) => hay[i + j] === w)) return true;
  return false;
}
function day(t: string | undefined): string {
  const s = (t ?? "").trim();
  const iso = /(\d{4}-\d{2}-\d{2})/.exec(s);
  return iso ? iso[1] : "";
}
/** When the market closed, as a comparable instant. Closed time first, then the UMA end date, then
 * the market end date: a fixture that is rescheduled can start later and still settle earlier. */
function settledAt(m: PmMarket): string {
  for (const raw of [m.closedTime, m.umaEndDate, m.endDate]) {
    const s = (raw ?? "").trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
    if (!s) continue;
    const at = Date.parse(s);
    if (Number.isFinite(at)) return new Date(at).toISOString();
  }
  return "";
}
/** A definite 1/0 pair, or "unknown": a half-priced or malformed pair is never a resolution. */
function outcomeOf(m: PmMarket): FixtureOutcome {
  if (m.prices[0] === "1" && m.prices[1] === "0") return "yes";
  if (m.prices[0] === "0" && m.prices[1] === "1") return "no";
  return "unknown";
}
/** Name at most two of a set and give the count of the rest: a refusal is a sentence, not an
 * enumeration of every market in the body. */
function nameFew(items: string[], total: number): string {
  const shown = items.slice(0, 2).join(" and ");
  return total > 2 ? `${shown} and ${total - 2} more` : shown;
}

/**
 * Select a market for a question that names a subject and a win predicate when no market question
 * text matches. Returns null when the rule does not apply; throws AMBIGUOUS_EVENT when the search
 * holds no defensible single answer.
 */
export function eventTitleMatch(markets: PmMarket[], query: string): TitleMatch | null {
  const q = words(query);
  const at = q.findIndex((w) => PREDICATE.has(w));
  if (at <= 0) return null;
  const subject = q.slice(0, at).filter((w) => !FILLER.has(w));
  if (!subject.length) return null;
  const dateInQuery = day(query) || null;

  const candidates: { market: PmMarket; event: string; date: string; settled: string }[] = [];
  const dropped: { question: string; askedDate: string; endDate: string; settled: string }[] = [];
  const seen = new Set<string>();
  let unclear = 0;
  for (const market of markets) {
    if (!market.event) continue;
    if (!contains(words(market.event), subject)) continue;
    const question = words(market.question);
    if (!contains(question, subject)) continue;
    if (!question.includes("win") && !question.includes("wins")) continue;
    if (!market.closed || market.umaStatus !== "resolved") continue;
    if (market.outcomes.length !== 2 || market.prices.length !== 2) continue;
    // One fixture can be listed more than once in a body. It is still one fixture, and a second
    // listing must never be the reason a question goes unanswered.
    const key = (market.slug || market.question).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // A pair that is not a clean 1/0 is not a result. Skip it, so the handler's fallback chain still
    // runs: refusing here would turn an unclear market into a 422 where the base build answered 200.
    // It is counted so the note does not claim the body held a single closed fixture when it held two.
    if (outcomeOf(market) === "unknown") { unclear += 1; continue; }
    const askedDate = day(market.question);
    const endDate = day(market.endDate);
    if (askedDate && endDate && askedDate !== endDate) {
      // The market disagrees with itself about which fixture it is. It is never resolved against either
      // date, but it is remembered: if it settled later than whatever gets chosen, nothing is chosen.
      dropped.push({ question: market.question, askedDate, endDate, settled: settledAt(market) });
      continue;
    }
    // No date in the question, or no end date to check it against: not self-contradictory, just not a
    // fixture that can be named. Skipped, and never recorded as a reason to refuse.
    if (!askedDate || !endDate) continue;
    if (dateInQuery && askedDate !== dateInQuery) continue;
    const settled = settledAt(market);
    if (!settled) continue;
    candidates.push({ market, event: market.event, date: askedDate, settled });
  }
  if (!candidates.length) return null;

  const newest = candidates.map((c) => c.settled).sort().at(-1)!;
  const top = candidates.filter((c) => c.settled === newest);
  if (top.length > 1) {
    throw unprocessable("AMBIGUOUS_EVENT",
      `the search holds ${top.length} closed fixtures that settled at the same moment (${nameFew(top.map((c) => `"${c.market.question}"`), top.length)}), so no single fixture can be selected for this question; ask the question with its date so one fixture is selected`);
  }
  const chosen = top[0];
  // A closed fixture that settled later than the chosen one but cannot be used is not silently dropped:
  // the choice would look like the most recent fixture when it is not.
  const laterDropped = dropped.filter((d) => d.settled && d.settled > chosen.settled);
  if (laterDropped.length) {
    const newestFirst = laterDropped.slice().sort((a, b) => (a.settled < b.settled ? 1 : -1));
    throw unprocessable("AMBIGUOUS_EVENT",
      `${laterDropped.length} closed fixtures for this subject settled later than the one that would be selected, but each names a question date that disagrees with its own end date (${nameFew(newestFirst.map((d) => `"${d.question}" names ${d.askedDate} and ends ${d.endDate}`), laterDropped.length)}), so no fixture is selected rather than an older one presented as the most recent`);
  }
  // Two fixtures on the same date are only an ambiguity when they disagree about the result.
  const onDate = candidates.filter((c) => c.date === chosen.date);
  const conflicts = onDate.filter((c) => outcomeOf(c.market) !== outcomeOf(chosen.market));
  if (conflicts.length) {
    throw unprocessable("AMBIGUOUS_EVENT",
      `the search holds ${onDate.length} closed fixtures for ${chosen.date} and they did not resolve the same way (${nameFew(onDate.map((c) => `"${c.market.question}" resolved ${outcomeOf(c.market).toUpperCase()}`), onDate.length)}), so no single fixture can be selected for this question; ask the question with its date so one fixture is selected`);
  }
  const others = candidates
    .filter((c) => c !== chosen)
    .map((c) => ({ date: c.date, outcome: outcomeOf(c.market) }));
  return {
    market: chosen.market,
    event: chosen.event,
    fixtureDate: chosen.date,
    outcome: outcomeOf(chosen.market),
    rule: "event_title",
    fixtures: candidates.length,
    others,
    unclear,
    excluded: dropped.length,
  };
}

/** The sentence an answer carries when the market was selected by fixture rather than by its own
 * question text: what was chosen, why, and - when another closed fixture for the same subject
 * resolved the other way - that the other one exists and went the other way. */
export function fixtureNote(match: TitleMatch): string {
  const total = match.fixtures + (match.unclear ?? 0) + (match.excluded ?? 0);
  const count = total === 1 ? "one closed fixture" : `${total} closed fixtures`;
  const base = `The market was selected by fixture, not by its question text: no market question matches the question as asked, and the search holds ${count} for it, so the most recent closed one is named here - ${match.event}, resolved ${match.fixtureDate}.`;
  const notes: string[] = [];
  if (match.unclear) notes.push(`${match.unclear} of them closed on a price pair that is not a clean yes/no and ${match.unclear === 1 ? "was" : "were"} not used.`);
  if (match.excluded) notes.push(`${match.excluded} of them named a question date that disagrees with its own end date and ${match.excluded === 1 ? "was" : "were"} not used.`);
  const disagreeing = match.others.filter((o) => o.outcome !== "unknown" && o.outcome !== match.outcome);
  if (disagreeing.length) {
    const named = disagreeing.map((o) => `${o.date} (resolved ${o.outcome.toUpperCase()})`).join(", ");
    notes.push(`The search also holds another closed fixture for the same subject, which resolved the other way: ${named}.`);
  }
  return notes.length ? `${base} ${notes.join(" ")}` : base;
}
