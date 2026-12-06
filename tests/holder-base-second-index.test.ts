import {it,expect,vi,afterEach} from 'vitest';
import {mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
process.env.SQLITE_PATH=mkdtempSync('/tmp/holder-base-2nd-')+'/r.sqlite';
import {handleTokenHolders,setTokenHoldersFetchForTests} from '../src/handlers/tokenHolders';
import {sha256Hex} from '../src/core/receipt';

// Captured from https://base.blockscout.com/api/v2/tokens/0x4200000000000000000000000000000000000006
// on 2026-12-06 (WETH on Base): the second holder index this chain has, in the Blockscout shape.
const BLOCKSCOUT_BASE_WETH = JSON.stringify({
  address_hash: '0x4200000000000000000000000000000000000006',
  decimals: '18',
  holders_count: '5334932',
  name: 'L2 Standard Bridged WETH (Base)',
  symbol: 'WETH',
  total_supply: '276912198851164672048567',
  type: 'ERC-20',
});
const baseGecko = () => JSON.parse(readFileSync(join(__dirname,'fixtures/holder-gecko/base-usdc.json'),'utf8'));
afterEach(()=>{setTokenHoldersFetchForTests(null);vi.useRealTimers();});

it('a gecko record with a null count is answered from the second base index, and the answer says why',async()=>{
  const geo=baseGecko();
  // The real shape gecko served for WETH on Base: a distribution, a fresh last_updated, count null.
  geo.data.attributes.holders.count=null;
  geo.data.id='base_0x4200000000000000000000000000000000000006';
  geo.data.attributes.address='0x4200000000000000000000000000000000000006';
  geo.data.attributes.symbol='WETH';
  const geoRaw=JSON.stringify(geo);
  vi.useFakeTimers();vi.setSystemTime(new Date(Date.parse(geo.data.attributes.holders.last_updated)+1000));
  setTokenHoldersFetchForTests(async(u:string)=>u.includes('blockscout')?BLOCKSCOUT_BASE_WETH:geoRaw);
  const out:any=await handleTokenHolders({chain:'base',token:'0x4200000000000000000000000000000000000006'});
  expect(out.holders_count).toBe(5334932);
  expect(out.token_symbol).toBe('WETH');
  expect(out.verdict).toBe('verified');
  expect(out.stale).toBe(false);
  expect(String(out.source)).toContain('Blockscout');
  expect(String(out.answer)).toContain('5334932');
  expect(String(out.answer)).toContain('GeckoTerminal published no holder count');
  expect((out.receipt as any).raw_response_sha256).toBe(sha256Hex(BLOCKSCOUT_BASE_WETH));
});

it('when the second base index also fails, the answer names both and claims no count',async()=>{
  const geo=baseGecko();
  geo.data.attributes.holders.count=null;
  const geoRaw=JSON.stringify(geo);
  vi.useFakeTimers();vi.setSystemTime(new Date(Date.parse(geo.data.attributes.holders.last_updated)+1000));
  setTokenHoldersFetchForTests(async(u:string)=>{
    if(u.includes('blockscout'))throw Object.assign(new Error('indexer down'),{status:503});
    return geoRaw;
  });
  const out:any=await handleTokenHolders({chain:'base',token:geo.data.attributes.address});
  expect(out.reason_code).toBe('HOLDER_COUNT_NOT_PUBLISHED');
  expect(out.holders_count).toBeNull();
  expect(out.measured).toBe(false);
  expect(out.verdict).toBe('unverified');
  expect(String(out.answer)).toContain('GeckoTerminal publishes no holder count');
  expect(String(out.answer)).toContain('Blockscout');
});

it('a chain with no second index answers the named limitation instead of a 5xx',async()=>{
  const geo=JSON.parse(readFileSync(join(__dirname,'fixtures/holder-gecko/bsc-usdt.json'),'utf8'));
  geo.data.attributes.holders.count=null;
  vi.useFakeTimers();vi.setSystemTime(new Date(Date.parse(geo.data.attributes.holders.last_updated)+1000));
  setTokenHoldersFetchForTests(async()=>JSON.stringify(geo));
  const out:any=await handleTokenHolders({chain:'bsc',token:geo.data.attributes.address});
  expect(out.reason_code).toBe('HOLDER_COUNT_NOT_PUBLISHED');
  expect(out.holders_count).toBeNull();
  expect(out.measured).toBe(false);
  expect(String(out.answer)).toContain('no holder count for it');
  expect(String(out.answer)).toContain('unknown, not zero');
});
