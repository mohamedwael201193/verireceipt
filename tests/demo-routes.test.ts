import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDemo } from '../src/demo/routes';
import { DemoStore } from '../src/demo/store';
import { DEMO } from '../src/demo/contracts';
import type { DemoPurchase, DemoRuntime } from '../src/demo/runtimeTypes';

const payer = '0x' + '11'.repeat(20);
const apps: FastifyInstance[] = [];

const bought = (name: string): DemoPurchase => ({
  ok: true,
  charge: { status: 'receipt', amount_uusdc: DEMO.callUusdc, maximum_uusdc: DEMO.callUusdc },
  receipt: { receipt_hash: '0x' + 'ab'.repeat(32), epoch_id: 131, miner: '6220', payer, amount_uusdc: DEMO.callUusdc, intent: DEMO.intent, timestamp: 1_796_561_452 },
  answer: { has_record: true },
  evidence: { receipt_id: 'rcpt_' + 'A'.repeat(26), raw_response_sha256: 'c'.repeat(64), raw_bytes: 1838, upstream_url: `https://dns.google/resolve?name=${name}&type=1`, audit_url: 'https://verireceipt.onrender.com/receipts/x', raw_url: 'https://verireceipt.onrender.com/receipts/x/raw' },
  checks: [{ name: 'sha256(stored raw bytes) = raw_response_sha256', ok: true, detail: 'c'.repeat(64) }],
  verified: true,
  reason: null,
});

const failed = (reason: string, status: DemoPurchase['charge']['status']): DemoPurchase => ({
  ok: false,
  charge: { status, amount_uusdc: status === 'receipt' ? DEMO.callUusdc : null, maximum_uusdc: DEMO.callUusdc },
  receipt: status === 'not_signed' ? null : { receipt_hash: '0x' + 'de'.repeat(32), epoch_id: 131, miner: '6220', payer, amount_uusdc: DEMO.callUusdc, intent: DEMO.intent, timestamp: 1 },
  answer: null,
  evidence: null,
  checks: [],
  verified: false,
  reason,
});

async function setup(
  behaviour: (name: string) => Promise<DemoPurchase> = async (name) => bought(name),
  clock: () => number = Date.now,
  queueWaitMs?: number,
) {
  const app = Fastify();
  apps.push(app);
  const store = new DemoStore(':memory:', clock);
  const runtime: DemoRuntime = { assertConfiguration: () => ({ payer }), buy: vi.fn(async (input) => behaviour(input.name)) };
  registerDemo(app, { enabled: true, runtime, store, queueWaitMs });
  await app.ready();
  return { app, runtime, store };
}

