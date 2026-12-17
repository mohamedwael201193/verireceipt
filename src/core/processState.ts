/**
 * PROCESS STATE FOR /health (2026-12-17).
 *
 * The parent's question after the 9-second weather tail was simple and the service could not answer it: /health carried
 * no heap, no RSS, no open handles and no cache sizes, so establishing that the tail was a deadline ceiling rather than
 * degradation took two hours of log archaeology. This module samples that state on a timer and hands the last sample to
 * /health.
 *
 * Two rules it exists to obey:
 * - It is ADDITIVE. Nothing here renames, removes or reshapes a field /health already serves, and `git_sha` keeps its
 *   exact shape because every deploy in this queue verifies the live sha by reading it.
 * - It never runs on a request path. Sampling happens on a timer, /health serves the last sample with its timestamp, and
 *   a probe that is slow or throws costs a stale field, never a slow answer.
 */

export interface CacheProbeReading {
  /** How many entries the cache holds, or null when the cache cannot say: a null with a reason beats a plausible number. */
  entries: number | null;
  /** Age of the oldest stored entry, or null when the cache is empty or cannot say. */
  oldest_age_ms: number | null;
  newest_age_ms: number | null;
  /** Why a field is null, when it is. Never a guess. */
  note?: string;
}

type Probe = () => CacheProbeReading | null;

const probes = new Map<string, Probe>();
let lastSample: Record<string, unknown> | null = null;
let timer: NodeJS.Timeout | null = null;

/** Register a cache whose size and age /health should carry. Re-registering a name replaces it. */
export function registerCacheProbe(name: string, probe: Probe): void {
  if (typeof name === "string" && name !== "" && typeof probe === "function") probes.set(name, probe);
}

function activeResourceCount(): number | null {
  try {
    const info = (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo;
    if (typeof info !== "function") return null;
    const list = info.call(process);
    return Array.isArray(list) ? list.length : null;
  } catch {
    return null;
  }
}

/** One sample, taken now. Exported so a test can take a sample without waiting for the timer. */
export function sampleProcessState(): Record<string, unknown> {
  const sampledAt = new Date().toISOString();
  let memory: NodeJS.MemoryUsage | null = null;
  try { memory = process.memoryUsage(); } catch { memory = null; }
  const caches: Record<string, unknown> = {};
  for (const [name, probe] of probes) {
    try {
      const reading = probe();
      if (reading !== null) caches[name] = reading;
    } catch (error) {
      caches[name] = { entries: null, oldest_age_ms: null, newest_age_ms: null, note: error instanceof Error ? error.message.slice(0, 80) : "probe failed" };
    }
  }
  const sample = {
    sampled_at: sampledAt,
    heap_used_bytes: memory?.heapUsed ?? null,
    heap_total_bytes: memory?.heapTotal ?? null,
    rss_bytes: memory?.rss ?? null,
    external_bytes: memory?.external ?? null,
    active_resources: activeResourceCount(),
    caches,
  };
  lastSample = sample;
  return sample;
}

/** The last sample, for /health. It never samples on the request path: an unsampled server serves nulls, not a stall. */
export function processStateSnapshot(): Record<string, unknown> | null {
  return lastSample;
}

/** Start the sampler. Idempotent and unref'd, so a test server can build and exit without it holding the loop open. */
export function startProcessStateSampler(intervalMs = 10_000): void {
  if (timer !== null) return;
  sampleProcessState();
  timer = setInterval(() => { try { sampleProcessState(); } catch { /* a sample that fails costs a field, not a request */ } }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
}

/** Test hook: stop the timer and forget the last sample. */
export function __resetProcessStateForTests(): void {
  if (timer !== null) { clearInterval(timer); timer = null; }
  lastSample = null;
  probes.clear();
}
