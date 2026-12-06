// Visitor-facing demo purchase contract.
//
// One question: does a DNS name have a record of one declared type? One flat
// price: 10,000 micro test-USDC, the protocol minimum. One rail: escrow on
// Ethereum Sepolia. No visitor input can name a miner, price, network,
// endpoint, recipient or signing message; the only inputs are the name and
// the record type.
//
// The caps below are sized to the demo wallet, not to a wish: a per-request
// ceiling equal to one flat call, a per-visitor daily count and a global
// daily amount that the store enforces before anything is signed.

import { createHash } from 'node:crypto';

export const DEMO = Object.freeze({
  network: 'eip155:11155111',
  intent: 'DNS_RECORD_LOOKUP_GENERAL',
  endpoint: '/v1/dns',
  valueField: 'has_record',
  /** One flat call at the protocol minimum; the client refuses to sign more. */
  callUusdc: '10000',
  /** Global UTC-day ceiling, in micro test-USDC (2.00 USDC = 200 calls). */
  dailyUusdc: '2000000',
  /** Per visitor (client address) UTC-day count. */
  perIpDaily: 3,
  /** Refuse to sign when the demo wallet's escrow balance is below this. */
  minBalanceUusdc: '200000',
  maxInFlight: 1,
  maxQueued: 4,
  queueWaitMs: 45000,
  retentionHours: 720,
  recordTypes: Object.freeze(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SOA', 'CAA', 'SRV', 'PTR'] as const),
});

export type DemoRecordType = (typeof DEMO.recordTypes)[number];
export interface DemoInput {
  name: string;
  record_type: DemoRecordType;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^[a-z]{2,63}$/;
const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * Validate the only two fields a visitor may send. Anything that is not a
 * canonical hostname in a record type the miner declares is refused here,
 * before a slot is reserved or a key is read.
 */
export function demoInput(value: unknown): DemoInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Send a name and a record type.');
  const p = value as Record<string, unknown>;
  if (Object.keys(p).sort().join(',') !== 'name,record_type') throw new Error('Send exactly a name and a record type.');
  if (typeof p.name !== 'string' || typeof p.record_type !== 'string') throw new Error('Send a name and a record type.');
  const name = p.name.trim().toLowerCase().replace(/\.$/, '');
  if (name.length < 3 || name.length > 253) throw new Error('Use a DNS name between 3 and 253 characters.');
  if (!/^[a-z0-9.-]+$/.test(name)) throw new Error('Use letters, digits, dots and hyphens only.');
  if (name.includes('..') || name.startsWith('.')) throw new Error('Use a DNS name without empty labels.');
  const labels = name.split('.');
  if (labels.length < 2) throw new Error('Use a full name, such as example.org.');
  if (!labels.every((label) => LABEL.test(label))) throw new Error('Each label must start and end with a letter or digit and be at most 63 characters.');
  if (!TLD.test(labels[labels.length - 1])) throw new Error('The last label must be a letters-only top-level domain.');
  if (IPV4.test(name)) throw new Error('Use a DNS name, not an IP address.');
  const record_type = p.record_type.trim().toUpperCase();
  if (!(DEMO.recordTypes as readonly string[]).includes(record_type)) throw new Error(`Record type must be one of ${DEMO.recordTypes.join(', ')}.`);
  return { name, record_type: record_type as DemoRecordType };
}

/**
 * Rate-limit key for one client address. Salted with the demo payer so the
 * stored value cannot be matched against a public hash of the address.
 */
export const clientKey = (address: string, salt: string): string =>
  createHash('sha256').update(`${salt}\n${address}`).digest('hex');
