// A caller that names no block, or says "latest", is asking the same question:
// what is the value at the head. It used to be a 400 INVALID_BLOCK, which the
// node counts as no answer at all. Offline only: every body is synthetic.
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
vi.mock('../src/core/storage',async original=>({...await original<typeof import('../src/core/storage')>(),saveReceipt:vi.fn(async()=>{})}));
import {handleOnchainMetric,resetMetricCallsForTests,setMetricExtrasForTests} from '../src/handlers/onchainMetric';
setMetricExtrasForTests({});
import {buildServer} from '../src/server';
import {saveReceipt} from '../src/core/storage';
const address='0x'+'0'.repeat(40),hash='0x'+'a'.repeat(64);
beforeEach(()=>{resetMetricCallsForTests();});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
/** Three primaries whose finalized heads are the values given, and which serve the
 * requested block back so a leg pinned at the derived head can agree. */
function stub(heads:string[],chainId='0x1'){const assigned=new Map<string,string>();let i=0;const f=vi.fn(async(u:unknown,o:any)=>{const q=JSON.parse(o.body);if(!assigned.has(String(u)))assigned.set(String(u),heads[i++%heads.length]);const head=assigned.get(String(u))!;const tag=q.params[0];const result=q.method==='eth_chainId'?chainId
 :q.method==='eth_getBlockByNumber'?{number:tag==='finalized'?head:tag,hash}
 :q.method==='eth_getBalance'?'0xde0b6b3a7640000':'0x3';return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));});vi.stubGlobal('fetch',f);return f;}
