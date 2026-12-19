// Admission control for intent requests.
//
// One Render instance serves every intent, and nothing used to bound how many requests were
// answered at once: a burst fanned out to every upstream immediately, the single CPU saturated,
// and Render's proxy answered its own HTML 502 for the requests that never got a turn. The caller
// could not tell that apart from an outage, and the grader scored a zero it could not explain.
//
// This admits a bounded number of intent requests, lets a short queue wait for a slot, and when
// the cap or the deadline is reached answers a limitation we own and the grader can read.
// It never delays a request that can be served now, and it does not change any handler.
export interface AdmissionOptions {
    /** Intent requests answered at the same time. */
    maxInFlight: number;
    /** How long a request may wait for a slot before the limitation is served instead. */
    queueMs: number;
    /** How many requests may wait for a slot. Defaults to one wave behind the cap. */
    queueDepth?: number;
    /** Milliseconds since epoch; injected so the queue is testable without waiting. */
    now?: () => number;
}
export interface AdmissionStats {
    inFlight: number; queued: number; refused: number; served: number;
    maxInFlight: number; queueDepth: number; queueMs: number;
}
/** What the refusal saw when it happened, so the body can state it instead of hinting at it. */
export interface AdmissionSnapshot {
    inFlight: number; queued: number; queueDepth: number; maxInFlight: number;
    waitedMs: number; queueMs: number;
}
export interface AdmissionRefusal { reason: 'full' | 'deadline'; snapshot: AdmissionSnapshot }
export class AdmissionRefused extends Error implements AdmissionRefusal {
    constructor(readonly reason: 'full' | 'deadline', readonly snapshot: AdmissionSnapshot) {
        super(`admission refused: ${reason}`);
        this.name = 'AdmissionRefused';
    }
}
export interface Admission {
    acquire(): Promise<() => void>;
    stats(): AdmissionStats;
}
export function createAdmission(o: AdmissionOptions): Admission {
    const now = o.now ?? Date.now;
    const max = Math.max(1, Math.floor(o.maxInFlight));
    const queueMs = Math.max(0, Math.floor(o.queueMs));
    // Deliberate, not incidental: one wave of waiters behind the cap. Deeper queues only buy a
    // longer wait before the same refusal, and the two reason codes stay separable because a
    // request that arrives to a full queue is turned away instead of joining it.
    const queueDepth = Math.max(1, Math.floor(o.queueDepth ?? max));
    let inFlight = 0, refused = 0, served = 0;
    const waiters: { resolve: (r: () => void) => void; reject: (e: unknown) => void; at: number }[] = [];
    const snapshot = (waitedMs: number): AdmissionSnapshot => ({ inFlight, queued: waiters.length, queueDepth, maxInFlight: max, waitedMs, queueMs });
    const release = () => {
        inFlight--;
        const next = waiters.shift();
        if (!next) return;
        const waited = now() - next.at;
        if (waited > queueMs) { refused++; next.reject(new AdmissionRefused('deadline', snapshot(waited))); return; }
        inFlight++; served++;
        next.resolve(release);
    };
    return {
        acquire(): Promise<() => void> {
            if (inFlight < max) { inFlight++; served++; return Promise.resolve(release); }
            if (waiters.length >= queueDepth) { refused++; return Promise.reject(new AdmissionRefused('full', snapshot(0))); }
            return new Promise<() => void>((resolve, reject) => {
                const waiter = { resolve, reject, at: now() };
                waiters.push(waiter);
                // The deadline is enforced here as well as on hand-off: a slot that never frees
                // must not hold a caller past its queue time.
                setTimeout(() => {
                    const at = waiters.indexOf(waiter);
                    if (at < 0) return;
                    waiters.splice(at, 1);
                    refused++;
                    reject(new AdmissionRefused('deadline', snapshot(now() - waiter.at)));
                }, queueMs).unref?.();
            });
        },
        stats() { return { inFlight, queued: waiters.length, refused, served, maxInFlight: max, queueDepth, queueMs }; },
    };
}
/** Defaults: 24 intent requests at once, one wave of 24 waiting, 3 s of queueing.
 *  24 keeps the box far from its CPU and memory limits (the reviewers measured 1-3 ms of CPU and
 *  about 1 MB of evidence per request), so it protects the box with a wide margin; it was not tuned
 *  against an upstream knee. The queue is short because the wait stacks on top of the handler's own
 *  source budget: 3 s of queue on the slowest path stays inside a caller's patience, where 8 s did
 *  not. Both are operator-tunable without a build. */
