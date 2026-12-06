// A source observation is not a receipted answer until its evidence is stored. These pins hold that:
// the write is actually reached (a real Blockscout body that parses), a failed write withholds the
// count instead of serving it, a successful write serves it, and the failure never blames the source.
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {handleTokenHolders,setTokenHoldersFetchForTests,INTENT} from '../src/handlers/tokenHolders';
import {answerDiagnostics} from '../src/core/answerClass';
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
  // The prefix must not contradict the reason it is prefixed to: a count WAS read, then withheld.
  expect(String(out.answer)).not.toContain('No value was measured');
  expect(String(out.answer)).toMatch(/^No value is claimed: the holder count was read/);

  // Two-sided: the class is carried where an upstream actually failed, and absent where only our own
  // disk failed. The old single-sided toBeUndefined() passed even with the class mechanism deleted.
  expect(answerDiagnostics(INTENT,out).answerClass).toBeUndefined();
});

it('no holder answer labels our own budget as the indexer timing out',async()=>{
  setTokenHoldersFetchForTests(async()=>{throw Object.assign(new Error('budget'),{timeout:true});});
  const out:any=await handleTokenHolders({token:USDC,chain:'ethereum'});
  const cls=answerDiagnostics(INTENT,out).answerClass;
  expect(cls?.upstream_failure).not.toBe('timeout');
  expect(String(out.answer)).not.toMatch(/before a count was read/i);
});

it('the same call does carry an upstream class when the indexer is the thing that failed',async()=>{
  setTokenHoldersFetchForTests(async()=>{throw Error('reviewer simulated indexer transport failure');});
  const out:any=await handleTokenHolders({token:USDC,chain:'ethereum'});
  expect(out.reason_code).toBe('INDEXER_UNREACHABLE');
  expect(out.holders_count).toBeNull();
  const cls=answerDiagnostics(INTENT,out).answerClass;
  expect(cls).toBeTruthy();
  // The class names the indexer the prose names, so a reader comparing the two sees one source.
  expect(cls).toMatchObject({upstream_name:'blockscout',upstream_failure:'unreachable',token_class:'address'});
  expect(String(out.answer)).toMatch(/Blockscout/);
  // It is diagnostics only: it never rides on the served envelope.
  expect(out).not.toHaveProperty('answer_class');
  expect(JSON.stringify(out)).not.toContain('answer_class');
});
