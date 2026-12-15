import { afterAll, beforeAll, describe, it, vi } from 'vitest';
const scratch = vi.hoisted(() => {
  const path = `/tmp/tmp-real-census-${process.pid}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
import { readFileSync } from 'node:fs';
import { closeStorage, initStorage } from '../src/core/storage';
import { __seedTvlCachesForTests, handleTvl } from '../src/handlers/tvl';

const PROTOCOLS = JSON.parse(readFileSync('/tmp/prot.json', 'utf8')) as never[];
const CHAINS = JSON.parse(readFileSync('/tmp/chains.json', 'utf8')) as never[];
const REAL: Record<string, number> = {
  'figure-markets-exchange': 146998793.66934544,
  'anemoy-capital': 20335943.088516302,
  morpho: 8446502210.3581705,
  'sky-lending': 4096928853.1321263,
  'compound-finance': 971442984.3465767,
  'vertex-perps': 49.99295883999999,
};
function transport(calls: string[]) {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    const m = /^https:\/\/api\.llama\.fi\/tvl\/(.+)$/.exec(u);
    if (m) {
      const v = REAL[decodeURIComponent(m[1])];
      if (v === undefined) return new Response('Protocol not found', { status: 400 });
      return new Response(String(v));
    }
    return new Response('not used by this path', { status: 503 });
  }) as typeof fetch;
}
beforeAll(async () => { await initStorage(); });
afterAll(async () => { await closeStorage(); const { rmSync } = await import('node:fs'); rmSync(scratch, { force: true }); });

describe('real-snapshot census print', () => {
  it('prints the answer for each scored ask on 6dcffac', async () => {
    __seedTvlCachesForTests(PROTOCOLS, CHAINS, Date.now() - 60_000);
    for (const slug of Object.keys(REAL)) {
      const calls: string[] = [];
      const out = await handleTvl({ protocol: slug }, { fetchImpl: transport(calls) });
      const o = out as unknown as Record<string, unknown>;
      console.log('\n=== ASK', slug, '===');
      console.log('  fields:', Object.keys(o).sort().join(','));
      console.log('  tvl_usd:', o.tvl_usd, ' chain_tvl_usd:', o.chain_tvl_usd, ' status:', o.status);
      console.log('  answer:', String(o.answer ?? o.sentence ?? '').slice(0, 1200));
      console.log('  upstream calls:', calls.join(' | '));
    }
  }, 120_000);
});