const post = (app: FastifyInstance, payload: unknown, ip = '203.0.113.7') =>
  app.inject({ method: 'POST', url: '/v1/demo/dns', payload: payload as object, remoteAddress: ip });

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe('visitor demo purchase route', () => {
  it('answers 200 with an explicit unavailable status when disabled, and loads no runtime or key', async () => {
    const app = Fastify();
    apps.push(app);
    const runtime = {
      assertConfiguration: vi.fn(() => {
        throw new Error('must not load');
      }),
      buy: vi.fn(),
    } as unknown as DemoRuntime;
    registerDemo(app, { enabled: false, runtime });
    for (const url of ['/v1/demo/dns', '/v1/demo/dns/00000000-0000-4000-8000-000000000000']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'refused', code: 'DEMO_UNAVAILABLE' });
    }
    const posted = await post(app, { name: 'example.org', record_type: 'A' });
    expect(posted.statusCode).toBe(200);
    expect(posted.json()).toMatchObject({ status: 'refused', code: 'DEMO_UNAVAILABLE' });
    expect(runtime.assertConfiguration).not.toHaveBeenCalled();
    expect(runtime.buy).not.toHaveBeenCalled();
  });

  it('buys one answer for a fresh name and returns the receipt, evidence and checks', async () => {
    const { app, runtime } = await setup();
    const res = await post(app, { name: 'example.org', record_type: 'A' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('bought');
    expect(body.input).toEqual({ name: 'example.org', record_type: 'A' });
    expect(body.charge.amount_uusdc).toBe('10000');
    expect(body.receipt.receipt_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.evidence.raw_response_sha256).toBe('c'.repeat(64));
    expect(body.checks).toHaveLength(1);
    expect(runtime.buy).toHaveBeenCalledWith({ name: 'example.org', record_type: 'A' });
    const again = await app.inject({ url: `/v1/demo/dns/${body.request_id}` });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'bought', input: { name: 'example.org', record_type: 'A' } });
  });

  it('answers a bad input with 200 and an explicit refusal, without buying', async () => {
    const { app, runtime } = await setup();
    for (const payload of [{ name: 'localhost', record_type: 'A' }, { name: 'example.org', record_type: 'AXFR' }, { name: 'example.org' }, {}]) {
      const res = await post(app, payload);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'refused', code: 'INVALID_INPUT' });
    }
    expect(runtime.buy).not.toHaveBeenCalled();
  });

  it('says the purchase failed and shows what came back, never a mock success', async () => {
    const { app } = await setup(async () => failed('The escrow call did not complete: engine HTTP 502', 'uncertain'));
    const res = await post(app, { name: 'example.org', record_type: 'A' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('failed');
    expect(body.ok).toBe(false);
    expect(body.charge.status).toBe('uncertain');
    expect(body.reason).toContain('502');
    expect(body.evidence).toBeNull();
  });

  it('refuses a fourth purchase from one visitor on the same day, still at 200', async () => {
    const { app, runtime } = await setup();
    for (let n = 0; n < DEMO.perIpDaily; n += 1) expect((await post(app, { name: `example${n}.org`, record_type: 'A' })).json().status).toBe('bought');
    const fourth = await post(app, { name: 'example9.org', record_type: 'A' });
    expect(fourth.statusCode).toBe(200);
    expect(fourth.json()).toMatchObject({ status: 'refused', code: 'IP_LIMIT' });
    expect(runtime.buy).toHaveBeenCalledTimes(DEMO.perIpDaily);
  });

  it('counts each visitor separately', async () => {
    const { app } = await setup();
    for (let n = 0; n < DEMO.perIpDaily; n += 1) await post(app, { name: `example${n}.org`, record_type: 'A' }, '198.51.100.4');
    expect((await post(app, { name: 'example9.org', record_type: 'A' }, '198.51.100.4')).json().code).toBe('IP_LIMIT');
    expect((await post(app, { name: 'example9.org', record_type: 'A' }, '198.51.100.5')).json().status).toBe('bought');
  });

  it('reports today real remaining headroom without spending', async () => {
    const { app } = await setup();
    await post(app, { name: 'example.org', record_type: 'A' });
    const res = await app.inject({ url: '/v1/demo/dns' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, price_uusdc: '10000', daily_cap_uusdc: DEMO.dailyUusdc, requests: 1, spent_uusdc: '10000' });
  });

  it('keeps the miner up and the surface honest when the demo is misconfigured', async () => {
    const app = Fastify();
    apps.push(app);
    const runtime = { assertConfiguration: () => { throw new Error('/var/data/demo.sqlite: EACCES: permission denied'); }, buy: vi.fn() } as unknown as DemoRuntime;
    registerDemo(app, { enabled: true, runtime });
    await app.ready();
    for (const url of ['/v1/demo/dns', '/v1/demo/dns/abc']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'refused', code: 'DEMO_UNAVAILABLE' });
      const message = res.json().message as string;
      expect(message).not.toMatch(/\/(var|tmp|home|data)\b/);
      expect(message).not.toContain('EACCES');
    }
    expect((await post(app, { name: 'example.org', record_type: 'A' })).json().code).toBe('DEMO_UNAVAILABLE');
    expect(runtime.buy).not.toHaveBeenCalled();
  });

  it('answers an unknown request id at 200 with a refusal body', async () => {
    const { app } = await setup();
    const res = await app.inject({ url: '/v1/demo/dns/00000000-0000-4000-8000-000000000000' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'refused', code: 'NOT_FOUND' });
  });
});

