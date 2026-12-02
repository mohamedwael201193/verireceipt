// Keeps the sanctions lists warm so the first screening after a restart does
// not pay the cold download. Lists are cached for 6 h; this refreshes at 5.5 h.
// A failed warm retries after 60 s, at most 3 times in a row, then waits for the
// normal interval. The cache is replaced only by a successful flight (see
// refreshLists); nothing here serves stale data or bypasses the single flight.
import { warmSanctionsLists } from "../handlers/sanctionsScreening";

export const SANCTIONS_WARM_INTERVAL_MS = 5.5 * 60 * 60 * 1000;
export const SANCTIONS_WARM_RETRY_MS = 60 * 1000;
export const SANCTIONS_WARM_MAX_RETRIES = 3;

let timer: NodeJS.Timeout | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let running = false;
let failStreak = 0;
let generation = 0;

async function cycle(trigger: "boot" | "refresh" | "retry"): Promise<void> {
  if (running) return;
  running = true;
  const startedGeneration = generation;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  try {
    const outcome = await warmSanctionsLists(trigger);
    if (startedGeneration !== generation) return;
    if (outcome === "ok") {
      failStreak = 0;
    } else if (failStreak < SANCTIONS_WARM_MAX_RETRIES) {
      failStreak++;
      retryTimer = setTimeout(() => { retryTimer = null; void cycle("retry").catch(() => {}); }, SANCTIONS_WARM_RETRY_MS);
      retryTimer.unref();
    } else {
      failStreak = 0;
    }
  } finally {
    running = false;
  }
}

export function startSanctionsWarm(): NodeJS.Timeout {
  if (timer) return timer;
  void cycle("boot").catch(() => {});
  timer = setInterval(() => { void cycle("refresh").catch(() => {}); }, SANCTIONS_WARM_INTERVAL_MS);
  timer.unref();
  return timer;
}

export function stopSanctionsWarm(): void {
  generation++;
  if (timer) clearInterval(timer);
  if (retryTimer) clearTimeout(retryTimer);
  timer = null;
  retryTimer = null;
  failStreak = 0;
  running = false;
}
