// A required-feed read must not be able to block the next reader forever (2026-12-15).
//
// THE BUG THIS PINS: boundedRpcCall keys its in-flight set by [url, to] for required reads - the selector is NOT part
// of the key - and the key is released in a finally that runs only when the underlying io settles. A fetch that never
// settles (a stalled socket, an abort the server ignores) therefore holds the key for the rest of the process's life,
// and every later read of that feed on that leg is refused as "reserve source unavailable", including reads of a
// different selector on the same contract. The parent saw the symptom on HBTC: three legs that answer in 115-153 ms
// from outside, and 0 of 3 legs answering inside our own 9 s budget.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

process.env.SQLITE_PATH = join(mkdtempSync('/tmp/feed-lease-'), 'receipts.sqlite');

import { handleReserveAttestation, resetReserveFeedReadsForTests } from '../src/handlers/reserveAttestation';

const round = readFileSync(join(__dirname, 'fixtures/reserve-attestation/wbtc-round-blastapi.json'), 'utf8');
const dec = readFileSync(join(__dirname, 'fixtures/reserve-attestation/wbtc-decimals-blastapi.json'), 'utf8');
const supply = readFileSync(join(__dirname, 'fixtures/reserve-attestation/wbtc-supply-blast.json'), 'utf8');

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); resetReserveFeedReadsForTests(); });

describe('a required feed read that never settles must not poison the next one', () => {
  it('a hung leg does not block the same feed on a later request', async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    // First request: every leg accepts the connection and then says nothing, and ignores the abort signal.
    let hangFirst = true;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (hangFirst) return await new Promise<Response>(() => {}); // never settles, never rejects, ignores abort
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      if (data === '0x313ce567') return new Response(dec);
      return new Response(round);
    });
    const first = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9001);
    const firstOut: any = await first;
    expect(firstOut.measured === false || firstOut.status === 502 || firstOut.code).toBeTruthy();

    // Second request: the legs are healthy again. Today this answers nothing, because the hung read never released its
    // key and every leg is refused as "reserve source unavailable" before it is called.
    hangFirst = false;
    const second: any = await handleReserveAttestation({ asset: 'WBTC' });
    expect(second.attested_reserve, 'a healthy read after a hung one still serves the reserve').toBe(116144745100);
  }, 30000);
});

describe("the lease cannot be deleted by a holder that has already lost it", () => {
  it("a late arrival from a dead read leaves the new holder's lease intact", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    let releaseHang: (r: Response) => void = () => {};
    let hangArmed = true;
    const hanging: Promise<Response> = new Promise<Response>((resolve) => { releaseHang = resolve; });
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? "{}")).params?.[0];
      const to = String(call?.to ?? "").toLowerCase();
      const data = call?.data;
      if (hangArmed) return await hanging; // the first request's legs never settle
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      if (data === '0x313ce567') return new Response(dec);
      return new Response(round);
    });

    const first = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9001);
    await first;

    // The legs are healthy again, and the hung read's sockets finally come back to life AFTER the deadline released
    // their leases. Their late arrival must not delete the leases the next reader holds.
    hangArmed = false;
    const second: any = await handleReserveAttestation({ asset: 'WBTC' });
    expect(second.attested_reserve).toBe(116144745100);
    releaseHang(new Response(round)); // the dead read's io settles now
    await vi.advanceTimersByTimeAsync(1);
    const third: any = await handleReserveAttestation({ asset: 'WBTC' });
    expect(third.attested_reserve, 'a late arrival must not leave the feed unreadable').toBe(116144745100);
  }, 30000);

  it("counts a share as a share and a refusal as a refusal", async () => {
    const { feedReadRefusalSnapshot, resetRequestMetricsForTests } = await import('../src/core/requestMetrics');
    resetRequestMetricsForTests();
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    let calls = 0;
    const pending: Array<() => void> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      if (data === '0x313ce567') { calls += 1; return await new Promise<Response>((resolve) => pending.push(() => resolve(new Response(dec)))); }
      return new Response(round);
    });
    const a = handleReserveAttestation({ asset: 'WBTC' });
    const b = handleReserveAttestation({ asset: 'WBTC' });
    await vi.advanceTimersByTimeAsync(5);
    for (const release of pending) release();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([a, b]);
    const snap = feedReadRefusalSnapshot() as { total: number; shared_total: number };
    // The second request shared the first's calls rather than being refused: six joins (three legs for decimals, three
    // for latestRoundData), one upstream call per leg per selector, and no refusal at all.
    expect(snap.shared_total).toBe(6);
    expect(snap.total).toBe(0);
  }, 30000);
});

