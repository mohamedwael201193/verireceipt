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
) {
  const app = Fastify();
  apps.push(app);
  const store = new DemoStore(':memory:', clock);
  const runtime: DemoRuntime = { assertConfiguration: () => ({ payer }), buy: vi.fn(async (input) => behaviour(input.name)) };
  registerDemo(app, { enabled: true, runtime, store });
  await app.ready();
  return { app, runtime, store };
}

const post = (app: FastifyInstance, payload: unknown, ip = '203.0.113.7') =>
  app.inject({ method: 'POST', url: '/v1/demo/dns', payload: payload as object, remoteAddress: ip });

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe('visitor demo purchase route', () => {
  it('is absent by default and loads no runtime or key', async () => {
    const app = Fastify();
    apps.push(app);
    const runtime = { assertConfiguration: vi.fn(() => { throw new Error('must not load'); }) } as unknown as DemoRuntime;
    registerDemo(app, { enabled: false, runtime });
    expect((await app.inject({ url: '/v1/demo/dns' })).statusCode).toBe(404);
    expect(runtime.assertConfiguration).not.toHaveBeenCalled();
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
    const runtime = { assertConfiguration: () => { throw new Error('Demo payer key required'); }, buy: vi.fn() } as unknown as DemoRuntime;
    registerDemo(app, { enabled: true, runtime });
    await app.ready();
    for (const url of ['/v1/demo/dns', '/v1/demo/dns/abc']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'refused', code: 'DEMO_UNAVAILABLE' });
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
