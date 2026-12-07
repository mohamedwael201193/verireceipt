// Admission control exists so a burst produces our own limitation instead of Render's HTML 502.
// These tests pin the two refusals, the hand-off, the release on both the response and the socket,
// the coverage of every registered intent route, and the promise that a request that can be served
// now is not delayed or changed.
import { afterEach, expect, it, vi } from 'vitest';
import { connect } from 'node:net';
import { get } from 'node:http';
import { AdmissionRefused, admissionFromEnv, admissionLimitation, createAdmission, isCappedRoute, registeredRoutes, uncappedRegisteredRoutes, LOCAL_ROUTES } from '../src/core/admission';

afterEach(() => { vi.useRealTimers(); });

it('serves up to the cap without waiting, then hands a freed slot to the queued caller', async () => {
    const a = createAdmission({ maxInFlight: 2, queueMs: 1000 });
    const r1 = await a.acquire(), r2 = await a.acquire();
    expect(a.stats()).toMatchObject({ inFlight: 2, queued: 0, served: 2 });
    const queued = a.acquire();
    expect(a.stats().queued).toBe(1);
    r1();
    const r3 = await queued;
    expect(a.stats()).toMatchObject({ inFlight: 2, queued: 0, served: 3 });
    r2(); r3();
    expect(a.stats().inFlight).toBe(0);
});

it('refuses with a deadline when a queued caller waits past its queue time', async () => {
    vi.useFakeTimers();
    const a = createAdmission({ maxInFlight: 1, queueMs: 50 });
    const held = await a.acquire();
    const queued = a.acquire();
    await vi.advanceTimersByTimeAsync(60);
    await expect(queued).rejects.toBeInstanceOf(AdmissionRefused);
    await expect(queued).rejects.toMatchObject({ reason: 'deadline' });
    held();
});

it('the queue depth is one deliberate wave, so at-capacity is reachable and names what it saw', async () => {
    const a = createAdmission({ maxInFlight: 1, queueMs: 10_000 });
    expect(a.stats()).toMatchObject({ queueDepth: 1, maxInFlight: 1 });
    const held = await a.acquire();
    const waiting = a.acquire();
    // One waiter is the whole queue: the next arrival is refused on arrival, not queued and timed out.
    const refused = await a.acquire().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AdmissionRefused);
    expect(refused).toMatchObject({ reason: 'full', snapshot: { inFlight: 1, queued: 1, queueDepth: 1, waitedMs: 0 } });
    held();
    (await waiting)();
    expect(a.stats().inFlight).toBe(0);
});

it('the defaults are live when the variables are unset or empty', () => {
    // Number('') is 0, which is finite and would silently turn the default queue into no queue.
    for (const env of [{}, { VERIRECEIPT_QUEUE_MS: '', VERIRECEIPT_MAX_IN_FLIGHT: '  ' }]) {
        expect(admissionFromEnv(env as NodeJS.ProcessEnv).stats()).toMatchObject({ maxInFlight: 24, queueDepth: 24, queueMs: 3000 });
    }
    // An operator who writes 0 gets 0: that is a decision, not a missing value.
    expect(admissionFromEnv({ VERIRECEIPT_QUEUE_MS: '0' } as NodeJS.ProcessEnv).stats().queueMs).toBe(0);
});

it('the limitation body is our own, says nothing was measured, stores no receipt, and names which refusal happened', () => {
    const atCapacity: any = admissionLimitation(new AdmissionRefused('full', { inFlight: 24, queued: 24, queueDepth: 24, maxInFlight: 24, waitedMs: 0, queueMs: 3000 }));
    const deadline: any = admissionLimitation(new AdmissionRefused('deadline', { inFlight: 24, queued: 3, queueDepth: 24, maxInFlight: 24, waitedMs: 3004, queueMs: 3000 }));
    for (const body of [atCapacity, deadline]) {
        expect(body.measured).toBe(false);
        expect(body.verdict).toBe('unavailable');
        // Ours would otherwise be the only limitation in the service without this field.
        expect(body.receipt_stored).toBe(false);
        expect(body.admission.receipt_stored).toBe(false);
        expect(String(body.answer)).toContain('nothing was measured');
        expect(String(body.answer)).not.toContain('<html');
    }
    // The two refusals must not collapse into one code: at capacity is a burst we turned away,
    // queued past its deadline is a queue that did not drain.
    expect(atCapacity.reason_code).toBe('NODE_AT_CAPACITY');
    expect(deadline.reason_code).toBe('NODE_QUEUE_DEADLINE');
    expect(atCapacity.admission.status).toBe('at_capacity');
    expect(deadline.admission.status).toBe('queue_deadline');
    // A reader at 05:00Z should not have to reconstruct queue arithmetic.
    expect(String(atCapacity.answer)).toContain('24 requests were already running and 24 more were already waiting');
    expect(String(atCapacity.answer)).toContain('refused on arrival');
    expect(String(deadline.answer)).toContain('waited 3004ms of a 3000ms queue budget');
    expect(deadline.admission).toMatchObject({ max_in_flight: 24, in_flight: 24, waiting: 3, queue_depth: 24, queue_budget_ms: 3000, waited_ms: 3004 });
});

import { buildServer } from '../src/server';
afterEach(() => { delete process.env.VERIRECEIPT_MAX_IN_FLIGHT; delete process.env.VERIRECEIPT_QUEUE_MS; delete process.env.VERIRECEIPT_QUEUE_DEPTH; vi.unstubAllGlobals(); });

/** A fetch that hangs for the first `hang` calls, then answers at once, so a slot is held on
 *  purpose and later requests still finish. */
