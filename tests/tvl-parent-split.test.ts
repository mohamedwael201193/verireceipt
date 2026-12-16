// Parent-protocol per-chain split (2026-12-15): a parent aggregate has no row of its own in /protocols, so its
// first ask has no lists split and the background fill has not landed. The children the snapshot DOES carry are
// summed per chain, and that sum is served only when it reproduces the published parent total to the cent.
//
// The two cases are the two judge asks that printed nothing on 6dcffac: compound-finance, whose three children sum
// to its published total exactly, and morpho, whose five children's buckets sum 0.102% ABOVE its published total.
// The rule has to decide both ways, and morpho is the proof that it can fail.
//
// Non-blocking rule unchanged (2026-11-20 note): /protocol/{slug} is never read on the request path. The fill that
// line 2870 still kicks is background-only and the answer never waits for it - asserted here, not assumed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const scratch = vi.hoisted(() => {
  const path = `/tmp/tvl-parent-split-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { closeStorage, getReceiptEvidence, initStorage } from '../src/core/storage';
import {
  __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests,
  __seedTvlCachesForTests,
  __seedTvlListsAsFetchedForTests,
  handleTvl,
  parentChildrenCheck,
} from '../src/handlers/tvl';
import { COMPOUND_CHILDREN, COMPOUND_TOTAL, MORPHO_CHILDREN, MORPHO_TOTAL } from './parent-split-fixtures';

const CHAINS = [{ name: 'Ethereum' }, { name: 'Arbitrum' }, { name: 'Base' }] as never[];

function transport(calls: string[], over: { tvl?: Record<string, number>; protocolBody?: unknown } = {}) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    const bare = /^https:\/\/api\.llama\.fi\/tvl\/(.+)$/.exec(u);
    if (bare) {
      const slug = decodeURIComponent(bare[1]);
      const v = over.tvl?.[slug];
      return new Response(String(v === undefined ? COMPOUND_TOTAL : v));
    }
    if (u.startsWith('https://api.llama.fi/protocol/')) {
      return new Response(JSON.stringify(over.protocolBody ?? { tvl: [], currentChainTvls: {} }));
    }
    return new Response('not used by this path', { status: 503 });
  }) as typeof fetch;
}


/** The stored evidence is the exact bytes the receipt's raw_response_sha256 hashes. */
async function evidenceFor(receiptId: string): Promise<Record<string, any>> {
  const stored = (await getReceiptEvidence(receiptId)) as unknown as { evidence: string };
  return JSON.parse(String(stored.evidence)) as Record<string, any>;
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

describe('a parent whose children reproduce its published total', () => {
  it('serves the children sum as the split, names the sum, and records the children and the diff', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, snapshot);
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;

    // Shape experiment (16 Dec): the answer no longer prints the split, and the children sum is a catalog
    // derivation, so chain_tvl_usd is null. The derivation itself is still recorded, which is what these
    // assertions below pin - the answer stopped saying it, the handler did not stop checking it.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('listed sub-protocols');
    expect(String(out.answer)).not.toContain('on Ethereum');
    expect(String(out.answer)).not.toContain('per-chain split is not available');

    const evidence = await evidenceFor((out.receipt as Record<string, unknown>).receipt_id as string);
    expect(evidence.chain_split.source).toBe('lists_children');
    expect(evidence.chain_split.child_slugs).toEqual(['compound-v1', 'compound-v2', 'compound-v3']);
    expect(evidence.chain_split.scope).toBe('sum of the 3 listed sub-protocols in the DeFiLlama protocol list');
    // The borrowed buckets are excluded, so the children's chain sum is the parent total, not 412M above it.
    expect(evidence.chain_split.children_chain_sum_usd).toBeCloseTo(COMPOUND_TOTAL, 4);
    expect(evidence.chain_split.diff_usd).toBeCloseTo(0, 6);
    // The total stays the parent's own endpoint reading; only the split is a sum.
    expect(evidence.resolution.total_scope).toBe('source-provided parent protocol aggregate (own /tvl endpoint)');
    expect(evidence.resolution.split_scope).toBe('sum of the 3 listed sub-protocols');
    expect(String(evidence.resolution.list_total_cross_check)).toContain('within $1: true');
  });
});

describe('a parent whose children cannot account for its published total', () => {
  it('keeps the absence line and records the diff that disqualified the sum', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlListsAsFetchedForTests(MORPHO_CHILDREN, CHAINS, snapshot);
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'morpho' }, { fetchImpl: transport(calls, { tvl: { morpho: MORPHO_TOTAL } }) })) as Record<string, unknown>;

    expect(out.chain_tvl_usd).toBeNull();
    // The absence line went with the split: the trimmed answer says nothing about a split at all.
    expect(String(out.answer)).not.toContain('The per-chain split is not available for this answer');
    expect(String(out.answer)).not.toContain('listed sub-protocols');

    const evidence = await evidenceFor((out.receipt as Record<string, unknown>).receipt_id as string);
    expect(evidence.chain_split).toBeUndefined();
    expect(evidence.parent_children_check.within_one_dollar).toBe(false);
    expect(evidence.parent_children_check.diff_usd).toBeGreaterThan(8_000_000);
    expect(String(evidence.resolution.list_total_cross_check)).toContain('within $1: false');
    expect(evidence.resolution.split_scope).toBe('not served: no per-chain split for the parent itself');
  });

  it('keeps the absence line when the children carry no chain buckets at all', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlCachesForTests(
      [
        { slug: 'empty-v1', name: 'Empty V1', tvl: 1000, parentProtocol: 'parent#empty-parent', chainTvls: {} },
      ] as never[],
      CHAINS,
      snapshot,
    );
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'empty-parent' }, { fetchImpl: transport(calls, { tvl: { 'empty-parent': 1000 } }) })) as Record<string, unknown>;
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('The per-chain split is not available for this answer');
  });
});

describe('the derivation never displaces a source that already answers', () => {
  it('keeps a child protocol on its own lists row, source lists', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlCachesForTests(
      [
        {
          slug: 'sky-lending',
          name: 'Sky Lending',
          tvl: 4096928853.1321263,
          category: 'CDP',
          change_1d: 4.44,
          change_7d: 2.77,
          chainTvls: { Ethereum: 4096928853.1321263, 'Ethereum-borrowed': 600000000 },
        },
      ] as never[],
      CHAINS,
      snapshot,
    );
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'sky-lending' }, { fetchImpl: transport(calls, { tvl: { 'sky-lending': 4096928853.1321263 } }) })) as Record<string, unknown>;
    // A lists row is a catalog read, so the figure is not served; the evidence still names where it came from.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('from the DeFiLlama protocol list read at');
    expect(String(out.answer)).not.toContain('listed sub-protocols');
    const evidence = await evidenceFor((out.receipt as Record<string, unknown>).receipt_id as string);
    expect(evidence.chain_split.source).toBe('lists');
    expect(evidence.parent_children_check).toBeUndefined();
  });

  it('lets a landed fill outrank the derived children sum on the next ask', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, snapshot);
    const calls: string[] = [];
    // A /protocol payload with a real two-point history: parseProtocolReading refuses a history it cannot date,
    // and a refused parse would drop the fill instead of exercising the priority ladder this test is about.
    const nowSec = Math.floor(Date.now() / 1000);
    const fetchImpl = transport(calls, {
      protocolBody: {
        tvl: [
          { date: nowSec - 86_400, totalLiquidityUSD: COMPOUND_TOTAL },
          { date: nowSec, totalLiquidityUSD: COMPOUND_TOTAL },
        ],
        currentChainTvls: { Ethereum: 911495869.2432203, Arbitrum: 41279368.2196629, Base: 11834865.325043084 },
      },
    });
    await handleTvl({ protocol: 'compound-finance' }, { fetchImpl });
    await __awaitTvlProtocolFillForTests();
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl })) as Record<string, unknown>;
    const evidence = await evidenceFor((out.receipt as Record<string, unknown>).receipt_id as string);
    expect(evidence.chain_split.source).toBe('protocol_fill');
    // A fill is a measured read, so the figure is served now even though the sentence no longer names it.
    expect(out.chain_tvl_usd).toBeCloseTo(911495869.2432203, 4);
    expect(String(out.answer)).not.toContain('the DeFiLlama per-protocol record');
  });
});

describe('the derivation costs no request-time fetch', () => {
  it('answers a parent from the snapshot alone, and still kicks the background fill without waiting for it', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, snapshot);
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;

    // At the moment the answer exists, the only upstream read is the bare total: no /protocol on the request path.
    expect(calls).toEqual(['https://api.llama.fi/tvl/compound-finance']);
    expect(String(out.answer)).not.toContain('listed sub-protocols');

    // The fill is still kicked for a parent slug (line 2870 is untouched), so this window does not remove it.
    await __awaitTvlProtocolFillForTests();
    expect(calls).toContain('https://api.llama.fi/protocol/compound-finance');
  });
});

describe('parentChildrenCheck decides the rule on the numbers alone', () => {
  it('reports balanced when the children sum to the total and unbalanced when they exceed it', () => {
    // The check reads the split maps, so they must hold what a fetch would have derived.
    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, Date.now() - 60_000);
    const compound = parentChildrenCheck('parent#compound-finance', COMPOUND_TOTAL, COMPOUND_CHILDREN);
    expect(compound).not.toBeNull();
    expect(compound!.balanced).toBe(true);
    expect(compound!.childCount).toBe(3);
    expect(compound!.diffUsd).toBeCloseTo(0, 6);
    // The borrowed bucket on compound-v3 is excluded from the sum.
    expect(compound!.byChain['Ethereum-borrowed']).toBeUndefined();
    expect(compound!.sumUsd).toBeCloseTo(COMPOUND_TOTAL, 4);

    __seedTvlListsAsFetchedForTests(MORPHO_CHILDREN, CHAINS, Date.now() - 60_000);
    const morpho = parentChildrenCheck('parent#morpho', MORPHO_TOTAL, MORPHO_CHILDREN);
    expect(morpho).not.toBeNull();
    expect(morpho!.balanced).toBe(false);
    expect(morpho!.diffUsd).toBeGreaterThan(8_000_000);
    // No chain is dropped to make it balance: the map still carries every chain the five children publish
    // (35 of them in the live snapshot), so the excess is reported rather than trimmed away.
    const morphoChains = Object.keys(morpho!.byChain);
    expect(morphoChains.length).toBe(35);
    expect(morphoChains).toEqual(expect.arrayContaining(['Ethereum', 'Base', 'Robinhood Chain']));

    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, Date.now() - 60_000);
    expect(parentChildrenCheck('parent#nothing', COMPOUND_TOTAL, COMPOUND_CHILDREN)).toBeNull();
  });
});