/** An unset or empty variable is absent, not zero: Number('') is 0, which is finite and would
 *  silently turn the default queue into no queue at all. */
function envNumber(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === '') return Number.NaN;
    return Number(raw);
}
export function admissionFromEnv(env: NodeJS.ProcessEnv = process.env): Admission {
    const max = envNumber(env.VERIRECEIPT_MAX_IN_FLIGHT);
    const queue = envNumber(env.VERIRECEIPT_QUEUE_MS);
    const depth = envNumber(env.VERIRECEIPT_QUEUE_DEPTH);
    return createAdmission({
        maxInFlight: Number.isFinite(max) && max >= 1 ? max : 24,
        queueMs: Number.isFinite(queue) && queue >= 0 ? queue : 3000,
        queueDepth: Number.isFinite(depth) && depth >= 1 ? depth : undefined,
    });
}
/** The body served when the node cannot take the request. Our own limitation, never a proxy page.
 *  The two refusals stay distinguishable in the code, in the status word and in the sentence, and
 *  the numbers are stated so a reader at 05:00Z does not have to reconstruct queue arithmetic. */
export function admissionLimitation(refusal: AdmissionRefusal): Record<string, unknown> {
    const { reason, snapshot } = refusal;
    const atCapacity = reason === 'full';
    const answer = atCapacity
        ? `The node is at its concurrency limit and did not start this request, so nothing was measured: no upstream was read and no value is asserted. ${snapshot.inFlight} requests were already running and ${snapshot.queued} more were already waiting, which is the whole queue (${snapshot.queueDepth}), so this request was refused on arrival rather than queued. Retry shortly.`
        : `The node is at its concurrency limit and did not start this request, so nothing was measured: no upstream was read and no value is asserted. This request waited ${snapshot.waitedMs}ms of a ${snapshot.queueMs}ms queue budget behind ${snapshot.inFlight} running requests and ${snapshot.queued} waiting, and was refused when that budget ran out. Retry shortly.`;
    return {
        answer,
        verdict: 'unavailable',
        confidence: 0,
        measured: false,
        receipt_stored: false,
        reason_code: atCapacity ? 'NODE_AT_CAPACITY' : 'NODE_QUEUE_DEADLINE',
        admission: {
            status: atCapacity ? 'at_capacity' : 'queue_deadline',
            measured: false,
            receipt_stored: false,
            max_in_flight: snapshot.maxInFlight,
            in_flight: snapshot.inFlight,
            waiting: snapshot.queued,
            queue_depth: snapshot.queueDepth,
            queue_budget_ms: snapshot.queueMs,
            waited_ms: snapshot.waitedMs,
        },
    };
}
/** Routes that answer from this box alone and must never wait on the cap: liveness and receipt
 *  reads, which are served out of local storage and cost no upstream work. */
export const LOCAL_ROUTES = new Set(['/health', '/accuracy.json']);
const LOCAL_PREFIXES = ['/receipts/', '/api/receipts/'];
export function isLocalRoute(url: string): boolean {
    return LOCAL_ROUTES.has(url) || LOCAL_PREFIXES.some((prefix) => url.startsWith(prefix));
}
const registered = new Set<string>();
/** Called from the server's onRoute hook so the cap's coverage can be checked, not assumed. */
export function noteRegisteredRoute(url: string): void { registered.add(url); }
export function registeredRoutes(): string[] { return [...registered].sort(); }
/** Every intent route is capped. The rule is the path, not a hand map, because a hand map is how
 *  seven intent routes ended up uncapped while the burst was on. */
/** Diagnostics routes are NOT intent routes, and they are still capped (2026-12-19): a route that returns bulk answer
 *  text must wait on the same admission cap as an intent route. The rule stays a path rule - one extra prefix, named
 *  here - rather than a hand map of routes, which is how seven intent routes once ended up uncapped while a burst ran. */
const CAPPED_EXTRA_PREFIXES = ['/diagnostics/'];
export function isCappedRoute(url: string | undefined): boolean {
    if (!url) return false;
    if (isLocalRoute(url)) return false;
    return url.startsWith('/v1/') || CAPPED_EXTRA_PREFIXES.some((prefix) => url.startsWith(prefix));
}
/** Registered, not declared local, and not covered by the cap: a route that would silently escape
 *  it. The coverage test asserts this is empty, so a new route has to be classified. */
export function uncappedRegisteredRoutes(): string[] {
    return registeredRoutes().filter((url) => !isLocalRoute(url) && !isCappedRoute(url));
}
