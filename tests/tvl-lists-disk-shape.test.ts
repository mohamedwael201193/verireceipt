// A persisted snapshot from the old shape must not be served as fresh for up to 23 hours (2026-12-15).
//
// The live service proved it: after the 19:28Z deploy the process booted onto a file written by the previous code, so
// the answer carried a category and no 1d/7d change and no split, and the age-based refresh would not have replaced it
// until roughly 04:08Z. These tests drive the real disk path: a file on disk, an empty in-memory cache, one request.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const dir = mkdtempSync('/tmp/tvl-disk-shape-');
process.env.SQLITE_PATH = join(dir, 'r.sqlite');
delete process.env.DATABASE_URL;

import { closeStorage, initStorage } from '../src/core/storage';
import {
  __awaitTvlBackgroundRefreshForTests,
  __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests,
  __setTvlListsCacheDirForTests,
  __setTvlSeedEnabledForTests,
  handleTvl,
  stripProtocolEntries,
} from '../src/handlers/tvl';
import { COMPOUND_CHILDREN, COMPOUND_TOTAL } from './parent-split-fixtures';

const CHAINS = [{ name: 'Ethereum' }, { name: 'Arbitrum' }, { name: 'Base' }] as never[];
const SOURCE = 'https://api.llama.fi/protocols';
/** The persisted maps, built from the same real fixtures the derivation tests use, so this file tests the disk round
 *  trip and not the arithmetic (which tests/tvl-parent-split.test.ts pins separately). The bucket exclusion mirrors
 *  the handler's NON_CHAIN_TVL_METRIC rule. */
const NON_CHAIN = /(?:^|-)(?:borrowed|staking|pool2|vesting|offers|treasury|owntokens)$/i;
const FULL: [string, Record<string, number>][] = (COMPOUND_CHILDREN as unknown as { slug: string; chainTvls?: Record<string, number> }[])
  .map((c) => [c.slug, Object.fromEntries(Object.entries(c.chainTvls ?? {}).filter(([k, v]) => !NON_CHAIN.test(k) && typeof v === 'number' && v > 0))] as [string, Record<string, number>])
  .filter(([, m]) => Object.keys(m).length > 0);
const DOMINANT: [string, number][] = FULL.map(([slug, m]) => [slug, Math.max(...Object.values(m))]);

function writeDisk(version: 1 | 2, fetchedAt: number) {
  const data = stripProtocolEntries(COMPOUND_CHILDREN as never[]);
  const chainSplits = version === 2
    ? { version: 2, source: SOURCE, fetched_at: fetchedAt, values: DOMINANT, full: FULL }
    : { version: 1, source: SOURCE, fetched_at: fetchedAt, values: DOMINANT };
  writeFileSync(join(dir, 'tvl-protocols.json'), JSON.stringify({ fetched_at: fetchedAt, data, chain_splits: chainSplits }));
  writeFileSync(join(dir, 'tvl-chains.json'), JSON.stringify({ fetched_at: fetchedAt, data: CHAINS }));
}

function transport(calls: string[]) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.llama.fi/tvl/')) return new Response(String(COMPOUND_TOTAL));
    // The lists fetch would be a 9.9 MB body; a 503 keeps this test offline while still proving it was ATTEMPTED.
    return new Response('{}', { status: 503 });
  }) as typeof fetch;
}

beforeAll(async () => { await initStorage(); __setTvlListsCacheDirForTests(dir); __setTvlSeedEnabledForTests(false); });
beforeEach(() => { __clearTvlCachesForTests(); });
afterEach(async () => { await __awaitTvlBackgroundRefreshForTests(); await __awaitTvlProtocolFillForTests(); __clearTvlCachesForTests(); });
afterAll(async () => { __setTvlListsCacheDirForTests(null); await closeStorage(); });

describe('a current-shape snapshot on disk', () => {
  it('restores the full split map and answers the parent split with no lists fetch at all', async () => {
    writeDisk(2, Date.now() - 60_000);
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;
    expect(out.chain_tvl_usd).toBeCloseTo(911495869.2432203, 4);
    expect(String(out.answer)).toContain('sum of its 3 listed sub-protocols');
    // Current shape and well inside the refresh lead: nothing was fetched.
    expect(calls.filter((u) => u.includes('/protocols'))).toEqual([]);
  });
});

describe('an old-shape snapshot on disk', () => {
  it('serves what it holds, prints the absence line, and starts the background fetch instead of waiting 23 hours', async () => {
    writeDisk(1, Date.now() - 60_000);
    const calls: string[] = [];
    const out = (await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport(calls) })) as Record<string, unknown>;
    // What the old file can still answer: the total, verified.
    expect(out.tvl_usd).toBeCloseTo(COMPOUND_TOTAL, 4);
    // What it cannot: the split.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).toContain('The per-chain split is not available for this answer');
    // The answer did not wait for the fetch, but the fetch was started.
    await __awaitTvlBackgroundRefreshForTests();
    expect(calls.some((u) => u.includes('/protocols'))).toBe(true);
  });
});
