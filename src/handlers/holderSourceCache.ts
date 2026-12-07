import {markFailure} from '../core/upstreamFailureDiagnostics';
import {geckoRetryDelayMs} from '../core/geckoRetry';
// Process-local provider pacing; cached bytes and acquisition time are atomic.
const TTL_MS = 5 * 60_000;
const MAX_STALE_AGE_MS = 10 * 60_000;
const SPACING_MS = 2_100;
const MAX_ENTRIES = 128;
const MAX_PENDING = 8;
export interface HolderObservation { body: string; fetchedAt: string; staleReason?: string }
interface Entry extends HolderObservation { expires: number }
const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<HolderObservation>>();
let tail: Promise<void> = Promise.resolve();
let nextAllowed = 0;
let pending = 0;
let rateLimitedUntil = 0;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Wait-free retries actually issued: exposed so an outage shows the upstream cost, not just the outcome. */
export const holderRetryStats = { retries: 0 };

export function resetHolderCacheForTests(): void {
  holderRetryStats.retries = 0;
  if (pending) throw new Error("cannot reset an active holder queue");
  cache.clear(); inFlight.clear(); tail = Promise.resolve(); nextAllowed = 0; rateLimitedUntil = 0;
}
/** Test support: clear the queue even when an attempt is still settling. An answered outage returns
 *  before its source attempt finishes, and a reset that refused then would poison the rest of a file. */
export function forceResetHolderCacheForTests(): void {
  cache.clear(); inFlight.clear(); tail = Promise.resolve(); nextAllowed = 0; rateLimitedUntil = 0; pending = 0;
}
/** Test support: place the process in a provider cooldown without a real 429, so a cooldown that lands
 *  while another attempt is already in flight can be reproduced. */
