// TVL answer shape (16 Dec experiment): the answer serves the measured value, the time it was read, the source
// and the receipt, and nothing that came from the protocol-list cache. The receipt still records the list read
// and a hash over the exact stripped entry, so what the handler looked at stays auditable.
//
// The non-blocking rule these tests pin is the 2026-11-20 note at the top of src/handlers/tvl.ts: a blocking
// GET /protocol/{slug} downloads up to 31 MB (aave-v3) and was measured 0/5 Aave V3 and 0/5 Lido at the 4.5 s
// cap in the judge's own replication, so the split comes from the background fill or the live-lists full split
// and NEVER from a request-time /protocol read. The transport below answers /protocol/{slug} with a 503 and the
// tests assert it is never called.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const scratch = vi.hoisted(() => {
  const path = `/tmp/tvl-lists-context-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { closeStorage, getReceiptEvidence, initStorage } from '../src/core/storage';
import { sha256Hex, stableStringify } from '../src/core/receipt';
import {
  __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests,
  __seedTvlCachesForTests,
  handleTvl,
  stripProtocolEntry,
} from '../src/handlers/tvl';

const CHAINS = [{ name: 'Ethereum' }, { name: 'Arbitrum' }, { name: 'Base' }, { name: 'Polygon' }] as never[];

/** A seeded lists entry in the stripped shape the handler reads, plus the raw chainTvls the split derives from. */
function entry(over: Record<string, unknown> = {}) {
  return {
    slug: 'compound-finance',
    name: 'Compound Finance',
    symbol: 'COMP',
    tvl: 984891071.4035865,
    category: 'Lending',
    change_1d: 1.2345,
    change_7d: -3.4,
    chainTvls: { Ethereum: 900000000, Arbitrum: 50000000, Base: 30000000, Polygon: 4891071 },
    ...over,
  } as never;
}

/** The transport answers the /tvl bare number and refuses everything else; /protocol must never be asked. */
function transport(calls: string[], tvl = 984891071.4035865) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.llama.fi/tvl/')) return new Response(String(tvl));
    return new Response('not used by this path', { status: 503 });
  }) as typeof fetch;
}

beforeAll(async () => {
  await initStorage();
});
beforeEach(() => {
  __clearTvlCachesForTests();
});
afterEach(async () => {
  await __awaitTvlProtocolFillForTests();
  __clearTvlCachesForTests();
});
afterAll(async () => {
  await closeStorage();
  const { rmSync } = await import('node:fs');
  rmSync(scratch, { force: true });
});

describe('the answer serves the measured value and nothing older than its own reading', () => {
  it('drops the catalog category, the 1d/7d change and the lists snapshot from the response and the sentence', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlCachesForTests([entry()], CHAINS, snapshot);
    const calls: string[] = [];
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) });

    // Shape experiment (16 Dec): these came from a protocol-list read that can be hours old, so the answer
    // no longer carries them at all.
    expect(out.category).toBeUndefined();
    expect(out.tvl_change_1d_pct).toBeUndefined();
    expect(out.tvl_change_7d_pct).toBeUndefined();
    // The list read's timestamp survives as metadata so the experiment can separate a shorter answer from a
    // dropped stale timestamp; the sentence still does not mention it.
    expect(out.lists_as_of).toBe(new Date(snapshot).toISOString());
    expect(String(out.answer)).not.toContain('classifies it as');
    expect(String(out.answer)).not.toContain('over 1 day');
    expect(String(out.answer)).not.toContain('read at');
    // What is served is the measured number, when it was read, and where from.
    expect(String(out.answer)).toMatch(
      /^Compound Finance has \$984,891,071 USD of total value locked \(TVL\) according to DefiLlama \(slug compound-finance\), read live at /,
    );
    expect(out.as_of).toBe(String((out as Record<string, unknown>).checked_at));
    expect(out.source).toBe('DeFiLlama API (https://api.llama.fi/tvl/compound-finance)');
    expect(out.tvl_usd).toBe(984891071.4035865);
  });

  it('serves no per-chain number it did not measure, so a protocol target has a null chain_tvl_usd', async () => {
    __seedTvlCachesForTests([entry()], CHAINS, Date.now());
    const calls: string[] = [];
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) });

    // The split used to fill this field from the protocol list. It is a catalog read, so it is gone.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('Of that,');
    expect(String(out.answer)).not.toContain('per-chain split');
    expect(calls.some((u) => u.startsWith('https://api.llama.fi/protocol/'))).toBe(false);
  });
});

describe('the receipt records the lists snapshot and a hash over the exact stripped entry used', () => {
  it('writes lists.url, lists.fetched_at and an entry hash that matches the stripped entry', async () => {
    const snapshot = Date.now() - 5_000;
    const seeded = entry();
    __seedTvlCachesForTests([seeded], CHAINS, snapshot);
    const calls: string[] = [];
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) });

    const receipt = out.receipt as Record<string, unknown>;
    const stored = await getReceiptEvidence(receipt.receipt_id as string);
    // The stored evidence is the exact bytes raw_response_sha256 hashes.
    const parsed = JSON.parse(String(stored.evidence)) as Record<string, unknown>;
    const lists = parsed.lists as Record<string, unknown>;
    expect(lists.url).toBe('https://api.llama.fi/protocols');
    expect(lists.fetched_at).toBe(new Date(snapshot).toISOString());
    expect(lists.category).toBe('Lending');
    expect(lists.change_1d).toBe(1.2345);
    expect(lists.change_7d).toBe(-3.4);
    // The hash is over the stripped entry, so a reader can re-derive it from the shape the cache holds.
    expect(lists.entry_sha256).toBe(
      sha256Hex(stableStringify(stripProtocolEntry(seeded as never))),
    );
    const split = parsed.chain_split as Record<string, unknown>;
    expect(split.source).toBe('lists');
    expect(split.fetched_at).toBe(new Date(snapshot).toISOString());
    expect(split.by_chain_usd).toMatchObject({ Ethereum: 900000000 });
  });

  it('the entry hash changes when the entry changes, so it pins the row and not the slug', async () => {
    const first = entry();
    __seedTvlCachesForTests([first], CHAINS, Date.now());
    const callsA: string[] = [];
    const a = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(callsA) });
    const rawA = await getReceiptEvidence((a.receipt as Record<string, unknown>).receipt_id as string);
    const evA = JSON.parse(String(rawA.evidence)) as Record<string, unknown>;

    __clearTvlCachesForTests();
    const second = entry({ change_7d: -9.99 });
    __seedTvlCachesForTests([second], CHAINS, Date.now());
    const callsB: string[] = [];
    const b = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(callsB) });
    const rawB = await getReceiptEvidence((b.receipt as Record<string, unknown>).receipt_id as string);
    const evB = JSON.parse(String(rawB.evidence)) as Record<string, unknown>;

    expect((evA.lists as Record<string, unknown>).entry_sha256).not.toBe(
      (evB.lists as Record<string, unknown>).entry_sha256,
    );
  });
});