it('an address with no block answers at the finalized head, derived and named',async()=>{
 stub(['0x100','0x101','0x100']);
 const r=await handleOnchainMetric({address});
 expect(r.verdict).toBe('verified');expect(r.block).toBe('256');expect(r.block_source).toBe('derived_finalized_head');
 expect(r.balance_gwei).toBe(1e9);expect(r.tx_count).toBe(3);
 expect(String(r.answer)).toContain('finalized block 256');
 expect(String(r.answer)).toContain('the head this read derived because the request named no block');
});
it('the derived head is the lowest finalized number any source reports, so every source can still agree',async()=>{
 stub(['0x101','0x100','0x102']);
 const r=await handleOnchainMetric({address,block:'latest'});
 expect(r.block).toBe('256');expect(r.verdict).toBe('verified');
});
it.each(['latest','finalized','head','newest','',' '])('the block word %j resolves to the same derived head',async word=>{
 stub(['0x100','0x100','0x100']);
 const r=await handleOnchainMetric({address,block:word});
 expect(r.block).toBe('256');expect(r.block_source).toBe('derived_finalized_head');
});
it('an explicit block number still works and is not called derived',async()=>{
 stub(['0x100','0x100','0x100']);
 const r=await handleOnchainMetric({address,block:'100'});
 expect(r.block).toBe('100');expect(r.block_source).toBe('explicit');expect(r.verdict).toBe('verified');
 expect(String(r.answer)).not.toContain('derived');
});
it('a block ahead of the head names the head even when other sources fail differently',async()=>{
 // Live shape: one primary unreachable, two at head 0x100. A generic quorum
 // refusal would hide the real cause, which is that the block cannot exist yet.
 const seen=new Map<string,string>();let i=0;
 vi.stubGlobal('fetch',vi.fn(async(u:unknown,o:any)=>{const q=JSON.parse(o.body);
  if(!seen.has(String(u)))seen.set(String(u),['0x100','0x100','fail'][i++%3]);
  const kind=seen.get(String(u))!;
  if(kind==='fail')throw new TypeError('fetch failed');
  const tag=q.params[0];
  const result=q.method==='eth_chainId'?'0x1'
   :q.method==='eth_getBlockByNumber'?{number:tag==='finalized'?kind:tag,hash}
   :q.method==='eth_getBalance'?'0xde0b6b3a7640000':'0x3';
  return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));}));
 const r=await handleOnchainMetric({address,block:'5000'});
 expect(r.status).toBe('no_data');expect(r.reason_code).toBe('BLOCK_NOT_FINALIZED');expect(r.measured).toBe(false);
 expect(r.finalized_head).toBe('256');expect(r.balance_gwei).toBeNull();expect(r.tx_count).toBeNull();
 expect(String(r.answer)).toContain('ahead of the finalized head the sources reported (256)');
 expect(String(r.answer)).not.toContain('finalized block 5000');
 expect(String(r.answer)).not.toContain('0 of 5 sources answered');
});
it('a straddling head set names the highest head and does not deny the heads it reports',async()=>{
 // Two sources at 0x100, one at 0x200; the request is 384 (0x180), which only the
 // 0x200 source can serve. Providers lag at different heights, so this is an
 // ordinary shape, and the answer must not say no head was readable.
 stub(['0x100','0x200','0x100']);
 const r=await handleOnchainMetric({address,block:'384'});
 expect(r.reason_code).toBe('BLOCK_NOT_FINALIZED');expect(r.measured).toBe(false);
 expect(r.finalized_head).toBe('512');
 expect(String(r.answer)).toContain('the sources reported finalized heads up to 512, and fewer than two of them returned a block at 384');
 expect(String(r.answer)).not.toContain('no source returned a readable finalized head');
 expect(String(r.answer)).not.toContain('ahead of the finalized head');
});
it('one leg at exactly the head pins the no-agreement sentence, never the ahead-of one',async()=>{
 const seen=new Map<string,string>();let i=0;
 vi.stubGlobal('fetch',vi.fn(async(u:unknown,o:any)=>{const q=JSON.parse(o.body);
  if(!seen.has(String(u)))seen.set(String(u),i++===0?'0x100':'fail');
  const kind=seen.get(String(u))!;
  if(kind==='fail')throw new TypeError('fetch failed');
  const tag=q.params[0];
  const result=q.method==='eth_chainId'?'0x1'
   :q.method==='eth_getBlockByNumber'?{number:tag==='finalized'?kind:tag,hash}
   :q.method==='eth_getBalance'?'0xde0b6b3a7640000':'0x3';
  return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));}));
 const r=await handleOnchainMetric({address,block:'256'});
 expect(r.reason_code).toBe('METRIC_QUORUM_UNAVAILABLE');expect(r.measured).toBe(false);
 expect(String(r.answer)).toContain('No verified value was measured for this address at block 256 on ethereum:');
 expect(String(r.answer)).toContain('sources answered, so no two-source agreement was reached');
 expect(String(r.answer)).not.toContain('finalized block 256');
 expect(String(r.answer)).not.toContain('ahead of the finalized head');
});
it('a block exactly at the head is served, not called ahead of it',async()=>{
 // The refusal is for a block past the head, never at it: 0x100 = 256 is the head.
 stub(['0x100','0x100','0x100']);
 const r=await handleOnchainMetric({address,block:'256'});
 expect(r.reason_code).toBeUndefined();expect(r.verdict).toBe('verified');
 expect(r.block).toBe('256');expect(r.block_source).toBe('explicit');
 expect(String(r.answer)).not.toContain('ahead of the finalized head');
});

