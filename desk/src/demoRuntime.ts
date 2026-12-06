// Server-only bundle for the visitor-facing demo purchase.
//
// Nothing happens on import: no key is read, no client is built, no request is
// made. assertConfiguration() reads the demo key once per call and refuses a
// key that does not match its own address or that belongs to the miner/desk
// wallet. buy() performs exactly one flat-price escrow call for the DNS intent
// the route already validated, then verifies the purchase end to end through
// the same checks the Desk CLI uses.
import { privateKeyToAccount } from 'viem/accounts';
import { normalizePrivateKey } from './secrets.js';
import { escrowAskMiner, readLedgerAccount, type Payer } from './client.js';
import { verifyPurchase } from './verify.js';
import { MINER_BASE_URL, VERIRECEIPT_MINER_ID, VERIRECEIPT_ONCHAIN_MINER_IDS } from './constants.js';
import { DEMO, type DemoInput } from '../../src/demo/contracts.js';
import type { DemoPurchase, DemoRuntime } from '../../src/demo/runtimeTypes.js';

/** Payers that must never back the public demo: the miner and desk wallet. */
const EXISTING_PAYERS = new Set(['0xf76e6b0920e9332ff4410f6dd53f01722abc71a3']);

export function assertConfiguration(): { payer: string } {
  const address = (process.env.DEMO_PAYER_ADDRESS ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address)) throw new Error('Demo payer address required');
  if (EXISTING_PAYERS.has(address)) throw new Error('Demo payer must be separate from the miner and desk payer');
  const secret = process.env.DEMO_PAYER_PRIVATE_KEY;
  if (!secret) throw new Error('Demo payer key required');
  const account = privateKeyToAccount(normalizePrivateKey(secret));
  if (account.address.toLowerCase() !== address) throw new Error('Demo payer key does not match its address');
  return { payer: address };
}

function signer(address: string): Payer & { signed: () => boolean } {
  const account = privateKeyToAccount(normalizePrivateKey(process.env.DEMO_PAYER_PRIVATE_KEY ?? ''));
  if (account.address.toLowerCase() !== address) throw new Error('Demo payer key does not match its address');
  let signed = false;
  return {
    address,
    signMessage: async (message: string) => {
      signed = true;
      return account.signMessage({ message });
    },
    signed: () => signed,
  };
}

export async function buy(input: DemoInput): Promise<DemoPurchase> {
  const { payer } = assertConfiguration();
  const account = signer(payer);
  const maximum = DEMO.callUusdc;
  const failure = (reason: string, status: DemoPurchase['charge']['status'], receipt: Record<string, unknown> | null = null): DemoPurchase => ({
    ok: false,
    charge: { status, amount_uusdc: receipt ? String(receipt.amount_uusdc) : null, maximum_uusdc: maximum },
    receipt,
    answer: null,
    evidence: null,
    checks: [],
    verified: false,
    reason,
  });

  let available: string;
  try {
    available = (await readLedgerAccount(payer)).available;
  } catch (error) {
    return failure(`Could not read the demo wallet's escrow balance: ${(error as Error).message}. No purchase was attempted.`, 'not_signed');
  }
  if (!/^\d+$/.test(available) || BigInt(available) < BigInt(DEMO.minBalanceUusdc)) {
    return failure(`The demo wallet's escrow balance (${available} uUSDC) is below the operating floor of ${DEMO.minBalanceUusdc} uUSDC. No purchase was attempted.`, 'not_signed');
  }

  let paid;
  try {
    paid = await escrowAskMiner(
      VERIRECEIPT_MINER_ID,
      { intent: DEMO.intent, params: { name: input.name, record_type: input.record_type } },
      { address: account.address, signMessage: account.signMessage },
      {
        spentTodayUusdc: 0n,
        dailyCapUusdc: BigInt(DEMO.dailyUusdc),
        minerIds: [...VERIRECEIPT_ONCHAIN_MINER_IDS, VERIRECEIPT_MINER_ID],
        expectedSlug: 'verireceipt',
      },
    );
  } catch (error) {
    // A signed request that never came back is an uncertain charge, never a
    // free retry and never "nothing was charged".
    return failure(
      `The escrow call did not complete: ${(error as Error).message}`,
      account.signed() ? 'uncertain' : 'not_signed',
    );
  }

  const receipt = paid.receipt as unknown as Record<string, unknown>;
  if (paid.status !== 200) return failure(`The engine answered HTTP ${paid.status} after the payment.`, 'uncertain', receipt);
  if (String(receipt.intent) !== DEMO.intent || String(receipt.amount_uusdc) !== DEMO.callUusdc || String(receipt.payer).toLowerCase() !== payer) {
    return failure('The receipt does not bind this question, this payer and the flat price.', 'uncertain', receipt);
  }

  const body = paid.body as {
    result?: Record<string, unknown>;
    field_status?: Record<string, string>;
    signal_hash?: string;
  };
  const signalHash = String(body.signal_hash ?? '');
  if (!/^0x[0-9a-f]{64}$/.test(signalHash)) return failure('The paid reply carries no well-formed signal hash.', 'uncertain', receipt);

  const verified = await verifyPurchase({
    payer,
    minerSlug: 'verireceipt',
    signalHash,
    valueField: DEMO.valueField,
    engineResult: body.result ?? {},
    intent: DEMO.intent,
    params: { name: input.name, record_type: input.record_type },
    fieldStatus: body.field_status as never,
    minerBaseUrl: MINER_BASE_URL,
  });

  const miner = verified.minerReceipt;
  const evidence = miner
    ? {
        receipt_id: miner.receipt_id,
        raw_response_sha256: miner.raw_response_sha256,
        raw_bytes: verified.rawBytes,
        upstream_url: miner.upstream_url ?? null,
        audit_url: `${MINER_BASE_URL}/receipts/${miner.receipt_id}`,
        raw_url: `${MINER_BASE_URL}/receipts/${miner.receipt_id}/raw`,
      }
    : null;

  return {
    ok: verified.verified && evidence !== null,
    charge: { status: 'receipt', amount_uusdc: String(receipt.amount_uusdc), maximum_uusdc: maximum },
    receipt,
    answer: body.result ?? null,
    evidence,
    checks: verified.checks,
    verified: verified.verified,
    reason: verified.verified ? null : 'The purchase went through but the evidence did not verify; the checks below say which one failed.',
  };
}

export const runtime: DemoRuntime = { assertConfiguration, buy };
