// One start clock for nominatim.openstreetmap.org, shared by every reader in this process.
//
// The OSM usage policy asks for at most one request a second per application, and this application is
// one process: a limiter kept inside a single handler cannot enforce it, because a second handler on
// the same host will start its own read in the same second. Three readers call the host today - the
// route geocoder's search fallback, the Route ETA handler's administrative-centroid search, and the
// weather forecast's reverse lookup - so the clock they reserve their start from is this one.
//
// A caller reserves a slot only when the wait it implies fits that caller's own budget; a read that
// cannot fit is skipped, never queued, because waiting for a slot is how a fast answer becomes a slow
// one and loses the row it was going to score.
export const NOMINATIM_MIN_GAP_MS = 1100;

let nextStartMs = 0;

/** How long a read started now would have to wait for its slot. */
export function nominatimWaitMs(now: number = Date.now()): number {
  return Math.max(0, nextStartMs - now);
}

/** The absolute time of the next free start slot. */
export function nominatimNextStartMs(): number {
  return nextStartMs;
}

/** Move the next free slot. A reader that has already decided to start sets its own slot here. */
export function setNominatimNextStart(atMs: number): void {
  nextStartMs = atMs;
}

/** Reserve the next slot when the wait fits `maxWaitMs`; reserve nothing when it does not. The check
 *  and the reservation happen in one synchronous step, so two readers cannot both take the same slot. */
export function reserveNominatimStart(maxWaitMs: number, now: number = Date.now()): { reserved: boolean; waitMs: number } {
  const waitMs = Math.max(0, nextStartMs - now);
  if (waitMs > maxWaitMs) return { reserved: false, waitMs };
  nextStartMs = now + waitMs + NOMINATIM_MIN_GAP_MS;
  return { reserved: true, waitMs };
}

/** Test hook: the host is free again. */
export function resetNominatimStartForTests(): void {
  nextStartMs = 0;
}