it('a block ahead of the finalized head answers 200 with no value claimed, never a 5xx',async()=>{
 stub(['0x100','0x100','0x100']);
 const r=await handleOnchainMetric({address,block:'5000'});
 expect(r.status).toBe('no_data');expect(r.reason_code).toBe('BLOCK_NOT_FINALIZED');expect(r.measured).toBe(false);
 expect(r.verdict).toBe('unverified');expect(r.confidence).toBe(0);
 expect(r.balance_gwei).toBeNull();expect(r.tx_count).toBeNull();expect(r.finalized_head).toBe('256');
 expect(String(r.answer)).toContain('ahead of the finalized head the sources reported (256)');
 expect(String(r.answer)).toContain('Unavailable is not zero');
});
it('no source at all answers 200 measured-nothing, and the head is never invented',async()=>{
 vi.stubGlobal('fetch',async()=>{throw Error('PRIVATE_FAILURE');});
 const r=await handleOnchainMetric({address});
 expect(r.status).toBe('no_data');expect(r.reason_code).toBe('HEAD_UNAVAILABLE');expect(r.measured).toBe(false);
 expect(r.block).toBeNull();expect(r.block_source).toBeNull();expect(r.balance_gwei).toBeNull();
 expect(String(r.answer)).toContain('no public RPC source returned a finalized head');
 expect(JSON.stringify(r)).not.toContain('PRIVATE_FAILURE');
});
it('a missing address answers with the names we accept for it',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const r=await handleOnchainMetric({});
 expect(r.reason_code).toBe('MISSING_PARAM');expect(r.missing_field).toBe('address');
 expect(r.accepted_names).toEqual(['address','wallet','addr','account']);expect(r.measured).toBe(false);
 expect(f).not.toHaveBeenCalled();
});
it('an unreadable address answers measured-nothing and never echoes what was sent',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const r=await handleOnchainMetric({address:'0xnot-an-address-1234'});
 expect(r.reason_code).toBe('UNUSABLE_PARAM');expect(r.unusable_field).toBe('address');expect(r.measured).toBe(false);
 expect(JSON.stringify(r)).not.toContain('not-an-address');
 expect(f).not.toHaveBeenCalled();
});
it.each([['wallet','0x'+'0'.repeat(40)],['addr','0x'+'0'.repeat(40)],['account','0x'+'0'.repeat(40)]])('the route accepts %s as the address name',async(name,value)=>{
 stub(['0x100','0x100','0x100']);
 const app=buildServer();try{const r=await app.inject({method:'GET',url:`/v1/onchain-metric?${name}=${value}&block=latest`});expect(r.statusCode).toBe(200);const b=r.json();expect(b.block).toBe('256');expect(b.balance_gwei).toBe(1e9);}finally{await app.close();}
});
it('the route accepts block_number and network as names',async()=>{
 stub(['0x100','0x100','0x100']);
 const app=buildServer();try{const r=await app.inject({method:'GET',url:`/v1/onchain-metric?address=${address}&block_number=100&network=ethereum`});expect(r.statusCode).toBe(200);const b=r.json();expect(b.block).toBe('100');expect(b.chain).toBe('ethereum');expect(b.verdict).toBe('verified');}finally{await app.close();}
});

it('a repeated parameter answers with its first value instead of refusing',async()=>{
 stub(['0x100','0x100','0x100']);
 const app=buildServer();try{
  const r=await app.inject({method:'GET',url:`/v1/onchain-metric?address=${address}&block=100&block=101`});
  expect(r.statusCode).toBe(200);expect(r.json().block).toBe('100');
  const named=await app.inject({method:'GET',url:`/v1/onchain-metric?wallet_address=${address}&blocknumber=100&metric_kind=balance&network=ethereum`});
  expect(named.statusCode).toBe(200);expect(named.json().block).toBe('100');expect(named.json().verdict).toBe('verified');
 }finally{await app.close();}
});

it('a derived read and an explicit read at the same block are separate cache entries',async()=>{
 stub(['0x100','0x100','0x100']);
 const derived=await handleOnchainMetric({address});
 expect(derived.block).toBe('256');expect(derived.block_source).toBe('derived_finalized_head');
 const explicit=await handleOnchainMetric({address,block:'256'});
 expect(explicit.served_from_cache).toBeUndefined();
 expect(explicit.block_source).toBe('explicit');
 expect(String(explicit.answer)).not.toContain('derived');
 const derivedAgain=await handleOnchainMetric({address});
 expect(derivedAgain.block_source).toBe('derived_finalized_head');
 expect(String(derivedAgain.answer)).toContain('derived');
});
it('evidence that cannot be stored answers measured-nothing, never a 5xx',async()=>{
 stub(['0x100','0x100','0x100']);
 vi.mocked(saveReceipt).mockRejectedValueOnce(Error('disk'));
 const r=await handleOnchainMetric({address,block:'100'});
 expect(r.reason_code).toBe('RECEIPT_PERSIST_FAILED');expect(r.status).toBe('unavailable');
 expect(r.measured).toBe(false);expect(r.balance_gwei).toBeNull();expect(r.tx_count).toBeNull();
 expect(r.verdict).toBe('unverified');expect(r.confidence).toBe(0);
 expect(String(r.answer)).toContain('could not be stored as evidence');
});