describe("the lease state itself, not only its effect", () => {
  it("names the selector in the key, so one hung call cannot refuse a different one", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    const { __feedLeaseStateForTests } = await import('../src/handlers/reserveAttestation');
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const data = JSON.parse(String(init?.body ?? '{}')).params?.[0]?.data;
      if (data === '0x313ce567') return await never; // decimals hangs, latestRoundData never gets its turn
      return new Response(round);
    });
    const pending = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    const keys = __feedLeaseStateForTests().map((l) => l.key);
    expect(keys.length).toBeGreaterThan(0);
    // Every held key carries the selector it is for. The old key was [url, to] and a hung decimals() read refused
    // latestRoundData() on the same leg as "reserve source unavailable".
    for (const k of keys) expect(k).toContain('0x313ce567');
    await vi.advanceTimersByTimeAsync(9000);
    await pending;
  }, 30000);

  it("releases the lease at the deadline, whether or not the io ever settles", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    const { __feedLeaseStateForTests } = await import('../src/handlers/reserveAttestation');
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async () => await never);
    const pending = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(__feedLeaseStateForTests().length, 'held while the read is in flight').toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(9000);
    await pending;
    // M33 removes the release from the deadline path and leaves only the io's finally, which never runs for a hung
    // socket: this assertion is the one that fails.
    expect(__feedLeaseStateForTests(), 'released at the deadline').toHaveLength(0);
  }, 30000);
});

describe("dedupe is preserved, not deleted", () => {
  it("two concurrent identical reads share ONE upstream call and both get its answer", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    let calls = 0;
    const pending: Array<() => void> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      const body = data === '0x313ce567' ? dec : round;
      if (data === '0x313ce567') { calls += 1; return await new Promise<Response>((resolve) => pending.push(() => resolve(new Response(body)))); }
      return new Response(body);
    });
    const a = handleReserveAttestation({ asset: 'WBTC' });
    const b = handleReserveAttestation({ asset: 'WBTC' });
    await vi.advanceTimersByTimeAsync(5);
    // One call per leg for decimals, shared by both requests: three, not six.
    expect(calls).toBe(3);
    for (const release of pending) release();
    await vi.advanceTimersByTimeAsync(1);
    const [first, second]: any[] = await Promise.all([a, b]);
    expect(first.attested_reserve).toBe(116144745100);
    expect(second.attested_reserve).toBe(116144745100);
    expect(calls, 'no duplicate upstream call for the same read').toBe(3);
  }, 30000);

  it("a late-settling io deletes only its own lease, so a joiner still shares the live holder's call", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    let calls = 0;
    let releaseHung: (r: Response) => void = () => {};
    const hung: Promise<Response> = new Promise<Response>((resolve) => { releaseHung = resolve; });
    const pendingDec: Array<() => void> = [];
    let armed = true;
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      if (data === '0x313ce567') {
        calls += 1;
        if (armed) return await hung; // the first holder never settles
        return await new Promise<Response>((resolve) => pendingDec.push(() => resolve(new Response(dec))));
      }
      return new Response(round);
    });
    const dead = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9001); // its leases expire and are reclaimed
    await dead;
    armed = false;
    calls = 0;
    const holder = handleReserveAttestation({ asset: 'WBTC' });
    await vi.advanceTimersByTimeAsync(5);
    expect(calls, 'the new holder issued one call per leg').toBe(3);
    releaseHung(new Response(dec)); // the dead read's socket finally answers
    await vi.advanceTimersByTimeAsync(1);
    const joiner = handleReserveAttestation({ asset: 'WBTC' });
    await vi.advanceTimersByTimeAsync(5);
    // M34 (deleting the lease unconditionally on settle) makes the joiner issue three NEW calls here instead of sharing.
    expect(calls, 'the joiner shares the live holder, so no new upstream call').toBe(3);
    for (const release of pendingDec) release();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([holder, joiner]);
  }, 30000);
});

