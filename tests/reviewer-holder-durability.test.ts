// A source observation is not a receipted answer until its evidence is stored. These pins hold that:
// the write is actually reached (a real Blockscout body that parses), a failed write withholds the
// count instead of serving it, a successful write serves it, and the failure never blames the source.
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {handleTokenHolders,setTokenHoldersFetchForTests} from '../src/handlers/tokenHolders';
import {saveReceipt} from '../src/core/storage';
const body=readFileSync(join(__dirname,'fixtures/holder-blockscout/ethereum-usdc.json'),'utf8');
const USDC='0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const mock=vi.mocked(saveReceipt);
beforeEach(()=>{mock.mockReset();mock.mockImplementation(async()=>{});setTokenHoldersFetchForTests(async()=>body);});
afterEach(()=>setTokenHoldersFetchForTests(null));

it('the real body reaches the write and a successful write serves the measured count',async()=>{
  const out:any=await handleTokenHolders({token:USDC,chain:'ethereum'});
  expect(mock).toHaveBeenCalledTimes(1);
  expect(out.holders_count).toBe(9629412);
  expect(out.verdict).toBe('verified');
  expect(out.receipt).toBeTruthy();
});

it('must not serve a verified answer after persistence fails',async()=>{
  mock.mockImplementation(async()=>{throw Error('reviewer simulated persistence failure');});
  const out:any=await handleTokenHolders({token:USDC,chain:'ethereum'});
  expect(mock).toHaveBeenCalledTimes(1);
  expect(out.reason_code).toBe('RECEIPT_PERSIST_FAILED');
  expect(out.measured).toBe(false);
  expect(out.holders_count).toBeNull();
  expect(out.receipt_stored).toBe(false);
  expect(out.verdict).not.toBe('verified');
});

it('a persistence failure never blames the source and carries no upstream class',async()=>{
  mock.mockImplementation(async()=>{throw Error('reviewer simulated persistence failure');});
  const out:any=await handleTokenHolders({token:USDC,chain:'ethereum'});
  const prose=String(out.answer)+' '+String(out.reason);
  expect(prose).not.toMatch(/blockscout/i);
  expect(prose).not.toMatch(/geckoterminal/i);
  expect(prose).not.toMatch(/indexer could not be read/i);
  expect(prose).toContain('could not be stored');
  expect(out.answer_class).toBeUndefined();
});
