import {afterEach,beforeEach,expect,it,vi} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {handleOnchainMetric,normalizeMetric,resetMetricCallsForTests,setMetricExtrasForTests} from '../src/handlers/onchainMetric';
// These cases model one fixed provider family, so the fallback tier stays off.
setMetricExtrasForTests({});
import {saveReceipt} from '../src/core/storage';
import {metricClass,refusalParamClass} from '../src/core/refusalClass';
import {recordRequestCompletion} from '../src/core/requestMetrics';
const address='0x'+'0'.repeat(40),hash='0x'+'a'.repeat(64);
// Same synthetic finalized-state RPC stub the isolated metric tests use: eth_getBalance 1 ETH, nonce 3, finalized block 0x100.
function stub(chainId='0x1'){const f=vi.fn(async(_u:unknown,o:any)=>{const q=JSON.parse(o.body);const result=q.method==='eth_chainId'?chainId:q.method==='eth_getBlockByNumber'?{number:q.params[0]==='finalized'?'0x100':'0x64',hash}:q.method==='eth_getBalance'?'0xde0b6b3a7640000':'0x3';return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result}));});vi.stubGlobal('fetch',f);return f;}
let info:string[];
beforeEach(()=>{resetMetricCallsForTests();vi.clearAllMocks();info=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{info.push(String(m));});});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
// A second identical question is served from the positive cache by design, so the
// cache disclosure (and its answer sentence) is outside this envelope comparison.
const strip=(o:any)=>{const c={...o};delete c.receipt;delete c.fetched_at;delete c.served_from_cache;delete c.cache_fetched_at;delete c.answer;return JSON.parse(JSON.stringify(c,(k,v)=>k==='receipt_id'||k==='fetched_at'||k==='checked_at'||k==='timestamp'?undefined:v));};
const BALANCE=['balance','native_balance','eth_balance','pol_balance','native_coin_balance','balance_of'];
const TX=['tx_count','transaction_count','nonce','tx_nonce','transactions','txcount'];
it.each([...BALANCE,...TX])('metric %s is served and matches the canonical metric envelope',async m=>{
 stub();const canon=BALANCE.includes(m)?'balance':'tx_count';
 const base=await handleOnchainMetric({address,block:'100',metric:canon});
 const r=await handleOnchainMetric({address,block:'100',metric:m});
 expect(strip(r)).toEqual(strip(base));expect(r.metric).toBe(canon);expect(r.balance_wei).toBe('1000000000000000000');expect(r.tx_count).toBe(3);
});
it.each(['Balance ','NONCE','  Native-Balance','TX COUNT','Transaction__Count','eth - balance','BALANCE_OF'])('%j is accepted',async m=>{
 stub();const r=await handleOnchainMetric({address,block:'100',metric:m});expect(r.tx_count).toBe(3);expect(r.balance_wei).toBe('1000000000000000000');
});
it.each(['token_balance','gas','received','','   ','balance;nonce','balances','erc20_balance','tx count x'])('%j still 400 INVALID_METRIC with no network call',async m=>{
 const f=stub();await expect(handleOnchainMetric({address,block:'100',metric:m})).rejects.toMatchObject({status:400,code:'INVALID_METRIC'});expect(f).not.toHaveBeenCalled();
});
it('normalizeMetric returns the canonical value only',()=>{
 expect(normalizeMetric(' Pol-Balance ')).toBe('balance');expect(normalizeMetric('TX_NONCE')).toBe('tx_count');expect(normalizeMetric('nope')).toBeNull();expect(normalizeMetric('__proto__')).toBeNull();expect(normalizeMetric('constructor')).toBeNull();
});
it('arbitrum with a numeric block still goes through the quorum with an alias metric',async()=>{
 const f=stub('0xa4b1');const r=await handleOnchainMetric({address,block:'100',chain:'arbitrum',metric:'native_balance'});
 expect(r.chain).toBe('arbitrum');expect(r.block).toBe('100');expect(r.block_hash).toBe(hash);expect(f.mock.calls.length).toBeGreaterThanOrEqual(2);
 const ev=JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1] as string);expect(ev.chain).toBe('arbitrum');
});
it('chain and block validation are unchanged for an alias metric',async()=>{
 const f=stub();
 await expect(handleOnchainMetric({address,block:'100',chain:'sepolia',metric:'nonce'})).rejects.toMatchObject({code:'UNSUPPORTED_CHAIN'});
 await expect(handleOnchainMetric({address,block:'latest',metric:'nonce'})).rejects.toMatchObject({code:'INVALID_BLOCK'});
 expect(f).not.toHaveBeenCalled();
});
it('the free-text query path is unchanged',async()=>{
 stub();const r=await handleOnchainMetric({query:`nonce of ${address} at block 100`});expect(r.tx_count).toBe(3);
});
it('metricClass labels',()=>{
 for(const [v,c] of [[undefined,'absent'],['balance','balance'],['tx_count','tx_count'],['Balance ','balance_alias'],['native_balance','balance_alias'],['nonce','tx_alias'],['NONCE','tx_alias'],['token_balance','other_balance_word'],['gas','other_text'],['','other_text']] as const)expect(metricClass(v)).toBe(c);
 expect(refusalParamClass('/v1/onchain-metric','INVALID_BLOCK',{chain:'arbitrum',metric:'nonce',block:'latest'})).toMatchObject({chain_class:'arbitrum',metric_class:'tx_alias',block_class:'tag_word'});
});
it('canary: a rejected metric value and alias values never appear in any log line',async()=>{
 stub();
 const secret='Token-Balance-Canary-7731';
 await expect(handleOnchainMetric({address,block:'100',metric:secret})).rejects.toMatchObject({code:'INVALID_METRIC'});
 recordRequestCompletion('/v1/onchain-metric',400,3,{query:{address,block:'100',metric:secret},errorCode:'INVALID_METRIC',rawErrorCode:'INVALID_METRIC'});
 recordRequestCompletion('/v1/onchain-metric',400,3,{query:{address,block:'latest',metric:'Native Balance '},errorCode:'INVALID_BLOCK',rawErrorCode:'INVALID_BLOCK'});
 const all=info.join('\n');for(const bad of ['Canary','7731','Token-Balance','Native Balance'])expect(all).not.toContain(bad);
 const r=info.map(l=>JSON.parse(l)).filter(o=>o.event==='refusal_param_class');
 expect(r.map(o=>o.metric_class)).toEqual(['other_balance_word','balance_alias']);
});
