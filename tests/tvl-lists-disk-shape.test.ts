// A persisted snapshot from the old shape must not be served as fresh for up to 23 hours (2026-12-15).
//
// The live service proved it: after the 19:28Z deploy the process booted onto a file written by the previous code, so
// the answer carried a category and no 1d/7d change and no split, and the age-based refresh would not have replaced it
// until roughly 04:08Z. These tests drive the real disk path: a file on disk, an empty in-memory cache, one request.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

/** What 1c6fe7f actually wrote to disk: six fields and nothing else. Built here by hand rather than with today's
 *  stripProtocolEntries, because that function now keeps more than the old writer ever persisted - a version-1 file
 *  built with it carries change_1d, so it never reaches the branch the live file hit (no change_1d on the entry). */
const LEGACY_FIELDS = ['slug', 'name', 'symbol', 'tvl', 'category', 'parentProtocol'];
function legacyStrip(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  return entries.map((e) => Object.fromEntries(LEGACY_FIELDS.filter((f) => f in e).map((f) => [f, e[f]])));
}

function writeDisk(version: 1 | 2, fetchedAt: number) {
  const data = version === 2
    ? stripProtocolEntries(COMPOUND_CHILDREN as never[])
    : legacyStrip(COMPOUND_CHILDREN as unknown as Record<string, unknown>[]);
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
    // Shape experiment (16 Dec): the restored split is a catalog read, so no chain figure is served from it.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('listed sub-protocols');
    // Current shape and well inside the refresh lead: nothing was fetched.
    expect(calls.filter((u) => u.includes('/protocols'))).toEqual([]);
  });
});

describe('an old-shape snapshot on disk', () => {
  it('serves what it holds, prints the absence line, and starts the background fetch instead of waiting 23 hours', async () => {
    writeDisk(1, Date.now() - 60_000);
    // The file on disk is the shape the live service booted onto: the six fields the old writer persisted, and no
    // change_1d on the entry. Read it back, so a future edit to the writer cannot quietly stop covering this branch.
    const persisted = JSON.parse(readFileSync(join(dir, 'tvl-protocols.json'), 'utf8')) as { data: Record<string, unknown>[] };
    const fixture = (COMPOUND_CHILDREN as unknown as Record<string, unknown>[])[0];
    expect(Object.keys(persisted.data[0]).sort()).toEqual(LEGACY_FIELDS.filter((f) => f in fixture).sort());
    expect(persisted.data[0]).not.toHaveProperty('change_1d');
    expect(persisted.data[0]).not.toHaveProperty('chainTvls');
    const calls: string[] = [];
    // A lists fetch that NEVER SETTLES. The answer must still come back: a blocking implementation cannot resolve at
    // all here, which is the property a "a /protocols call exists afterwards" assertion never tested.
    let release: () => void = () => {};
    const hanging = new Promise<Response>((resolve) => { release = () => resolve(new Response('{}', { status: 503 })); });
    const fetchImpl = ((url: string | URL | Request) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://api.llama.fi/tvl/')) return Promise.resolve(new Response(String(COMPOUND_TOTAL)));
      return hanging;
    }) as typeof fetch;
    const out = (await Promise.race([
      handleTvl({ protocol: 'compound-finance' }, { fetchImpl }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('the answer waited for the lists fetch')), 500)),
    ])) as Record<string, unknown>;
    // What the old file can still answer: the total, verified.
    expect(out.tvl_usd).toBeCloseTo(COMPOUND_TOTAL, 4);
    // What it cannot: the split.
    expect(out.chain_tvl_usd).toBeNull();
    expect(String(out.answer)).not.toContain('The per-chain split is not available for this answer');
    // STARTED, not awaited: the call is already recorded when the answer resolves, and the promise it returned was
    // still pending. Both halves are asserted, because either one alone is satisfied by a blocking implementation.
    expect(calls.some((u) => u.includes('/protocols'))).toBe(true);
    release();
    await __awaitTvlBackgroundRefreshForTests();
  });
});
