import { publicSourceFailure, publicSourceStatus, retryAfterMsOf } from "./publicSource";
// Bounded retry for GeckoTerminal reads. Our egress address is shared, so a 429 or a 502 is often another
// tenant's traffic, not ours. A short jittered wait that honours Retry-After usually clears it.
// It only ever re-reads the same URL: it never changes what is parsed, never fabricates a body, and gives up
// (rethrowing the ORIGINAL error, so every limitation path says what it says today) when the wait would not
// fit the caller's own deadline, when Retry-After asks for longer than we can wait, or when the budget is spent.
export interface GeckoRetryOptions {
  /** Absolute epoch ms the whole call must finish by. A retry is only started when it can still complete. */
  deadlineAt: number;
  /** Total attempts including the first. Default 3. */
  maxAttempts?: number;
  baseMs?: number;
  /** Longest single wait. A Retry-After above this means "do not retry", not "wait less". */
  maxWaitMs?: number;
  /** Least time that must remain after the wait for a retry to be worth starting. */
  minAttemptMs?: number;
  /** Retry a transport failure that never reached an HTTP answer. Default true; the deadline-tight paths set false (429 and 5xx only). */
  retryTransport?: boolean;
  /** Checked before each retry (own start budget, abort signal). false = stop, rethrow. */
  canStart?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function statusOf(e: unknown): number | undefined {
  try { const s = publicSourceStatus(e); if (s !== undefined) return s; const t = (e as any)?.status; return typeof t === "number" ? t : undefined; } catch { return undefined; }
}
/** Transient classes only: 429, 5xx, and a transport failure that never reached an HTTP answer. */
export function isRetryableGeckoFailure(e: unknown, retryTransport = true): boolean {
  try {
    if ((e as any)?.ownBudget === true || (e as any)?.timeout === true) return false;
    const status = statusOf(e);
    if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
    return retryTransport && publicSourceFailure(e) === "transport";
  } catch { return false; }
}
/** Milliseconds to wait before attempt number `failures`+1, or undefined when no retry should happen. */
export function geckoRetryDelayMs(e: unknown, failures: number, o: Pick<GeckoRetryOptions, "baseMs" | "maxWaitMs" | "random">): number | undefined {
  const maxWait = o.maxWaitMs ?? 2500, rnd = o.random ?? Math.random;
  let ra: number | undefined;
  try { ra = retryAfterMsOf(e) ?? ((e as any)?.retryAfterMs as number | undefined); } catch { ra = undefined; }
  if (typeof ra === "number" && Number.isFinite(ra) && ra >= 0) return ra > maxWait ? undefined : Math.min(maxWait, ra + Math.floor(rnd() * 250));
  const base = (o.baseMs ?? 400) * 2 ** failures;
  return Math.min(maxWait, Math.floor(base * (0.5 + rnd() * 0.5)));
}
export async function withGeckoRetry<T>(call: (attempt: number, remainingMs: number) => Promise<T>, o: GeckoRetryOptions): Promise<T> {
  const max = Math.max(1, o.maxAttempts ?? 3), now = o.now ?? Date.now, sleep = o.sleep ?? realSleep;
  // Policy: the FIRST failure is the one disclosed. A retry that ends in a different class (a 429, then a 503)
  // must not change what the limitation says, so the original error is rethrown once the retries are spent.
  let first: unknown;
  for (let attempt = 0; ; attempt++) {
    try { return await call(attempt, Math.max(1, o.deadlineAt - now())); }
    catch (e) {
      if (attempt === 0) first = e;
      if (attempt + 1 >= max || !isRetryableGeckoFailure(e, o.retryTransport ?? true)) throw first ?? e;
      const wait = geckoRetryDelayMs(e, attempt, o);
      if (wait === undefined || now() + wait + (o.minAttemptMs ?? 800) > o.deadlineAt) throw first ?? e;
      try { console.info(JSON.stringify({ event: "gecko_retry", attempt: attempt + 1, class: statusOf(e) === 429 ? "http_429" : statusOf(e) !== undefined ? "http_5xx" : "transport", wait_ms: wait })); } catch { /* observability never changes an answer */ }
      await sleep(wait);
      if (o.canStart && !o.canStart()) throw first ?? e;
    }
  }
}
