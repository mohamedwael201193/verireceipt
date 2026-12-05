import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const dir = mkdtempSync('/tmp/grid-demo-');
process.env.SQLITE_PATH = join(dir, 'cache.sqlite');
import { saveGridPrice, markGridRevalidateAttempt, closeDb, getDb } from '../src/core/db';
import { handleGridPrice } from '../src/handlers/gridPrice';
import { isConfiguredGridReference } from '../src/jobs/gridFinality';
import { resetCaisoLiveInflightForTests, fetchBuffer, resetOasisGateForTests } from '../src/jobs/gridIngester';
// The OASIS gate (5200 ms between request starts) is covered in tests/caiso-oasis-gate.test.ts; off here.
beforeEach(() => resetOasisGateForTests(0));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); resetCaisoLiveInflightForTests(); });
afterAll(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });
it.each(['2026-11-20T05:00:00.000Z', '2026-11-19T00:00:00.000Z'])('fixed demo hour is an NP15-only eviction reference %s', interval => {
 expect(isConfiguredGridReference('TH_NP15_GEN-APND', interval)).toBe(true);
 expect(isConfiguredGridReference('ZONE_J', interval)).toBe(false);
 expect(isConfiguredGridReference('TH_SP15_GEN-APND', interval)).toBe(false);
 expect(isConfiguredGridReference('TH_NP15_GEN-APND', '2026-11-18T00:00:00.000Z')).toBe(false);
});
it('held demo row: pending OASIS is awaited within the 15s bound, then the cached price is refused (never served); retry throttle holds', async () => {
 vi.useFakeTimers();
 const interval = '2026-11-20T05:00:00.000Z';
 saveGridPrice('TH_NP15_GEN-APND', interval, 53.65098, 'CAISO', '2026-11-20T07:00:00.000Z', 'https://oasis.caiso.com/oasisapi/SingleZip');
 markGridRevalidateAttempt('TH_NP15_GEN-APND', interval, new Date().toISOString());
 const fetch = vi.fn(async () => new Promise<Response>(() => {})); vi.stubGlobal('fetch', fetch);
 const first = handleGridPrice({ node_or_zone: 'TH_NP15_GEN-APND', interval_start: interval }).then(r=>r,e=>e);
 await vi.advanceTimersByTimeAsync(15000);
 const err: any = await first;
 expect(err.reason_code).toBe('GRID_CACHE_STALE'); expect(err.lmp_usd_per_mwh).toBeNull(); expect(String(err.answer)).toContain('was not served'); expect(String(err.answer)).not.toContain('53.65098');
 expect(fetch).toHaveBeenCalledTimes(1);
 // Inside the 60s throttle: answered with the same limitation at once, no second fetch.
 await expect(handleGridPrice({ node_or_zone: 'TH_NP15_GEN-APND', interval_start: interval })).resolves.toMatchObject({ reason_code: 'GRID_CACHE_STALE', lmp_usd_per_mwh: null }); expect(fetch).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(45000);
 const second = handleGridPrice({ node_or_zone: 'TH_NP15_GEN-APND', interval_start: interval }).then(r=>r,e=>e);
 await vi.advanceTimersByTimeAsync(15000); expect(await second).toMatchObject({ reason_code: 'GRID_CACHE_STALE' }); expect(fetch).toHaveBeenCalledTimes(2);
});
it('future-ingested demo rows never receive the cached-observation shortcut', async () => {
 const interval = '2026-11-19T00:00:00.000Z';
 saveGridPrice('TH_NP15_GEN-APND', interval, 1, 'CAISO', '2999-01-01T00:00:00.000Z');
 vi.stubGlobal('fetch', vi.fn(async () => new Response('no rows')));
 await expect(handleGridPrice({ node_or_zone: 'TH_NP15_GEN-APND', interval_start: interval })).resolves.toMatchObject({ reason_code: 'GRID_CACHE_STALE', lmp_usd_per_mwh: null });
});
it('corrupt demo rows never receive the cached-observation shortcut', async () => {
 const interval = '2026-11-19T00:00:00.000Z';
 getDb().prepare('UPDATE grid_cache SET market = ? WHERE node_or_zone = ? AND interval_start = ?').run('', 'TH_NP15_GEN-APND', interval);
 vi.stubGlobal('fetch', vi.fn(async () => new Response('no rows')));
 await expect(handleGridPrice({ node_or_zone: 'TH_NP15_GEN-APND', interval_start: interval })).rejects.toMatchObject({ code: 'GRID_CACHE_INVALID' });
});
it('OASIS HTTP failure diagnostics contain only closed fields, never body or input text', async () => {
 const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
 vi.stubGlobal('fetch', vi.fn(async () => new Response('private body', { status: 503, headers: { 'content-type': 'text/html; arbitrary text' } })));
 await expect(fetchBuffer('https://oasis.caiso.com/oasisapi/SingleZip')).rejects.toThrow();
 // The failure line is pinned exactly, but the shared OASIS gate may emit its own warn line
 // (oasis_gate_wait) from the same buffer path, so the assertion is scoped to the failure event
 // rather than to the whole call list. Every line still has to stay free of the body text.
 const lines = warn.mock.calls.map(c => String(c[0]));
 const failure = lines.filter(l => l.includes('"event":"oasis_fetch_failure"'));
 expect(failure).toEqual([JSON.stringify({ event: 'oasis_fetch_failure', status: 503, body_class: 'html' })]);
 for (const l of lines) expect(l).not.toContain('private body');
 for (const l of lines) expect(l).not.toContain('oasis.caiso.com');
});
