// The exact-name read (2026-12-19). DeFiLlama resolves a bare protocol name itself; the resolver cannot, so its
// prefix fallback answered a COMPONENT's TVL as if it were the protocol's. Live on 2026-12-18: "Aster" returned
// aster-usdf at $122,062,827 while /tvl/aster, the protocol's own endpoint, returned $585,565,967 - a 4.8x
// understatement that nothing in the answer disclosed. These tests pin the fix and the disclosure.
//
// Every number here is the live reading captured on 2026-12-18 (api.llama.fi/tvl/aster = 585,565,967;
// /tvl/aster-usdf = 122,062,827; /tvl/curve-dex = 869,086,613; /tvl/aave-v3 = 12,462,425,213). Nothing invented.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  __awaitTvlBackgroundRefreshForTests,
  __awaitTvlProtocolFillForTests,
  __clearTvlCachesForTests,
  __clearTvlDiskCacheForTests,
  __seedTvlCachesForTests,
  __setTvlListsCacheDirForTests,
  __setTvlSeedEnabledForTests,
  __setTvlSeedPathForTests,
  handleTvl,
  sourceSlugForExactName,
} from '../src/handlers/tvl';

type Protocols = Parameters<typeof __seedTvlCachesForTests>[0];
type Chains = Parameters<typeof __seedTvlCachesForTests>[1];

const ASTER_TOTAL = 585565967;
const ASTER_USDF = 122062827;
const CURVE_DEX = 869086613;
const AAVE_V3 = 12462425213;

// The catalog as DeFiLlama actually held it: no bare "aster" slug at all, only components. This is the shape that
// made the substitution silent.
const PROTOCOLS = [
  { slug: 'aster-usdf', name: 'Aster USDF', tvl: ASTER_USDF, category: 'Stablecoin' },
  { slug: 'curve-dex', name: 'Curve DEX', tvl: CURVE_DEX, category: 'Dexes' },
  { slug: 'aave-v3', name: 'Aave V3', tvl: AAVE_V3, category: 'Lending' },
] as unknown as Protocols;
const CHAINS: Chains = [] as unknown as Chains;

function stub(): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request): Promise<Response> => {
    const u = String(url);
    urls.push(u);
    const m = /^https:\/\/api\.llama\.fi\/tvl\/([^/?]+)$/.exec(u);
    if (m === null) return new Response('not stubbed', { status: 500 });
    switch (decodeURIComponent(m[1])) {
      case 'aster':
        return new Response(String(ASTER_TOTAL), { status: 200 });
      case 'aster-usdf':
        return new Response(String(ASTER_USDF), { status: 200 });
      case 'curve':
        // The provider's own wording for an identifier it does not carry.
        return new Response('Protocol not found', { status: 404 });
      case 'curve-dex':
        return new Response(String(CURVE_DEX), { status: 200 });
      case 'aave-v3':
        return new Response(String(AAVE_V3), { status: 200 });
      default:
        return new Response('Protocol not found', { status: 404 });
    }
  }) as typeof fetch;
  return { fetchImpl, urls };
}

let prevDir: string | null = null;

beforeEach(async () => {
  await __awaitTvlBackgroundRefreshForTests();
  await __awaitTvlProtocolFillForTests();
  if (prevDir !== null) {
    rmSync(prevDir, { recursive: true, force: true });
    prevDir = null;
  }
  __clearTvlCachesForTests();
  prevDir = mkdtempSync(join(tmpdir(), 'tvl-exact-name-test-'));
  __setTvlListsCacheDirForTests(prevDir);
  await __clearTvlDiskCacheForTests();
  __setTvlSeedEnabledForTests(false);
  __setTvlSeedPathForTests(null);
  __seedTvlCachesForTests(PROTOCOLS, CHAINS);
});

afterEach(async () => {
  await __awaitTvlBackgroundRefreshForTests();
  await __awaitTvlProtocolFillForTests();
});

afterAll(() => {
  if (prevDir !== null) {
    rmSync(prevDir, { recursive: true, force: true });
    prevDir = null;
  }
});

describe('sourceSlugForExactName', () => {
  it.each([
    ['Aster', 'aster'],
    ['ASTER', 'aster'],
    ['Curve Finance', 'curve-finance'],
    ['Aave V3', 'aave-v3'],
    ['Compound', 'compound'],
  ])('turns the bare name %j into the source slug %j', (input, expected) => {
    expect(sourceSlugForExactName(input)).toBe(expected);
  });

  // Every input the refusal matrix already rejects must stay rejected here, so the read cannot become a way
  // around it: whitespace at the edge, doubled separators, quotes, paths, URLs, unicode, addresses, short strings.
  it.each([
    'aave v3 on ethereum',
    'compound on ethereum chain',
    '21.3069,-157.8583',
    '0xabc123def',
    'ab',
    '',
    '  ASTER  ',
    'Aave ',
    ' Aave',
    'Aave.',
    'Aave..V3',
    'Aave .',
    'aave -v3',
    "' OR '1'='1",
    "aave-v3'; DROP TABLE receipts; --",
    '../../etc/passwd',
    'https://evil.example/x',
    '${jndi:ldap://evil.example/x}',
    '<script>alert(1)</script>',
    'Sólana',
    '🚀',
  ])(
    'refuses to invent a slug for %j',
    (input) => {
      expect(sourceSlugForExactName(input)).toBeNull();
    },
  );
});

describe('a name the source resolves wins over the resolver\'s component match', () => {
  it('"Aster" answers the protocol total and says which slug answered', async () => {
    const { fetchImpl, urls } = stub();
    const out = (await handleTvl({ protocol: 'Aster' }, { fetchImpl })) as Record<string, unknown>;
    expect(out.tvl_usd).toBe(ASTER_TOTAL);
    expect(out.protocol_or_chain).toBe('aster');
    expect(out.data_status).toBe('exact_name_slug:aster');
    // The component's number is never served, and it is never even read: one upstream call, to the name asked.
    expect(out.tvl_usd).not.toBe(ASTER_USDF);
    expect(urls).toEqual(['https://api.llama.fi/tvl/aster']);
  });
});

describe('a name the source does not carry falls back and discloses the substitution', () => {
  it('"Curve" answers curve-dex and says the value is that slug\'s, not the protocol\'s', async () => {
    const { fetchImpl, urls } = stub();
    const out = (await handleTvl({ protocol: 'Curve' }, { fetchImpl })) as Record<string, unknown>;
    expect(out.tvl_usd).toBe(CURVE_DEX);
    expect(out.protocol_or_chain).toBe('curve-dex');
    // The disclosure the old behaviour lacked: the caller asked "Curve", the value is curve-dex's.
    expect(out.data_status).toBe('substituted_slug:curve-dex');
    // The source was asked for the caller's own name first, and refused it, before the fallback stood.
    expect(urls[0]).toBe('https://api.llama.fi/tvl/curve');
  });
});

describe('a name the lists already hold exactly is read once', () => {
  it('"Aave V3" makes one upstream call and claims no substitution', async () => {
    const { fetchImpl, urls } = stub();
    const out = (await handleTvl({ protocol: 'Aave V3' }, { fetchImpl })) as Record<string, unknown>;
    expect(out.tvl_usd).toBe(AAVE_V3);
    expect(out.protocol_or_chain).toBe('aave-v3');
    expect(out).not.toHaveProperty('data_status');
    // No probe on top of the reading: the exact-name read is the protocol path's own call here.
    expect(urls).toEqual(['https://api.llama.fi/tvl/aave-v3']);
  });
});
