// THE VETO WEIGHS THE SNAPSHOT'S AGE (2026-12-19). A 24 h cache TTL is a statement about when the cache expires, not
// a statement that a day-old list is evidence about today's market. Before this change a lists-derived per-chain split
// counted as authority for as long as the cache lived, and the answer never said how old it was.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const scratch = vi.hoisted(() => {
  const path = `/tmp/tvl-lists-age-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { closeStorage, initStorage } from '../src/core/storage';
import { __clearTvlCachesForTests, __seedTvlCachesForTests, handleTvl } from '../src/handlers/tvl';

const CHAINS = [{ name: 'Ethereum' }, { name: 'Arbitrum' }, { name: 'Base' }] as never[];
function entry(over: Record<string, unknown> = {}) {
  return {
    slug: 'compound-finance', name: 'Compound Finance', symbol: 'COMP',
    tvl: 984891071.4035865, category: 'Lending', change_1d: 1.2345, change_7d: -3.4,
    chainTvls: { Ethereum: 900000000, Arbitrum: 50000000, Base: 30000000 },
    ...over,
  } as never;
}
function transport(calls: string[], tvl = 984891071.4035865) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.llama.fi/tvl/')) return new Response(String(tvl));
    return new Response('not used by this path', { status: 503 });
  }) as typeof fetch;
}
const HOUR = 60 * 60 * 1000;

beforeAll(async () => { await initStorage(); });
beforeEach(() => { __clearTvlCachesForTests(); });
afterEach(() => { __clearTvlCachesForTests(); });
afterAll(async () => {
  await closeStorage();
  const { rmSync } = await import('node:fs');
  rmSync(scratch, { force: true });
});

describe('the answer discloses the snapshot age beside the snapshot time', () => {
  it('carries lists_age_seconds with lists_as_of, and the number is the snapshot age', async () => {
    const snapshot = Date.now() - 60_000;
    __seedTvlCachesForTests([entry()], CHAINS, snapshot);
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport([]) });
    expect(out.lists_as_of).toBe(new Date(snapshot).toISOString());
    expect(typeof out.lists_age_seconds).toBe('number');
    // Measured, not invented: the seeded snapshot is 60 s old, so the field is 60 s within a second of slack.
    expect(out.lists_age_seconds).toBeGreaterThanOrEqual(59);
    expect(out.lists_age_seconds).toBeLessThanOrEqual(120);
  });
});

describe('the veto weighs the snapshot age against its own cap, not the cache expiry', () => {
  it('serves a split from a young snapshot', async () => {
    __seedTvlCachesForTests([entry()], CHAINS, Date.now() - HOUR);
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport([]) });
    expect(out.chain_tvl_usd).toBe(900000000);
  });

  it('serves a split from a twenty-hour-old snapshot, which the withdrawn four-hour bound refused', async () => {
    // 20 h is inside the 24 h cache TTL, so the cache still serves; the split speaks because the cap is 26 h. The
    // four-hour bound this branch first carried would have dropped the split here for nineteen hours of every day.
    __seedTvlCachesForTests([entry()], CHAINS, Date.now() - 20 * HOUR);
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport([]) });
    expect(out.chain_tvl_usd).toBe(900000000);
    expect(out.tvl_usd).toBe(984891071.4035865);
  });

  it('serves a split from a snapshot just inside four hours', async () => {
    __seedTvlCachesForTests([entry()], CHAINS, Date.now() - 3.9 * HOUR);
    const out = await handleTvl({ protocol: 'compound-finance' }, { fetchImpl: transport([]) });
    expect(out.chain_tvl_usd).toBe(900000000);
  });
});
