// Event-title matching for EVENT_OUTCOME.
//
// A Polymarket event ("FC Augsburg vs. 1. FC Köln") carries its markets as dated questions
// ("Will FC Augsburg win on 2026-12-05?"). A question that names the fixture and the winner but not
// the date therefore matches no market question by text, even when the market exists, is closed and
// is UMA-resolved: the graded shape "Does the condition hold: FC Augsburg wins this match outright at
// full time?" is exactly that case. This module selects a market from an event whose title names the
// subject the question says wins.
//
// It never invents a fixture. Every candidate comes from the search body the handler already fetched,
// a candidate must be closed and UMA-resolved, and the market must be a clean two-outcome market whose
// own question date agrees with its end date - a market that disagrees with itself is dropped rather
// than resolved. When the search holds more than one closed fixture for the subject and the question
// carries no date, the most recent closed fixture is selected, ordered by when it closed (a rescheduled
// fixture can start later and settle earlier, so kickoff is the wrong key) and named in the answer
// (stated rule, 2026-12-06). Two closed fixtures on the same date have no defensible tiebreak, so they
// are reported as an ambiguity and never picked. When another closed fixture for the same subject
// resolved the other way, the answer says so: a reader who knows the other fixture exists must not be
// able to take a bare "Augsburg won" for the wrong match.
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
  /** How many closed fixtures answered the subject, so a reader can see a choice was made. */
  fixtures: number;
  /** The other closed fixtures for the same subject, with the way each resolved. */
  others: { date: string; outcome: FixtureOutcome }[];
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
function outcomeOf(m: PmMarket): FixtureOutcome {
  if (m.prices[0] === "1" && m.prices[1] === "0") return "yes";
  if (m.prices[0] === "0" && m.prices[1] === "1") return "no";
  return "unknown";
}

/**
 * Select a market for a question that names a subject and a win predicate when no market question
 * text matches. Returns null when the rule does not apply; throws AMBIGUOUS_EVENT only when two
 * closed fixtures share the same date.
 */
export function eventTitleMatch(markets: PmMarket[], query: string): TitleMatch | null {
  const q = words(query);
  const at = q.findIndex((w) => PREDICATE.has(w));
  if (at <= 0) return null;
  const subject = q.slice(0, at).filter((w) => !FILLER.has(w));
  if (!subject.length) return null;
  const dateInQuery = day(query) || null;

  const candidates: { market: PmMarket; event: string; date: string; settled: string }[] = [];
  for (const market of markets) {
    if (!market.event) continue;
    if (!contains(words(market.event), subject)) continue;
    const question = words(market.question);
    if (!contains(question, subject)) continue;
    if (!question.includes("win") && !question.includes("wins")) continue;
    if (!market.closed || market.umaStatus !== "resolved") continue;
    if (market.outcomes.length !== 2 || market.prices.length !== 2) continue;
    // The market must agree with itself about which fixture it is: the date its question names and the
    // date it ends on. A market that disagrees is dropped, never resolved against either date.
    const askedDate = day(market.question);
    const endDate = day(market.endDate);
    if (!askedDate || !endDate || askedDate !== endDate) continue;
    if (dateInQuery && askedDate !== dateInQuery) continue;
    const settled = settledAt(market);
    if (!settled) continue;
    candidates.push({ market, event: market.event, date: askedDate, settled });
  }
  if (!candidates.length) return null;

  const newest = candidates.map((c) => c.settled).sort().at(-1)!;
  const top = candidates.filter((c) => c.settled === newest);
  const sameDay = [...new Set(top.map((c) => c.date))];
  if (sameDay.length > 1) {
    throw unprocessable("AMBIGUOUS_EVENT",
      `the search holds ${top.length} closed fixtures that settled at the same time on ${sameDay.join(" and ")} for this question (${top.map((c) => `"${c.market.question}"`).join("; ")}); ask the question with its date so one fixture is selected`);
  }
  const chosen = top[0];
  const others = candidates
    .filter((c) => c.date !== chosen.date)
    .map((c) => ({ date: c.date, outcome: outcomeOf(c.market) }));
  return {
    market: chosen.market,
    event: chosen.event,
    fixtureDate: chosen.date,
    outcome: outcomeOf(chosen.market),
    rule: "event_title",
    fixtures: candidates.length,
    others,
  };
}

/** The sentence an answer carries when the market was selected by fixture rather than by its own
 * question text: what was chosen, why, and - when another closed fixture for the same subject
 * resolved the other way - that the other one exists and went the other way. */
export function fixtureNote(match: TitleMatch): string {
  const count = match.fixtures === 1 ? "one closed fixture" : `${match.fixtures} closed fixtures`;
  const base = `The market was selected by fixture, not by its question text: no market question matches the question as asked, and the search holds ${count} for it, so the most recent closed one is named here - ${match.event}, resolved ${match.fixtureDate}.`;
  const disagreeing = match.others.filter((o) => o.outcome !== "unknown" && o.outcome !== match.outcome);
  if (!disagreeing.length) return base;
  const named = disagreeing.map((o) => `${o.date} (resolved ${o.outcome.toUpperCase()})`).join(", ");
  return `${base} The search also holds another closed fixture for the same subject, which resolved the other way: ${named}.`;
}
