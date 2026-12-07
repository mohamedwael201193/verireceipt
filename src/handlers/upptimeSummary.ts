// Pure reader for an Upptime `history/summary.json` publication.
//
// WHY THIS EXISTS: the drawn SLA questions name an endpoint on a published Upptime summary and one window. The graded
// answer is that window's printed percentage AND the threshold percentage the same entry prints, with the comparison
// stated - a 24h, 7d or calendar-month question is compared against the entry's annual figure, and an annual question
// against its month figure. Our statuspage reader has no such shape at all, so every Upptime question returned null.
//
// The percentages are strings with two decimals and a trailing percent ("99.97%"). They are read as printed and
// compared inclusive; nothing is recomputed from probe counts, and a window we cannot map is a refusal, not the plain
// uptime field under another name.
import { unprocessable } from "../core/errors";

export type UpptimeWindow = "24h" | "7d" | "month" | "year";

/** The field each window is read from. Month and year are the publication's own calendar lookbacks, not 30/365 days. */
export const WINDOW_FIELD: Readonly<Record<UpptimeWindow, string>> = Object.freeze({
  "24h": "uptime", "7d": "uptimeWeek", month: "uptimeMonth", year: "uptimeYear",
});

/** The field the window is compared against: annual for 24h, 7d and month; monthly for annual. */
export function thresholdFieldFor(window: UpptimeWindow): string {
  return window === "year" ? "uptimeMonth" : "uptimeYear";
}

export interface UpptimeEntry {
  name: string; slug: string; status: string; url: string | null;
  uptime: string; uptimeDay: string; uptimeWeek: string; uptimeMonth: string; uptimeYear: string;
}

const PERCENT_RE = /^\d{1,3}\.\d{2}%$/;

/** A printed percentage, two decimals and a trailing percent, as a number. Anything else is refused: rounding a
 * one-decimal figure up to two would publish a precision the publication did not. */
export function readPercent(entry: UpptimeEntry, field: string): number {
  const raw = (entry as unknown as Record<string, unknown>)[field];
  if (typeof raw !== "string" || !PERCENT_RE.test(raw)) {
    throw unprocessable("UPTIME_PERCENT_UNREADABLE", `the entry "${entry.name}" printed no two-decimal percentage in ${field}, so no figure is claimed`);
  }
  return Number(raw.slice(0, -1));
}

export function parseUpptimeSummary(raw: string): UpptimeEntry[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw unprocessable("UPTIME_SUMMARY_UNREADABLE", "the summary publication was not JSON, so no uptime figure is claimed"); }
  if (!Array.isArray(parsed) || !parsed.length) {
    throw unprocessable("UPTIME_SUMMARY_UNREADABLE", "the summary publication carried no entries, so no uptime figure is claimed");
  }
  return parsed.map((row) => {
    const r = (row ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : "");
    return {
      name: str("name"), slug: str("slug"), status: str("status"), url: typeof r.url === "string" ? (r.url as string) : null,
      uptime: str("uptime"), uptimeDay: str("uptimeDay"), uptimeWeek: str("uptimeWeek"), uptimeMonth: str("uptimeMonth"), uptimeYear: str("uptimeYear"),
    };
  }).filter((e) => e.name !== "");
}

/** The graded comparison for one entry and one window. Both printed percentages are returned as their own fields, with
 * the comparison verdict, and the sentence names both numbers and the window. */
export function compareWindow(entry: UpptimeEntry, window: UpptimeWindow): {
  window_field: string; threshold_field: string; measured_pct: number; threshold_pct: number; verdict: "meets" | "below";
} {
  const windowField = WINDOW_FIELD[window];
  const thresholdField = thresholdFieldFor(window);
  const measured = readPercent(entry, windowField);
  const threshold = readPercent(entry, thresholdField);
  return { window_field: windowField, threshold_field: thresholdField, measured_pct: measured, threshold_pct: threshold,
    verdict: measured >= threshold ? "meets" : "below" };
}

/** Find the entry a question names: exact slug, exact name, or a case-insensitive name match. Ambiguity is refused
 * rather than resolved by picking the first row. */
export function selectEntry(entries: UpptimeEntry[], wanted: string): UpptimeEntry {
  const w = wanted.trim();
  if (!w) throw unprocessable("SERVICE_UNBOUND", "no service was named, so no entry was selected");
  const exact = entries.filter((e) => e.slug === w || e.name === w);
  if (exact.length === 1) return exact[0];
  const loose = entries.filter((e) => e.name.toLowerCase() === w.toLowerCase() || e.slug.toLowerCase() === w.toLowerCase());
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) throw unprocessable("AMBIGUOUS_SERVICE", `"${w}" matches ${loose.length} entries in this publication (${loose.map((e) => e.name).join(", ")}), so none is selected`);
  throw unprocessable("SERVICE_NOT_IN_PUBLICATION", `"${w}" is not an entry in this publication, which carries ${entries.length} entries`);
}
