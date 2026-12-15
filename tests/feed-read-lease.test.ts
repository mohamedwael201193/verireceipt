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
