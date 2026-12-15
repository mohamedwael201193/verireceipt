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

  it("counts a refusal that happens before any request is made", async () => {
    vi.useFakeTimers();
    resetReserveFeedReadsForTests();
    const { feedReadRefusalSnapshot, resetRequestMetricsForTests } = await import('../src/core/requestMetrics');
    resetRequestMetricsForTests();
    let armed = true;
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      const data = JSON.parse(String(init?.body ?? '{}')).params?.[0]?.data;
      if (armed) return await never;
      return new Response(data === '0x313ce567' ? dec : round);
    });
    // Two concurrent reads of the same feed and selector: the second one is refused while the first holds the lease.
    const a = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    const b = handleReserveAttestation({ asset: 'WBTC' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9001);
    await Promise.all([a, b]);
    armed = false;
    const snap = feedReadRefusalSnapshot() as { total: number; by_feed_leg_selector: Record<string, { count: number; last_holder_age_ms: number }> };
    expect(snap.total).toBeGreaterThan(0);
    const entry = Object.entries(snap.by_feed_leg_selector)[0];
    expect(entry[0].startsWith('WBTC|')).toBe(true);
    expect(entry[1].count).toBeGreaterThan(0);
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