describe("what a lease key must name", () => {
  it("carries the block in every supply-read lease key", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    const { __supplyLeaseStateForTests } = await import('../src/handlers/reserveAttestation');
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const params = JSON.parse(String(init?.body ?? '{}')).params;
      const call = params?.[0];
      const data = call?.data;
      const to = String(call?.to ?? '').toLowerCase();
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return await never; // the optional supply read hangs
      return new Response(data === '0x313ce567' ? dec : round);
    });
    const pending = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    const keys = __supplyLeaseStateForTests().map((l) => l.key);
    expect(keys.length).toBeGreaterThan(0);
    // THIS ASSERTS THE KEY SHAPE, not the sharing behaviour. The behaviour it protects is that a supply read pinned to a
    // finalized block on one path and reading "latest" on another cannot share a body across two blocks; driving two
    // requests whose finalized blocks differ, staggered so both supply reads overlap, is the behavioural version and it is
    // not built here. The shape assertion is what bites (M39), and the title now says so instead of promising more.
    for (const k of keys) {
      const parts = JSON.parse(k) as unknown[];
      // Four elements: url, selector, contract, block. M39, dropping the block, leaves three and this fails.
      expect(parts).toHaveLength(4);
      expect(String(parts[3])).toMatch(/^(latest|0x[0-9a-f]+)$/);
    }
    await vi.advanceTimersByTimeAsync(900);
    await pending;
  }, 30000);

  it("leaves no timer behind when a read joins a live holder", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    const pending: Array<() => void> = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return new Response(data === '0x18160ddd' ? supply : dec);
      const body = data === '0x313ce567' ? dec : round;
      if (data === '0x313ce567') return await new Promise<Response>((resolve) => pending.push(() => resolve(new Response(body))));
      return new Response(body);
    });
    const a = handleReserveAttestation({ asset: 'WBTC' });
    const b = handleReserveAttestation({ asset: 'WBTC' });
    await vi.advanceTimersByTimeAsync(5);
    for (const release of pending) release();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([a, b]);
    // The join path creates a deadline timer for every joiner. If it is not cleared in a finally, six of them survive
    // each shared read and hold the loop open until they fire.
    expect(vi.getTimerCount(), 'no timer left behind by the join path').toBe(0);
  }, 30000);
});

describe("a joiner keeps its OWN deadline, not its holder's", () => {
  it("A fails at its deadline and B fails at its own, eight seconds later", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    // Every leg hangs, so nothing settles until a deadline does it.
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async () => await never);
    let aSettled = false;
    let bSettled = false;
    const a = handleReserveAttestation({ asset: 'WBTC' }).then((x) => { aSettled = true; return x; }, (e) => { aSettled = true; return e; });
    await vi.advanceTimersByTimeAsync(8000);
    // B arrives eight seconds in, while A's leases are still live, so B joins them. B's own budget still gives it nine
    // seconds from now - its deadline is t=17000, not A's t=9000.
    const b = handleReserveAttestation({ asset: 'WBTC' }).then((x) => { bSettled = true; return x; }, (e) => { bSettled = true; return e; });
    await vi.advanceTimersByTimeAsync(1001); // t = 9001
    const aOut: any = await a;
    expect(aSettled).toBe(true);
    expect(aOut).toMatchObject({ measured: false, reason_code: 'REQUEST_BUDGET_EXCEEDED' });
    // M40: giving the join race the HOLDER's expiry instead of the caller's deadline makes B give up here, having spent
    // one second of its nine. This assertion is the one that fails.
    expect(bSettled, 'B still has eight seconds of its own budget').toBe(false);
    await vi.advanceTimersByTimeAsync(8000); // t = 17001
    const bOut: any = await b;
    expect(bSettled).toBe(true);
    expect(bOut).toMatchObject({ measured: false, reason_code: 'REQUEST_BUDGET_EXCEEDED' });
  }, 30000);
});

describe("an io that dies before it has a lease", () => {
  it("does not leave the key held for the next request", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    // Native fetch throws SYNCHRONOUSLY on an invalid URL. The io body runs synchronously up to its first await, so its
    // finally executes before the caller has set the lease - and before this fix, nothing deleted the key.
    let broken = true;
    vi.stubGlobal("fetch", (_url: unknown, init?: { body?: string }) => {
      if (broken) throw new Error("invalid URL");
      const call = JSON.parse(String(init?.body ?? '{}')).params?.[0];
      const to = String(call?.to ?? '').toLowerCase();
      const data = call?.data;
      if (to === '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599') return Promise.resolve(new Response(data === '0x18160ddd' ? supply : dec));
      return Promise.resolve(new Response(data === '0x313ce567' ? dec : round));
    });
    const first: any = await handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    expect(first.measured === false || first.code).toBeTruthy();
    broken = false;
    // M41: without the settledBeforeLease flag the keys from the dead io are still held, and this serves null.
    const second: any = await handleReserveAttestation({ asset: 'WBTC' });
    expect(second.attested_reserve, 'a dead io must not create a refusal window').toBe(116144745100);
  }, 30000);
});