describe('repeat input', () => {
  it('returns the earlier receipt and signs nothing', async () => {
    const { app, runtime } = await setup();
    const first = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    const second = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    expect(first.status).toBe('bought');
    expect(first.reused).toBeUndefined();
    expect(second.status).toBe('bought');
    expect(second.reused).toBe(true);
    expect(second.spent_this_request).toBe(false);
    expect(second.request_id).toBe(first.request_id);
    expect(second.receipt.receipt_hash).toBe(first.receipt.receipt_hash);
    expect(typeof second.bought_at).toBe('string');
    expect(second.note).toMatch(/bought earlier/);
    expect((runtime.buy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(1);
  });

  it('buys again once the retention window has passed', async () => {
    let now = 1_796_561_452_000;
    const { app, runtime } = await setup(async (name) => bought(name), () => now);
    const first = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    now += (DEMO.retentionHours + 1) * 3_600_000;
    const second = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    expect(second.reused).toBeUndefined();
    expect(second.spent_this_request).toBe(true);
    expect(second.request_id).not.toBe(first.request_id);
    expect((runtime.buy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(2);
  });

  it('treats a different record type as a different question', async () => {
    const { app, runtime } = await setup();
    await post(app, { name: 'example.org', record_type: 'A' });
    const other = (await post(app, { name: 'example.org', record_type: 'TXT' })).json() as Record<string, any>;
    expect(other.reused).toBeUndefined();
    expect((runtime.buy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(2);
  });
});

describe('a failed purchase costs the day nothing', () => {
  it('leaves the ceiling and the visitor count untouched, and the next purchase still runs', async () => {
    let fail = true;
    const { app, store } = await setup(async (name) =>
      fail ? failed('The escrow call did not complete: engine HTTP 502', 'not_signed') : bought(name),
    );
    const first = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    expect(first.status).toBe('failed');
    expect(first.charge.status).toBe('not_signed');
    const afterFailure = (await app.inject({ url: '/v1/demo/dns' })).json() as Record<string, any>;
    expect(afterFailure.requests).toBe(0);
    expect(afterFailure.spent_uusdc).toBe('0');
    expect(afterFailure.remaining_uusdc).toBe(DEMO.dailyUusdc);
    expect(store.today().requests).toBe(0);
    fail = false;
    const second = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    expect(second.status).toBe('bought');
    expect(store.today().requests).toBe(1);
    expect(store.today().spent_uusdc).toBe(DEMO.callUusdc);
  });
});

describe('the status route survives a storage fault', () => {
  it('answers 200 with the counters absent, never a 5xx', async () => {
    const app = Fastify();
    apps.push(app);
    const store = new DemoStore(':memory:');
    (store as unknown as { today: () => never }).today = () => {
      throw new Error('database is locked');
    };
    const runtime: DemoRuntime = { assertConfiguration: () => ({ payer }), buy: vi.fn() };
    registerDemo(app, { enabled: true, runtime, store });
    await app.ready();
    const res = await app.inject({ url: '/v1/demo/dns' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.enabled).toBe(true);
    expect(body.counters_unreadable).toBe(true);
    expect(body.requests).toBeUndefined();
    expect(body.price_uusdc).toBe(DEMO.callUusdc);
  });
});

describe('caps are spent only by purchases that happened', () => {
  const ip = (n: number): string => `10.0.${Math.floor(n / 250)}.${n % 250}`;

  it('a burst of 200 concurrent posts spends only the slots that ran, never the refusals', async () => {
    // A purchase that takes a few milliseconds, so the burst really overlaps.
    const { app, store, runtime } = await setup(async (name) => {
      await new Promise((r) => setTimeout(r, 5));
      return bought(name);
    });
    const bodies = await Promise.all(
      Array.from({ length: 200 }, (_, n) => post(app, { name: `burst${n}.org`, record_type: 'A' }, ip(n))),
    );
    const parsed = bodies.map((b) => b.json() as Record<string, any>);
    const boughtRows = parsed.filter((b) => b.status === 'bought');
    const busy = parsed.filter((b) => b.code === 'BUSY');
    expect(boughtRows.length).toBeGreaterThan(0);
    expect(busy.length).toBeGreaterThan(0);
    // Every busy refusal is a slot refusal with no reservation behind it.
    for (const b of busy) expect(b.request_id).toBeUndefined();
    // The whole point: 200 requests, and the day's counters read only what bought.
    const today = store.today();
    expect(today.requests).toBe(boughtRows.length);
    expect(today.spent_uusdc).toBe(String(boughtRows.length * Number(DEMO.callUusdc)));
    expect((runtime.buy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(boughtRows.length);
    expect(boughtRows.length).toBeLessThanOrEqual(DEMO.maxInFlight + DEMO.maxQueued);
  });

  it('a queued request that waits too long is refused without spending a reservation', async () => {
    const slow = () => new Promise<DemoPurchase>((resolve) => setTimeout(() => resolve(bought('example.org')), 400));
    const { app, store } = await setup(async () => slow(), Date.now, 30);
    const first = post(app, { name: 'held.org', record_type: 'A' }, ip(1));
    await new Promise((r) => setTimeout(r, 60));
    const queued = await post(app, { name: 'waited.org', record_type: 'A' }, ip(2));
    expect(queued.statusCode).toBe(200);
    expect(queued.json()).toMatchObject({ status: 'refused', code: 'BUSY' });
    expect((queued.json() as Record<string, any>).request_id).toBeUndefined();
    expect(store.today().requests).toBe(1);
    expect((await first).json().status).toBe('bought');
  });

  it('serves a purchase the store could not record at 200, with a note, never a 5xx', async () => {
    const app = Fastify();
    apps.push(app);
    const store = new DemoStore(':memory:');
    (store as unknown as { settle: () => never }).settle = () => {
      throw new Error('database is locked');
    };
    const runtime: DemoRuntime = { assertConfiguration: () => ({ payer }), buy: vi.fn(async (name) => bought(name.name)) };
    registerDemo(app, { enabled: true, runtime, store });
    await app.ready();
    const res = await post(app, { name: 'example.org', record_type: 'A' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.status).toBe('bought');
    expect(body.receipt.receipt_hash).toBe('0x' + 'ab'.repeat(32));
    expect(body.record_note).toMatch(/could not store/);
    expect(body.spent_this_request).toBe(true);
  });

  it('a stored purchase re-read by id carries reused, bought_at and spent_this_request', async () => {
    const { app } = await setup();
    const first = (await post(app, { name: 'example.org', record_type: 'A' })).json() as Record<string, any>;
    const res = await app.inject({ url: `/v1/demo/dns/${first.request_id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body.status).toBe('bought');
    expect(body.reused).toBe(false);
    expect(body.spent_this_request).toBe(true);
    expect(typeof body.bought_at).toBe('string');
    expect(body.receipt.receipt_hash).toBe(first.receipt.receipt_hash);
  });
});
