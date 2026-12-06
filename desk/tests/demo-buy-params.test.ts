// The visitor-facing demo says "Evidence verified" on the strength of the
// verify checks. A receipt for a different question is not evidence for this
// one, so buy() states the question it asked and verifyPurchase refuses a
// signal that names another. This test drives the real buy() through a stubbed
// node, so dropping that binding fails here rather than in a judge's browser.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signalHashOf } from '../src/verify';
import { ENGINE_URL, MINER_BASE_URL, NODE_URL, VERIRECEIPT_MINER_ID } from '../src/constants';
import { buy } from '../src/demoRuntime';

const live402 = readFileSync(join(__dirname, 'fixtures', 'challenge-774921.json'), 'utf8');
const key = generatePrivateKey();
const acct = privateKeyToAccount(key);
const payer = acct.address.toLowerCase();

const NAME = 'example.org';
const INTENT = 'DNS_RECORD_LOOKUP_GENERAL';
const RECEIPT_ID = 'rcpt_' + 'A'.repeat(26);
const RAW = Buffer.from(JSON.stringify({ Status: 0, Answer: [{ name: NAME, type: 1, data: '93.184.216.34' }] }));
const RAW_SHA = createHash('sha256').update(RAW).digest('hex');

/** A node whose signal names whatever params the test asks for. */
function node(params: Record<string, string> = { name: NAME, record_type: 'A' }) {
  const payload = {
    wallet_address: payer,
    miner_slug: 'verireceipt',
    intent_id: INTENT,
    request: `[intent] ${INTENT} → ${JSON.stringify(params)}`,
    response: {
      has_record: true,
      receipt: { receipt_id: RECEIPT_ID, raw_response_sha256: RAW_SHA, upstream_url: `https://dns.google/resolve?name=${NAME}&type=1`, intent: INTENT },
    },
    timestamp: '2026-12-06T15:00:00Z',
  };
  const hash = signalHashOf(payload);
  const receipt = Buffer.from(
    JSON.stringify({
      receipt_hash: '0x' + 'ab'.repeat(32),
      rail: 'escrow',
      payer,
      miner: VERIRECEIPT_MINER_ID,
      intent: INTENT,
      amount_uusdc: '10000',
      epoch_id: 131,
      settlement: 'epoch',
      chain: 'telegraph',
      timestamp: 1_796_561_452,
    }),
  ).toString('base64');

  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${NODE_URL}/v1/ledger/account/${payer}`) {
      return new Response(JSON.stringify({ available: '3000000', balance: '3000000', deposited: '3000000', unbilled: '0', charged: '0' }));
    }
    if (url === `${NODE_URL}/api/miners`) return new Response(JSON.stringify([{ id: VERIRECEIPT_MINER_ID, slug: 'verireceipt' }]));
    if (url === `${ENGINE_URL}/v1/ask/${VERIRECEIPT_MINER_ID}`) {
      if (!new Headers(init?.headers).get('X-PAYMENT')) return new Response(live402, { status: 402 });
      return new Response(JSON.stringify({ result: { has_record: true }, signal_hash: hash }), {
        status: 200,
        headers: { 'x-payment-response': receipt },
      });
    }
    if (url === `${ENGINE_URL}/v1/signal/${hash}`) return new Response(JSON.stringify({ signal_hash: hash, payload }), { status: 200 });
    if (url === `${MINER_BASE_URL}/receipts/${RECEIPT_ID}`) return new Response(JSON.stringify({ raw_response_sha256: RAW_SHA }), { status: 200 });
    if (url === `${MINER_BASE_URL}/receipts/${RECEIPT_ID}/raw`) return new Response(RAW, { status: 200 });
    return new Response('not found', { status: 404 });
  });
  return f as unknown as typeof fetch;
}

function configured(f: typeof fetch): void {
  vi.stubEnv('DEMO_PAYER_ADDRESS', acct.address);
  vi.stubEnv('DEMO_PAYER_PRIVATE_KEY', key);
  vi.stubGlobal('fetch', f);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('demo buy() binds the receipt to the question asked', () => {
  it('buys, verifies, and carries the params-match check for the question it sent', async () => {
    configured(node());
    const purchase = await buy({ name: NAME, record_type: 'A' });
    const check = purchase.checks.find((c) => c.name === 'signal request params match the question');
    expect(check).toBeDefined();
    expect(check?.ok).toBe(true);
    expect(purchase.verified).toBe(true);
    expect(purchase.evidence?.receipt_id).toBe(RECEIPT_ID);
  });

  it('does not verify when the node answers a different question than the one asked', async () => {
    configured(node({ name: 'other.example', record_type: 'A' }));
    const purchase = await buy({ name: NAME, record_type: 'A' });
    const check = purchase.checks.find((c) => c.name === 'signal request params match the question');
    expect(check?.ok).toBe(false);
    expect(purchase.verified).toBe(false);
    expect(purchase.ok).toBe(false);
    expect(purchase.reason).toMatch(/did not verify/);
  });
});
