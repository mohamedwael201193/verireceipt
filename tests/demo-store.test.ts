import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { DEMO } from '../src/demo/contracts';
import { DemoRefusal, DemoStore } from '../src/demo/store';

const dirs: string[] = [];
const open = (clock?: () => number) => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-store-'));
  dirs.push(dir);
  return new DemoStore(join(dir, 'demo.sqlite'), clock);
};
const input = { name: 'example.org', record_type: 'A' as const };

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('visitor demo durable caps', () => {
  it('allows one visitor the daily count and refuses the next', () => {
    const store = open();
    for (let n = 0; n < DEMO.perIpDaily; n += 1) store.reserve('visitor-a', input);
    expect(() => store.reserve('visitor-a', input)).toThrow(DemoRefusal);
    try {
      store.reserve('visitor-a', input);
    } catch (error) {
      expect((error as DemoRefusal).code).toBe('IP_LIMIT');
    }
    // A different visitor still has their own allowance.
    expect(store.reserve('visitor-b', input)).toMatch(/^[0-9a-f-]{36}$/);
    store.close();
  });

  it('refuses the day once the global ceiling is spent, across all visitors', () => {
    const store = open();
    const calls = Number(DEMO.dailyUusdc) / Number(DEMO.callUusdc);
    for (let n = 0; n < calls; n += 1) store.reserve(`visitor-${n}`, input);
    expect(() => store.reserve('visitor-new', input)).toThrow(DemoRefusal);
    try {
      store.reserve('visitor-new', input);
    } catch (error) {
      expect((error as DemoRefusal).code).toBe('DAILY_CAP');
    }
    expect(store.today()).toEqual({ requests: calls, spent_uusdc: DEMO.dailyUusdc, remaining_uusdc: '0' });
    store.close();
  });

  it('resets the allowance on the next UTC day', () => {
    let now = Date.parse('2026-12-06T23:59:00Z');
    const store = open(() => now);
    for (let n = 0; n < DEMO.perIpDaily; n += 1) store.reserve('visitor-a', input);
    expect(() => store.reserve('visitor-a', input)).toThrow(DemoRefusal);
    now = Date.parse('2026-12-07T00:01:00Z');
    expect(store.reserve('visitor-a', input)).toMatch(/^[0-9a-f-]{36}$/);
    store.close();
  });

  it('keeps the outcome readable and never rewrites a settled row', () => {
    const store = open();
    const id = store.reserve('visitor-a', input);
    expect(store.read(id)?.state).toBe('reserved');
    store.settle(id, 'bought', { status: 'bought', answer: { has_record: true } }, '10000', null);
    const row = store.read(id)!;
    expect(row.state).toBe('bought');
    expect(JSON.parse(row.result!)).toMatchObject({ answer: { has_record: true } });
    expect(row.amount_uusdc).toBe('10000');
    store.settle(id, 'failed', null, null, 'late write');
    expect(store.read(id)?.state).toBe('bought');
    store.close();
  });

  it('a purchase that failed before it signed spends nothing and keeps the allowance', () => {
    const store = open();
    const failed = store.reserve('visitor-a', input);
    store.settle(failed, 'failed', null, null, 'The escrow call did not complete: engine HTTP 502');
    expect(store.today()).toEqual({ requests: 0, spent_uusdc: '0', remaining_uusdc: DEMO.dailyUusdc });
    // The same visitor still has their three calls, because they bought none.
    for (let n = 0; n < DEMO.perIpDaily; n += 1) store.reserve('visitor-a', input);
    expect(() => store.reserve('visitor-a', input)).toThrow(DemoRefusal);
    store.close();
  });

  it('a settled purchase spends exactly its amount and counts toward both caps', () => {
    const store = open();
    for (let n = 0; n < DEMO.perIpDaily; n += 1) {
      const id = store.reserve('visitor-a', input);
      store.settle(id, 'bought', { status: 'bought' }, DEMO.callUusdc, null);
    }
    const spent = String(DEMO.perIpDaily * Number(DEMO.callUusdc));
    expect(store.today()).toEqual({
      requests: DEMO.perIpDaily,
      spent_uusdc: spent,
      remaining_uusdc: String(Number(DEMO.dailyUusdc) - Number(spent)),
    });
    expect(() => store.reserve('visitor-a', input)).toThrow(DemoRefusal);
    store.close();
  });

  it('a day of failures never closes the demo', () => {
    const store = open();
    const calls = Number(DEMO.dailyUusdc) / Number(DEMO.callUusdc);
    for (let n = 0; n < calls; n += 1) {
      const id = store.reserve(`visitor-${n}`, input);
      store.settle(id, 'failed', null, null, 'upstream refused');
    }
    expect(store.today()).toEqual({ requests: 0, spent_uusdc: '0', remaining_uusdc: DEMO.dailyUusdc });
    expect(store.reserve('visitor-after-the-outage', input)).toMatch(/^[0-9a-f-]{36}$/);
    store.close();
  });

  it('an abandoned reservation stops holding the ceiling once it cannot be in flight', () => {
    let now = Date.parse('2026-12-07T12:00:00Z');
    const store = open(() => now);
    const calls = Number(DEMO.dailyUusdc) / Number(DEMO.callUusdc);
    for (let n = 0; n < calls; n += 1) store.reserve(`visitor-${n}`, input);
    expect(() => store.reserve('visitor-new', input)).toThrow(DemoRefusal);
    now += 11 * 60_000;
    expect(store.reserve('visitor-new', input)).toMatch(/^[0-9a-f-]{36}$/);
    store.close();
  });

  it('refuses ids that are not the ids it issues', () => {
    const store = open();
    for (const id of ['', 'abc', '00000000-0000-0000-0000-000000000000', '../../etc/passwd']) expect(store.read(id)).toBeNull();
    store.close();
  });
});