export function setRateLimitCooldownForTests(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error("cooldown must be a positive number of milliseconds");
  rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + Math.min(ms, 60_000));
}
interface RetryMeta { status: number | undefined; retryAfterMs: number | undefined }
/** A provider error may have throwing getters or proxy traps. Never replace it while reading retry metadata. */
function readRetryMeta(e: unknown): RetryMeta {
  let status: unknown, retryAfterMs: unknown;
  try { status = (e as any)?.status; } catch { /* trap */ }
  try { retryAfterMs = (e as any)?.retryAfterMs; } catch { /* trap */ }
  return { status: typeof status === 'number' ? status : undefined, retryAfterMs: typeof retryAfterMs === 'number' ? retryAfterMs : undefined };
}
/** Brief process-local cooldown after a 429, never a minute-long outage. Shared by the first attempt and the retry. */
function applyRateLimitCooldown(error: RetryMeta): void {
  const retry = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs! : 5_000;
  const wait = Math.min(5_000, Math.max(SPACING_MS, retry));
  rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + wait);
  nextAllowed = Math.max(nextAllowed, Date.now() + wait);
}
export async function cachedHolderBody(url: string, load: (remainingMs: number) => Promise<string>, validate: (body: string) => void,
  deadlineAt = Date.now() + 7_500): Promise<HolderObservation> {
  const hit = cache.get(url);
  if (hit && Date.now() < hit.expires && hit.fetchedAt.slice(0, 10) === new Date(Date.now()).toISOString().slice(0, 10)) {
    try { validate(hit.body); return { body: hit.body, fetchedAt: hit.fetchedAt }; } catch { cache.delete(url); }
  }
  const staleFallback = (reason: string): HolderObservation | null => {
    const prior = cache.get(url);
    if (!prior || Date.now() - Date.parse(prior.fetchedAt) >= MAX_STALE_AGE_MS) return null;
    try { validate(prior.body); } catch { cache.delete(url); return null; }
    return { body: prior.body, fetchedAt: prior.fetchedAt, staleReason: `${reason}; last real cached observation, not a current count` };
  };
  if (Date.now() < rateLimitedUntil) {
    const prior = staleFallback("GeckoTerminal HTTP 429");
    if (prior) return prior;
    const error=Object.assign(new Error("GeckoTerminal HTTP 429 cooldown; no eligible cached observation"), { status: 429 });markFailure(error,'rate_limited');throw error;
  }
  const existing = inFlight.get(url);
  if (existing) return existing;
  if (pending >= MAX_PENDING) throw new Error("holder source queue full; retry later");
  pending++;
  const enqueuedAt = Date.now();
  let expired = false;
  let started = false;
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  const queueDeadline = Math.min(deadlineAt, enqueuedAt + 3_000);
  const operation = tail.then(async () => {
    if (expired) throw new Error("holder queue deadline exceeded");
    { // One provider attempt per check, plus at most one extra read: a wait-free retry for the
      // transient class, or a 429 re-read that first waits out the cooldown this function recorded.
      // Never a second provider attempt outside those two cases.
      const waitForSlot = Math.max(0, nextAllowed - Date.now());
      if ((!started && Date.now() + waitForSlot > queueDeadline) || Date.now() + waitForSlot + 100 >= deadlineAt) {
        throw new Error("holder source wait exceeds remaining request budget");
      }
      if (waitForSlot > 0) await sleep(waitForSlot);
      if (expired) throw new Error("holder queue deadline exceeded");
      started = true;
      if (queueTimer) clearTimeout(queueTimer);
      nextAllowed = Date.now() + SPACING_MS;
      let body = '';
      const attemptStartedAt = Date.now();
      try { body = await load(Math.max(1, Math.min(4_000, deadlineAt - Date.now() - 100))); }
      catch (e) {
        const error = readRetryMeta(e);
        if (error.status === 429) applyRateLimitCooldown(error);
        // One WAIT-FREE retry for the transient class only: a transport failure, a timeout, or a 5xx from
        // the indexer. Never a 4xx, never a 429 (a second call is the worst thing to do when we are already
        // over the provider's limit), never a body that arrived and could not be parsed (caught below).
        // It reuses the slot and the single-flight ownership this attempt already holds: no second slot,
        // no cooldown extension, no change to the capacity accounting. A retry only makes sense when the
        // first attempt failed FAST; an attempt that consumed the budget already spent the time a retry needs.
        let retried = false;
        let retryRaw: unknown;
        let retryError: RetryMeta | undefined;
        const fastFailure = Date.now() - attemptStartedAt < 1_000;
        const transient = error.status === undefined || error.status >= 500;
        // A wait-free retry is only for a transient class. A 429 is handled below instead: one backed-off
        // re-read, then the cooldown answer, with the first error kept as the one that is thrown.
        if (transient && fastFailure && Date.now() >= rateLimitedUntil && Date.now() + 500 < deadlineAt) {
          holderRetryStats.retries++;
          try { console.info(JSON.stringify({ event: "holder_wait_free_retry", source: "geckoterminal", reason: error.status === undefined ? "transport" : `http_${error.status}`, retries_total: holderRetryStats.retries })); } catch { /* observability never changes an answer */ }
          try {
            body = await load(Math.max(1, Math.min(4_000, deadlineAt - Date.now() - 100)));
            retried = true;
          } catch (e2) {
            // A 429 on the retry is still a 429: record the same cooldown the first attempt records, and let it
            // own the stale reason and the rethrow. Blaming the network for a provider that had just told us to
            // slow down hides the one fact the answer should carry.
            retryRaw = e2;
            retryError = readRetryMeta(e2);
            if (retryError.status === 429) applyRateLimitCooldown(retryError);
          }
        }
        if (!retried) {
          const rateLimited = retryError?.status === 429 || error.status === 429;
          const prior = staleFallback(rateLimited ? "GeckoTerminal HTTP 429" : "GeckoTerminal request failed");
          if (prior) return prior;
          // No cached observation to fall back on. The egress address is shared, so a 429 is often another
          // tenant's burst: at most ONE re-read, and only after waiting out the cooldown this function just
          // recorded for every caller (the backoff below is a floor, never a shortcut past that cooldown),
          // and only when the whole wait and the re-read both fit this request's own deadline. Otherwise the
          // limitation stands and no re-read is made.
          if (error.status === 429 && !retryError) {
            const backoff = geckoRetryDelayMs({ retryAfterMs: error.retryAfterMs }, 0, { baseMs: 1_000, maxWaitMs: 2_500 });
            // The cooldown we just announced is the floor. A re-read inside it would contradict the
            // Retry-After every other caller is told, so wait the longer of the backoff and the
            // cooldown, and only when that whole wait plus the re-read fits this request's deadline.
            // When it does not fit, the limitation below stands exactly as before.
            const wait = backoff === undefined ? undefined : Math.max(backoff, rateLimitedUntil - Date.now());
            if (wait !== undefined && Date.now() + wait + 1_500 < deadlineAt) {
              holderRetryStats.retries++;
              try { console.info(JSON.stringify({ event: "holder_429_backoff_retry", wait_ms: wait, retries_total: holderRetryStats.retries })); } catch { /* observability never changes an answer */ }
              await sleep(wait);
              nextAllowed = Math.max(nextAllowed, Date.now() + SPACING_MS);
              try {
                body = await load(Math.max(1, Math.min(4_000, deadlineAt - Date.now() - 100)));
                retried = true;
              } catch (e3) {
                // The first failure stays the one that is thrown; only the cooldown a 429 earns is recorded.
                const again = readRetryMeta(e3);
                if (again.status === 429) applyRateLimitCooldown(again);
              }
            }
          }
        }
        if (!retried) {
          const rateLimited = retryError?.status === 429 || error.status === 429;
          throw retryError?.status === 429 ? retryRaw : e;
        }
      }
      if (Date.now() >= deadlineAt) throw new Error("holder observation exceeded request budget");
      try { validate(body); } catch (e) {
        const prior = staleFallback("GeckoTerminal invalid response");
        if (prior) return prior;
        throw e;
      }
      const observation = { body, fetchedAt: new Date().toISOString() };
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      cache.set(url, { ...observation, expires: Date.now() + TTL_MS });
      return observation;
    }
  });
  // The timer rejects queued callers promptly even while a prior fetch is hung.
  const work = Promise.race([operation, new Promise<never>((_resolve, reject) => {
    queueTimer = setTimeout(() => { expired = true; reject(new Error("holder queue exceeded 3s wait budget")); }, Math.max(0, queueDeadline - Date.now()));
  })]);
  tail = operation.then(() => undefined, () => undefined);
  inFlight.set(url, work);
  try { return await work; }
  finally { if (queueTimer) clearTimeout(queueTimer); if (pending > 0) pending--; inFlight.delete(url); }
}

// The slot-taking retry path (holderRetrySlot, used by callers outside this cache) is a source start and must
// respect and advance the same pacing gate. The cache's own wait-free retry above takes no slot, never sleeps
// and never advances nextAllowed, except to record a cooldown its own retry earned; this gate governs only
// the slot-taking path.
export async function holderRetrySlot(deadlineAt:number,canStart:()=>boolean):Promise<boolean>{
 const wait=Math.max(200,nextAllowed-Date.now());
 if(!canStart()||Date.now()+wait+100>=deadlineAt||Date.now()<rateLimitedUntil)return false;
 await sleep(wait);
 if(!canStart()||Date.now()+100>=deadlineAt||Date.now()<rateLimitedUntil)return false;
 nextAllowed=Date.now()+SPACING_MS;
 return true;
}
