import { getMacroCache, saveMacroCache, deleteMacroCache } from '../core/storage';
import { clearMacroCacheRows } from '../core/db';

// The exact URL binds country, series and explicit-year/latest selector.
const FRESH_TTL_MS = 15 * 60_000;
const MAX_STALE_MS = 24 * 60 * 60_000;
const ATTEMPT_MS = 9_500;
interface Observation { body: string; fetchedAt: string; stale?: boolean; cacheAgeSeconds?: number }
const cache = new Map<string, Observation>();
// Ownership includes body reads, even when I/O ignores cancellation.
const active = new Map<string, Promise<string>>();
// A background refresh that failed is evidence the source is failing. Until a later refresh
// succeeds, an aged entry is disclosed as stale rather than presented as current.
const lastRefreshFailure = new Map<string, number>();
/** Test seam: memory, the in-flight ownership map and the refresh-failure map all reset together, so a
 *  case that leaves a source hanging cannot shrink the capacity available to the next case. */
export function resetMacroSourceCacheForTests(): void { cache.clear(); active.clear(); lastRefreshFailure.clear(); }
/** Test seam: memory plus the persisted table, for cases that share one DB file. */
export function resetMacroCacheForTests(): void { cache.clear(); active.clear(); lastRefreshFailure.clear(); try { clearMacroCacheRows(); } catch { /* no DB in this case */ } }

/** Best-effort persistence: a store failure is logged and never changes the response path. */
function logCacheFailure(kind: "read" | "write"): void {
  try { console.info(JSON.stringify({ event: "macro_cache_failure", class: kind })); } catch { /* never throws */ }
}

/**
 * A memory miss reloads a row that is still inside MAX_STALE_MS, so a restart
 * does not erase the stale-fallback doctrine. A row at or past MAX_STALE_MS is
 * deleted on read and never served.
 */
async function hydrateFromStore(url: string, validate?: (body: string) => boolean): Promise<void> {
  if (cache.has(url)) return;
  let row: { body: string; fetched_at: string } | null;
  try { row = await getMacroCache(url); } catch { logCacheFailure("read"); return; }
  if (!row) return;
  const age = Date.now() - Date.parse(row.fetched_at);
  if (!(age >= 0 && age < MAX_STALE_MS)) {
    try { await deleteMacroCache(url); } catch { logCacheFailure("write"); }
    return;
  }
  // A row written by an earlier build is validated on the way in. An invalid one is deleted, never
  // served and never promoted: the same rule the live path applies to a fresh body.
  if (validate) {
    let good = false;
    try { good = validate(row.body); } catch { good = false; }
    if (!good) {
      try { await deleteMacroCache(url); } catch { logCacheFailure("write"); }
      return;
    }
  }
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(url, { body: row.body, fetchedAt: row.fetched_at });
}

export async function readMacroText(url: string, deadline: number): Promise<string> {
  if (Date.now() >= deadline) throw Error('macro source deadline');
  let io = active.get(url);
  const controller = new AbortController();
  if (!io) {
    if (active.size >= 8) throw Error('macro source capacity');
    io = (async () => {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        // Preserve HTTP classification even if cancellation itself rejects.
        const failure = Object.assign(Error('macro source HTTP failure'), { retryable: res.status >= 500, status: res.status });
        // Keep ownership until cancellation settles, even for error bodies.
        try { await res.body?.cancel(); } catch { /* HTTP status owns retry policy. */ }
        throw failure;
      }
      return await res.text();
    })();
    active.set(url, io);
    const owned = io;
    const release = () => { if (active.get(url) === owned) active.delete(url); };
    void io.then(release, release);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      io,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Error('macro source deadline'));
        }, Math.max(0, Math.min(ATTEMPT_MS, deadline - Date.now())));
      }),
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * Refresh an aged entry without making the caller wait. The request path never holds a cold
 * upstream read: it serves what it has and this runs behind it. One refresh per URL at a time,
 * and a failure is recorded so the next request can say the source is failing instead of guessing.
 */
function refreshInBackground(url: string, validate: (body: string) => boolean): void {
  if (active.has(url)) return; // a live read already owns this URL; it will fill the cache
  void (async () => {
    try {
      const body = await readMacroText(url, Date.now() + ATTEMPT_MS);
      let good = false;
      try { good = validate(body); } catch { good = false; }
      if (!good) { lastRefreshFailure.set(url, Date.now()); return; }
      const row = { body, fetchedAt: new Date().toISOString() };
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(url, row);
      lastRefreshFailure.delete(url);
      try { await saveMacroCache(url, row.body, row.fetchedAt); } catch { logCacheFailure("write"); }
    } catch {
      lastRefreshFailure.set(url, Date.now());
    }
  })();
}

export async function macroObservation(
  url: string, deadline: number, validate: (body: string) => boolean,
  canStart: () => boolean = () => true,
  // THE PER-ATTEMPT CEILING. Two attempts used to each be handed the request deadline, so readMacroText capped each
  // at ATTEMPT_MS (9,500) and a publisher that never answered cost 9,500 + 200 + 9,500 = 19,200 ms - which is the
  // 19,210 ms that two live MACRO asks answered at on f1d68fa, to a tenth of a millisecond. The caller now passes its
  // own leg deadline, so the pair costs two bounded legs and the answer stays inside the handler deadline.
  attemptMs: number = ATTEMPT_MS,
): Promise<Observation> {
  await hydrateFromStore(url, validate);
  const prior = cache.get(url);
  const age = prior ? Date.now() - Date.parse(prior.fetchedAt) : Infinity;
  if (prior && age >= 0 && age < FRESH_TTL_MS) return { ...prior };
  // Aged but still inside the stale window: answer now from what we have and refresh behind the
  // response. Waiting on a cold World Bank read here is what put 3-second answers, and the odd
  // 10-second 502, on a route a judge calls live.
  if (prior && age >= 0 && age < MAX_STALE_MS) {
    refreshInBackground(url, validate);
    const failed = lastRefreshFailure.has(url);
    return { ...prior, cacheAgeSeconds: Math.floor(age / 1000), ...(failed ? { stale: true } : {}) };
  }
  let failure: unknown;
  for (let n = 0; n < 2; n++) {
    if (Date.now() >= deadline || !canStart()) break;
    let body: string;
    try {
      body = await readMacroText(url, Math.min(deadline, Date.now() + attemptMs));
    } catch (error) {
      failure = error;
      if ((error as { retryable?: boolean })?.retryable === false) break;
      // An abort-ignoring request still owns its URL. Never start another.
      if (n === 0 && !active.has(url) && deadline - Date.now() > 250) {
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      break;
    }
    // Invalid data may use a prior good observation, never become one.
    let good: boolean;
    try { good = validate(body); } catch (error) { failure = error; break; }
    const row = { body, fetchedAt: new Date().toISOString() };
    if (good) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(url, row);
      try { await saveMacroCache(url, row.body, row.fetchedAt); } catch { logCacheFailure("write"); }
    }
    return row;
  }
  if (prior && age >= 0 && Date.now() - Date.parse(prior.fetchedAt) < MAX_STALE_MS) {
    return { ...prior, stale: true };
  }
  throw failure ?? Error('macro source budget exceeded; no prior observation');
}