function stubFetch(hang = 1, hangMs = 400): void {
    let calls = 0;
    vi.stubGlobal('fetch', () => {
        calls += 1;
        if (calls > hang) return Promise.resolve(new Response('{}'));
        return new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), hangMs));
    });
}

it('a second intent request at the cap answers our limitation instead of waiting for the proxy', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    process.env.VERIRECEIPT_QUEUE_MS = '0';
    stubFetch(1, 250);
    const app = buildServer();
    const first = app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    await new Promise((r) => setTimeout(r, 25));
    const second = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(second.statusCode).toBe(200);
    expect(second.json().reason_code).toBe('NODE_QUEUE_DEADLINE');
    expect(second.json().receipt_stored).toBe(false);
    expect(String(second.json().answer)).not.toContain('<html');
    await first;
    await app.close();
});

it('under the cap the handler runs and answers its own limitation, not an admission refusal', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('upstream down'); });
    const app = buildServer();
    const r = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(r.statusCode).toBe(200);
    expect(String(r.json().reason_code ?? '')).not.toContain('NODE_');
    expect(r.json().risk_score).toBeNull();
    await app.close();
});

it('the slot comes back after a completed request', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    stubFetch(0);
    const app = buildServer();
    for (let i = 0; i < 3; i += 1) {
        const r = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
        expect(r.statusCode).toBe(200);
        expect(String(r.json().reason_code ?? '')).not.toContain('NODE_');
    }
    await app.close();
});

it('the slot comes back after a destroyed socket, and /health answers while the cap is held', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    process.env.VERIRECEIPT_QUEUE_MS = '0';
    stubFetch(1, 600);
    const app = buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const sock = connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    sock.write('GET /v1/storm-alert?location=27.345,-97.225 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
    // The handler is now holding the only slot.
    await new Promise((r) => setTimeout(r, 120));
    // Liveness must not depend on the cap: /health is local and uncapped.
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    const atCap = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(atCap.json().reason_code).toBe('NODE_QUEUE_DEADLINE');
    // The client goes away mid-answer. onResponse never fires for this one; the socket close does.
    sock.destroy();
    await new Promise((r) => setTimeout(r, 200));
    const after = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(String(after.json().reason_code ?? '')).not.toContain('NODE_');
    await app.close();
});

it('a completed request frees exactly one slot, so a second request still meets the cap', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    process.env.VERIRECEIPT_QUEUE_MS = '0';
    let call = 0;
    vi.stubGlobal('fetch', () => {
        call += 1;
        if (call === 1) return Promise.resolve(new Response('{}'));
        return new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), 400));
    });
    const app = buildServer();
    const first = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(first.statusCode).toBe(200);
    // The slot is now free and exactly one slot was returned: a double release would leave the
    // counter below zero, so this pair would both run instead of one being refused.
    const holding = app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    await new Promise((r) => setTimeout(r, 60));
    const third = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(third.json().reason_code).toBe('NODE_QUEUE_DEADLINE');
    await holding;
    await app.close();
});

it('a request aborted while it is queued gives its slot back the moment it is granted', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    process.env.VERIRECEIPT_QUEUE_MS = '5000';
    let calls = 0;
    vi.stubGlobal('fetch', () => {
        calls += 1;
        const delay = calls === 1 ? 700 : 0;
        return new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), delay));
    });
    const app = buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const url = '/v1/storm-alert?location=27.345,-97.225';
    const held = new Promise<void>((done) => {
        const req = get({ host: '127.0.0.1', port, path: url }, (r) => { r.resume(); r.on('end', () => done()); });
        req.on('error', () => {});
    });
    await new Promise((r) => setTimeout(r, 120));
    const queued = get({ host: '127.0.0.1', port, path: url }, (r) => { r.resume(); });
    queued.on('error', () => {});
    await new Promise((r) => setTimeout(r, 120));
    queued.destroy();
    await held;
    await new Promise((r) => setTimeout(r, 100));
    const after = await app.inject({ method: 'GET', url });
    expect(String(after.json().reason_code ?? '')).not.toContain('NODE_');
    await app.close();
}, 20_000);

it('every registered route is capped or declared local, and the routes the hand map missed are capped', async () => {
    const app = buildServer();
    const routes = registeredRoutes();
    // A route that is neither local nor under /v1/ would escape the cap; the list must be empty,
    // so a new route has to be classified on purpose.
    expect(uncappedRegisteredRoutes()).toEqual([]);
    expect(LOCAL_ROUTES.has('/health')).toBe(true);
    expect(isCappedRoute('/health')).toBe(false);
    for (const url of ['/v1/liquidity', '/v1/price', '/v1/yield', '/v1/weather', '/v1/fraud-detection', '/v1/sensor-telemetry', '/v1/vessel-telemetry', '/v1/storm-alert']) {
        expect(routes).toContain(url);
        expect(isCappedRoute(url)).toBe(true);
    }
    await app.close();
});

it('the intent routes that took the 502s refuse a second request at the cap', async () => {
    process.env.VERIRECEIPT_MAX_IN_FLIGHT = '1';
    process.env.VERIRECEIPT_QUEUE_MS = '0';
    stubFetch(1, 500);
    const app = buildServer();
    const url = '/v1/liquidity?pool=0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640&chain=ethereum';
    const first = app.inject({ method: 'GET', url });
    await new Promise((r) => setTimeout(r, 60));
    const second = await app.inject({ method: 'GET', url });
    expect(second.statusCode).toBe(200);
    expect(second.json().reason_code).toBe('NODE_QUEUE_DEADLINE');
    await first;
    await app.close();
});
