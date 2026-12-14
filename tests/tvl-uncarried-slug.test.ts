import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = vi.hoisted(() => {
  const path = `/tmp/tvl-uncarried-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { closeStorage, initStorage } from '../src/core/storage';
import {
  __awaitTvlBackgroundRefreshForTests, __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests, __seedTvlCachesForTests,
  __setTvlListsCacheDirForTests, __setTvlSeedEnabledForTests,
  handleTvl,
} from '../src/handlers/tvl';

// The three Kamino protocols exactly as DeFiLlama's catalogue lists them (read 2026-12-14): the parent id
// parent#kamino-finance exists, no protocol endpoint is served for it, and no parent total is published.
const kamino = [
  { slug: 'kamino-lend', name: 'Kamino Lend', tvl: 899369862.1652646, parentProtocol: 'parent#kamino-finance', chains: [], chainTvls: {} },
  { slug: 'kamino-liquidity', name: 'Kamino Liquidity', tvl: 51957178.166250296, parentProtocol: 'parent#kamino-finance', chains: [], chainTvls: {} },
  { slug: 'kamino-institutional-yield', name: 'Kamino Institutional Yield', tvl: null, parentProtocol: 'parent#kamino-finance', chains: [], chainTvls: {} },
];
const chains: unknown[] = [];

let cacheDir: string;
beforeAll(async () => { await initStorage(); });
beforeEach(() => {
  __clearTvlCachesForTests();
  cacheDir = mkdtempSync(join(tmpdir(), 'tvl-uncarried-cache-'));
  __setTvlListsCacheDirForTests(cacheDir);
  __setTvlSeedEnabledForTests(false);
  __seedTvlCachesForTests(kamino as never, chains as never);
});
afterEach(async () => {
  await __awaitTvlBackgroundRefreshForTests();
  await __awaitTvlProtocolFillForTests();
  __clearTvlCachesForTests();
  __setTvlListsCacheDirForTests(null);
  __setTvlSeedEnabledForTests(true);
  rmSync(cacheDir, { recursive: true, force: true });
});
afterAll(async () => {
  await closeStorage();
  for (const suffix of ['', '-wal', '-shm']) rmSync(scratch + suffix, { force: true });
});

const calls: string[] = [];
/** DeFiLlama's own body for a slug it does not serve is the plain text "Protocol not found" (verified live
 *  2026-12-14 for /protocol/kamino-finance and /tvl/kamino-finance, both HTTP 400). */
function stub(status: number, opts: { tvlStatus?: number; listStatus?: number } = {}): typeof fetch {
  return async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/protocols') || url.includes('/v2/chains')) {
      return new Response('[]', { status: opts.listStatus ?? 200 });
    }
    const status_ = url.includes('/tvl/') ? (opts.tvlStatus ?? status) : status;
    const refused = status_ === 400 || status_ === 404 || status_ === 422;
    return new Response(refused ? 'Protocol not found' : '', { status: status_ });
  };
}

describe('a DeFiLlama slug it does not carry is answered, not turned into a 502', () => {
  it('answers from the catalogue with the children and claims no single total', async () => {
    calls.length = 0;
    const out = await handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(400) });
    expect(out.verdict).toBe('unverified');
    expect(out.confidence).toBe(0);
    expect(out.tvl_usd).toBeNull();
    expect(out.reason_code).toBe('PROTOCOL_ENDPOINT_NOT_SERVED');
    expect(out.measured).toBe(false);
    const matches = out.catalogue_matches as { slug: string; name: string }[];
    expect(matches.map((c) => c.slug)).toEqual(['kamino-institutional-yield', 'kamino-lend', 'kamino-liquidity']);
    // Names only: no figure is published for a catalogue number the receipt does not hash.
    expect(JSON.stringify(out)).not.toContain('899369862');
    expect(JSON.stringify(out)).not.toContain('51957178');
    expect(String(out.answer)).toContain('No TVL figure is claimed for kamino-finance');
    expect(String(out.reason)).toContain('HTTP 400');
    expect(String(out.reason)).toContain('kamino-lend, kamino-liquidity');
    expect(JSON.stringify(out)).not.toContain('DEFILLAMA_UNAVAILABLE');
  });

  it('keeps an access refusal an outage, not a missing name', async () => {
    calls.length = 0;
    await expect(handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(403) }))
      .rejects.toMatchObject({ status: 502, code: 'DEFILLAMA_UNAVAILABLE' });
    await expect(handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(401) }))
      .rejects.toMatchObject({ status: 502, code: 'DEFILLAMA_UNAVAILABLE' });
  });

  it('does not claim the catalogue lacks a slug it actually holds', async () => {
    // The catalogue carries this exact slug; the upstream refuses the read anyway. The sentence must say
    // what the catalogue holds rather than asserting an absence we never checked.
    __seedTvlCachesForTests([{ slug: 'aave-v3', name: 'Aave V3', tvl: 1000, chains: [], chainTvls: {} }] as never, [] as never);
    const out = await handleTvl({ protocol: 'aave-v3' }, { fetchImpl: stub(400) });
    expect(out.reason_code).toBe('PROTOCOL_NOT_CARRIED');
    expect(String(out.reason)).toContain('does list "aave-v3"');
    expect(String(out.reason)).not.toContain('lists nothing under that name');
  });


  it('does not call a total unpublished when the totals route was unavailable', async () => {
    // /tvl fails with an outage, then /protocol refuses the slug. The totals route could not be read, so
    // "DeFiLlama publishes no total" is not something this request can establish.
    const out = await handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(400, { tvlStatus: 503 }) });
    expect(String(out.reason)).toContain('no total was verified');
    expect(String(out.reason)).not.toContain('does not publish');
  });

  it('keeps a refused list endpoint an outage', async () => {
    // Cold cache: the lists read is the one that fails, and a refused list is an outage of that read.
    __clearTvlCachesForTests();
    // Any 502 is acceptable here: the point is that a refused list is an outage, never a missing-name answer.
    await expect(handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(400, { listStatus: 404 }) }))
      .rejects.toMatchObject({ status: 502 });
  });

  it('treats a 400 with no identifier wording as an outage, not a missing name', async () => {
    const gateway: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/protocols') || url.includes('/v2/chains')) return new Response('[]', { status: 200 });
      return new Response('<html>403 blocked by policy</html>', { status: 400 });
    };
    await expect(handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: gateway }))
      .rejects.toMatchObject({ status: 502, code: 'DEFILLAMA_UNAVAILABLE' });
  });
  it('keeps a genuine upstream outage a 502', async () => {
    calls.length = 0;
    await expect(handleTvl({ protocol: 'kamino-finance' }, { fetchImpl: stub(503) }))
      .rejects.toMatchObject({ status: 502, code: 'DEFILLAMA_UNAVAILABLE' });
  });
});
