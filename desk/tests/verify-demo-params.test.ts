// The visitor-facing demo says "Evidence verified" on the strength of the
// verify checks. A receipt for a different question is not evidence for this
// one, so when the caller states the question it asked, the signal's request
// line must name the same params.
import { describe, expect, it } from 'vitest';
import { signalHashOf, verifyPurchase } from '../src/verify';
import { ENGINE_URL } from '../src/constants';

const PAYER = '0x' + '11'.repeat(20);
const INTENT = 'DNS_RECORD_LOOKUP_GENERAL';

const signalFor = (params: Record<string, string>) => {
  const payload = {
    wallet_address: PAYER,
    miner_slug: 'verireceipt',
    intent_id: INTENT,
    request: `[intent] ${INTENT} → ${JSON.stringify(params)}`,
    response: {},
    timestamp: '2026-12-06T15:00:00Z',
  };
  const hash = signalHashOf(payload);
  const f = (async (url: string) => {
    if (url === `${ENGINE_URL}/v1/signal/${hash}`) {
      return new Response(JSON.stringify({ signal_hash: hash, payload }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as never;
  return { hash, f };
};

const asked = { name: 'example.org', record_type: 'A' };

describe('verifyPurchase compares the signal request to the question asked', () => {
  it('passes the check when the signal names the same question', async () => {
    const { hash, f } = signalFor(asked);
    const out = await verifyPurchase(
      { payer: PAYER, minerSlug: 'verireceipt', signalHash: hash, valueField: 'has_record', engineResult: {}, intent: INTENT, params: asked },
      f,
    );
    const check = out.checks.find((c) => c.name === 'signal request params match the question');
    expect(check?.ok).toBe(true);
  });

  it('fails when the signal is for a different name, and the purchase is not verified', async () => {
    const { hash, f } = signalFor({ name: 'other.example', record_type: 'A' });
    const out = await verifyPurchase(
      { payer: PAYER, minerSlug: 'verireceipt', signalHash: hash, valueField: 'has_record', engineResult: {}, intent: INTENT, params: asked },
      f,
    );
    const check = out.checks.find((c) => c.name === 'signal request params match the question');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('other.example');
    expect(out.verified).toBe(false);
  });

  it('fails when the signal is for a different record type', async () => {
    const { hash, f } = signalFor({ name: 'example.org', record_type: 'TXT' });
    const out = await verifyPurchase(
      { payer: PAYER, minerSlug: 'verireceipt', signalHash: hash, valueField: 'has_record', engineResult: {}, intent: INTENT, params: asked },
      f,
    );
    expect(out.checks.find((c) => c.name === 'signal request params match the question')?.ok).toBe(false);
  });

  it('adds no check when the caller does not state the question, so the Desk ledger path keeps its eight', async () => {
    const { hash, f } = signalFor(asked);
    const out = await verifyPurchase(
      { payer: PAYER, minerSlug: 'verireceipt', signalHash: hash, valueField: 'has_record', engineResult: {}, intent: INTENT },
      f,
    );
    expect(out.checks.some((c) => c.name === 'signal request params match the question')).toBe(false);
  });
});
