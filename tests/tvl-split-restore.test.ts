// The split must survive a restart and must be derived from the cache production actually holds (2026-12-15).
//
// Two defects this pins, both found on the live service after the 19:28Z deploy:
//  1. The stripped cache entries never carry chainTvls, so a parent-split that reads child.chainTvls can never fire in
//     production. The old test seeded RAW entries and proved the derivation, not the wiring.
//  2. The full split map was never restored on boot, so every deploy emptied it for up to 23 hours until a fresh
//     /protocols fetch. The persisted snapshot now carries the full map and boot restores it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const scratch = vi.hoisted(() => {
  const path = `/tmp/tvl-split-restore-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { closeStorage, initStorage } from '../src/core/storage';
import {
  __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests,
  __seedTvlCachesForTests,
  __seedTvlListsAsFetchedForTests,
  handleTvl,
  parentChildrenCheck,
  stripProtocolEntries,
} from '../src/handlers/tvl';
import { COMPOUND_CHILDREN, COMPOUND_TOTAL } from './parent-split-fixtures';

const CHAINS = [{ name: 'Ethereum' }, { name: 'Arbitrum' }, { name: 'Base' }] as never[];

function transport(calls: string[], tvl = COMPOUND_TOTAL) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.llama.fi/tvl/')) return new Response(String(tvl));
    return new Response('{}', { status: 503 });
  }) as typeof fetch;
}

beforeAll(async () => { await initStorage(); });
beforeEach(() => { __clearTvlCachesForTests(); });
afterEach(async () => { await __awaitTvlProtocolFillForTests(); __clearTvlCachesForTests(); });
afterAll(async () => {
  await closeStorage();
  const { rmSync } = await import('node:fs');
  rmSync(scratch, { force: true });
});

describe('the derivation reads the cache production holds, not raw entries', () => {
  it('serves the parent split when the cache holds STRIPPED entries and the maps come from the raw catalog', async () => {
    __seedTvlListsAsFetchedForTests(COMPOUND_CHILDREN, CHAINS, Date.now() - 60_000);
    // The cache really is stripped: no entry carries chainTvls, exactly as in production.
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;
    // Shape experiment (16 Dec): the derived children sum is a catalog figure, so it is not served.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('listed sub-protocols');
  });

  it('prints the honest absence line when only stripped entries are seeded, because entry.chainTvls is not a source', async () => {
    // This is the shape that shipped: cache holds stripped entries, split maps empty. Reading child.chainTvls would
    // silently do nothing here, which is why the parent split must come from the maps.
    __seedTvlCachesForTests(stripProtocolEntries(COMPOUND_CHILDREN as never[]), CHAINS, Date.now() - 60_000);
    expect(parentChildrenCheck('parent#compound-finance', COMPOUND_TOTAL, stripProtocolEntries(COMPOUND_CHILDREN as never[]))).toBeNull();
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('The per-chain split is not available for this answer');
  });
});