it('a derived read and an explicit read at the same block in flight keep their own provenance',async()=>{
 let release:(()=>void)|undefined;
 const gate=new Promise<void>(r=>{release=r as ()=>void;});
 const f=vi.fn(async(_u:unknown,o:any)=>{
  const q=JSON.parse(o.body);
  const tag=q.params[0];
  // Every block-body read for the pinned number waits, so both reads are in flight
  // at once: a sequential pair can never reach this defect.
  if(q.method==='eth_getBlockByNumber'&&tag!=='finalized')await gate;
  const result=q.method==='eth_chainId'?'0x1'
   :q.method==='eth_getBlockByNumber'?{number:tag==='finalized'?'0x100':tag,hash}
   :q.method==='eth_getBalance'?'0xde0b6b3a7640000':'0x3';
  return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));
 });
 vi.stubGlobal('fetch',f);
 const derivedP=handleOnchainMetric({address});
 await Promise.resolve();
 const explicitP=handleOnchainMetric({address,block:'256'});
 await Promise.resolve();
 release?.();
 const [derived,explicit]=await Promise.all([derivedP,explicitP]);
 expect(derived.block).toBe('256');expect(explicit.block).toBe('256');
 expect(derived.block_source).toBe('derived_finalized_head');
 expect(explicit.block_source).toBe('explicit');
 expect(String(explicit.answer)).not.toContain('derived');
 expect(String(derived.answer)).toContain('derived');
});
it('archive-state evidence that cannot be stored answers measured-nothing, never a 5xx',async()=>{
 vi.stubGlobal('fetch',async(_u:unknown,o:any)=>{
  const q=JSON.parse(o.body);
  if(q.method==='eth_getBalance')return new Response(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32000,message:'missing trie node'}}));
  const tag=q.params[0];
  const result=q.method==='eth_chainId'?'0x1':{number:tag==='finalized'?'0x100':tag,hash};
  return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));
 });
 vi.mocked(saveReceipt).mockRejectedValueOnce(Error('disk'));
 const r=await handleOnchainMetric({address,block:'100'});
 expect(r.reason_code).toBe('RECEIPT_PERSIST_FAILED');expect(r.status).toBe('unavailable');
 expect(r.measured).toBe(false);expect(r.balance_gwei).toBeNull();expect(r.verdict).toBe('unverified');
 expect(String(r.answer)).toContain('archive-state limitation');
});

it.each([['ETH','ethereum','0x1'],['mainnet','ethereum','0x1'],['matic','polygon','0x89'],['arb','arbitrum','0xa4b1'],['op','optimism','0xa'],['bnb-chain','bsc','0x38'],['avax','avalanche','0xa86a'],['xdai','gnosis','0x64']])('the chain name %s is measured as %s',async(name,chain,id)=>{
 stub(['0x100','0x100','0x100'],id);
 const r=await handleOnchainMetric({address,block:'100',chain:name});
 expect(r.chain).toBe(chain);expect(r.verdict).toBe('verified');expect(r.balance_gwei).toBe(1e9);
});
it('a chain we cannot measure answers the limitation, never a 400 and never another chain',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const r=await handleOnchainMetric({address,block:'100',chain:'solana'});
 expect(r.measured).toBe(false);expect(r.unusable_field).toBe('chain');
 expect(String(r.accepted_values)).toContain('ethereum');expect(String(r.accepted_values)).toContain('gnosis');
 expect(r.chain).toBeNull();expect(r.balance_gwei).toBeNull();
 expect(f).not.toHaveBeenCalled();
});
