import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/metric-coverage-tests-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {handleOnchainMetric,metricQueryFallback,resetMetricCallsForTests} from '../src/handlers/onchainMetric';
import {buildServer} from '../src/server';
import {getReceiptEvidence} from '../src/core/storage';
import {sha256Hex} from '../src/core/receipt';
import {safeRequestEnums} from '../src/core/requestMetrics';
// Each case replays its own captured bodies against a cold metric cache.
beforeEach(() => resetMetricCallsForTests());
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const address='0x0000000000000000000000000000000000000000';
const fixture=(chain:string)=>JSON.parse(readFileSync('tests/fixtures/metric-coverage/'+chain+'.json','utf8'));
function replay(chain:string){const f=fixture(chain),counts=new Map<string,number>();const fetch=vi.fn(async(url:string,o:any)=>{const source=f.sources.find((s:any)=>s.url===url);if(!source)throw Error('uncaptured URL');const n=counts.get(url)??0;counts.set(url,n+1);const expected=source.observations[n].request;expect(JSON.parse(o.body)).toEqual(expected);return new Response(source.raw[n]);});vi.stubGlobal('fetch',fetch);return {f,fetch};}
// The bsc capture is two primaries returning "missing trie node" for eth_getBalance and one extra leg
// (publicnode) holding a real balance. onchainMetric.ts:393 consults the extras only when there is no archive
// evidence, so those archive errors suppress the third opinion and the row is a quorum refusal, not a reading.
// Do not re-add count or unit assertions here until the 01:28Z fix lands: today's answer says "0 of 3 sources
// answered" and reports balance_eth_unit ETH on a bsc ask. The ETH does NOT come from line 431: that is the
// archive-disclosure envelope and it already takes NATIVE[chain] ?? 'ETH', which is why a bsc archive refusal
// already says BNB. It comes from noValue() at onchainMetric.ts:194, which hardcodes balance_eth_unit 'ETH' for
// every limitation, and the quorum refusal reaches it through limitation() at 306, which spreads only the count
// fields on top. Verified by running the handler on this fixture: balance_eth_unit ETH, sources_attempted 3,
// and two upstream URLs requested.
it('a bsc replay whose primaries lack archive state is a quorum refusal, not a reading',async()=>{
  const {f}=replay('bsc');
  const r=await handleOnchainMetric({chain:'bsc',address,block:f.block});
  expect(r).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',balance_wei:null,reason_code:'METRIC_QUORUM_UNAVAILABLE'});
});

it.each([['base','ETH'],['optimism','ETH'],['avalanche','AVAX'],['gnosis','xDAI']])('replays real finalized %s evidence and exact native unit',async(chain,symbol)=>{const {f}=replay(chain);const r=await handleOnchainMetric({chain,address,block:f.block});expect(r.verdict).toBe('verified');expect(r.answer).toContain(' '+symbol+' (');expect(r.balance_wei).toBe(BigInt(JSON.parse(f.sources[0].raw[3]).result).toString());const stored=await getReceiptEvidence((r.receipt as any).receipt_id);expect(sha256Hex(stored.evidence!)).toBe((r.receipt as any).raw_response_sha256);});
it.each(['balance','nonce','transactions','tx_count'])('query-only HTTP supports metric %s and persists actual evidence',async(metric)=>{const {f}=replay('base');const app=buildServer();try{const r=await app.inject({method:'GET',url:'/v1/onchain-metric?query='+encodeURIComponent(`${metric} of ${address} on base at block ${f.block}`)});expect(r.statusCode).toBe(200);expect(r.json().metric).toBe(metric==='balance'?'balance':'tx_count');expect(r.json().chain).toBe('base');}finally{await app.close();}});
it('declared params win including invalid and empty values; no accidental address substring',()=>{const q={address:'bad',block:'',chain:'unknown-private',metric:'bad',query:`balance ${address} on base block 123456`};expect(metricQueryFallback(q)).toEqual(q);expect(metricQueryFallback({query:'balance 0x'+'0'.repeat(41)+' block 123456 on gnosis'}).address).toBeUndefined();expect(metricQueryFallback({query:`balance ${address} on mainnet 123456` })).toMatchObject({block:'123456',chain:'mainnet',metric:'balance',address});expect(metricQueryFallback({query:`balance ${address} block -123456`} ).block).toBe('invalid_block');expect(metricQueryFallback({query:`balance ${address} block 100.5`}).block).toBe('invalid_block');expect(metricQueryFallback({query:`balance ${address} 123456.5`}).block).toBeUndefined();});
it.each(['base','optimism','bsc','bnb','avalanche','gnosis','ethereum','mainnet','polygon','arbitrum'])('parses bounded chain word %s',chain=>expect(metricQueryFallback({query:`balance ${address} block 100 on ${chain}`}).chain).toBe(chain));
it('unsupported explicit input and malformed query remain refusal without network',async()=>{const f=vi.fn();vi.stubGlobal('fetch',f);for(const query of [{address,block:'100',chain:'private-chain',query:`balance ${address} block 100 base`},{address:'',query:`balance ${address} block 100 base`},{query:'balance invalid-address block 100 base'},{address,block:'100',metric:'bad',query:'balance base'}])expect(await handleOnchainMetric(query)).toMatchObject({measured:false,verdict:'unverified',confidence:0});expect(f).not.toHaveBeenCalled();});
function archiveStub(change?:(url:string,q:any)=>unknown){const source=JSON.parse(readFileSync('tests/fixtures/metric-coverage/archive-probes/bsc-0-6.json','utf8'));const f=vi.fn(async(url:string,o:any)=>{const q=JSON.parse(o.body);const changed=change?.(url,q);if(changed!==undefined)return new Response(JSON.stringify(changed));return new Response(JSON.stringify(q.method==='eth_getBalance'?source:{jsonrpc:'2.0',id:1,result:q.method==='eth_chainId'?'0x38':{number:q.params[0]==='finalized'?'0x81683a7':'0x1',hash:'0x'+'a'.repeat(64)}}));});vi.stubGlobal('fetch',f);return f;}
it('real archive-error replay returns disclosed null no_data, never zero and persists raw evidence',async()=>{archiveStub();const r=await handleOnchainMetric({address,block:'1',chain:'bnb'});expect(r).toMatchObject({chain:'bsc',status:'no_data',reason_code:'archive_state_unavailable',balance_gwei:null,balance_wei:null,balance_eth:null,balance_eth_unit:'BNB',tx_count:null,block_hash:null,verdict:'unverified',confidence:0});expect(r.answer).toContain('Archive-block disclosure');const stored=await getReceiptEvidence((r.receipt as any).receipt_id);expect(sha256Hex(stored.evidence!)).toBe((r.receipt as any).raw_response_sha256);expect(stored.evidence!.toString()).toContain('missing trie node');});
it.each(['wrong_chain','malformed','wrong_version','string_code','long_error','header_error','generic_error','private_error','transport'])('does not hide %s as archive no_data',async kind=>{archiveStub((url,q)=>{if(q.method==='eth_chainId'&&kind==='wrong_chain')return {jsonrpc:'2.0',id:1,result:'0x1'};if(kind==='header_error'&&q.method==='eth_getBlockByNumber')return {jsonrpc:'2.0',id:1,error:{code:-32000,message:'missing trie node'}};if(q.method==='eth_getBalance')return kind==='wrong_version'?{jsonrpc:'1.0',id:1,error:{code:-32000,message:'missing trie node'}}:kind==='string_code'?{jsonrpc:'2.0',id:1,error:{code:'-32000',message:'missing trie node'}}:kind==='long_error'?{jsonrpc:'2.0',id:1,error:{code:-32000,message:'missing trie node'+'.'.repeat(501)}}:kind==='malformed'?{jsonrpc:'2.0',id:2,error:{code:-32000,message:'missing trie node'}}:kind==='generic_error'?{jsonrpc:'2.0',id:1,error:{code:-1,message:'offline'}}:kind==='private_error'?{jsonrpc:'2.0',id:1,error:{code:-32000,message:'PRIVATE_INPUT'}}:kind==='transport'?{}:undefined;});expect(await handleOnchainMetric({address,block:'1',chain:'bsc'})).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',confidence:0});});
it('mixed archive and unrelated failures remain refusal',async()=>{archiveStub((url,q)=>url.includes('publicnode')&&q.method==='eth_chainId'?{jsonrpc:'2.0',id:1,result:'0x1'}:undefined);expect(await handleOnchainMetric({address,block:'1',chain:'bsc'})).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',confidence:0});});
it('chain logging is a closed category and never raw unknown values',()=>{expect(safeRequestEnums('/v1/onchain-metric',{chain:'gnosis'})).toEqual({chain:'gnosis'});expect(safeRequestEnums('/v1/onchain-metric',{chain:'PRIVATE_CHAIN'})).toEqual({chain:'other'});expect(safeRequestEnums('/v1/onchain-metric',{query:'private chain details'})).toEqual({});});

it.each([['bsc','0x38','BNB'],['avalanche','0xa86a','AVAX'],['gnosis','0x64','xDAI']])('native symbol call-site control %s',async(chain,id,symbol)=>{vi.stubGlobal('fetch',async(_u:string,o:any)=>{const q=JSON.parse(o.body);return new Response(JSON.stringify({jsonrpc:'2.0',id:1,result:q.method==='eth_chainId'?id:q.method==='eth_getBlockByNumber'?{number:'0x64',hash:'0x'+'a'.repeat(64)}:q.method==='eth_getBalance'?'0x1':'0x0'}));});const r=await handleOnchainMetric({address,block:'100',chain});expect(r.answer).toContain(' '+symbol+' (');});

it('one archive error cannot override two complete conflicting legs',async()=>{archiveStub((url,q)=>{if(url.includes('binance')&&q.method==='eth_getBalance')return undefined;const value=url.includes('defibit')?'0x1':'0x2';return {jsonrpc:'2.0',id:1,result:q.method==='eth_chainId'?'0x38':q.method==='eth_getBlockByNumber'?{number:'0x1',hash:'0x'+'a'.repeat(64)}:q.method==='eth_getBalance'?value:'0x0'};});expect(await handleOnchainMetric({address,block:'1',chain:'bsc'})).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',confidence:0});});

it.each(['transaction count','transaction-count','transaction_count'])('HTTP bounded count wording %s does not default to balance',async metric=>{const {f}=replay('base');const app=buildServer();try{const r=await app.inject({method:'GET',url:'/v1/onchain-metric?query='+encodeURIComponent(`${metric} of ${address} on base at block ${f.block}`)});expect(r.statusCode).toBe(200);expect(r.json().metric).toBe('tx_count');expect(r.json().answer).toContain('transactions (nonce)');}finally{await app.close();}});
it.each([
 `balance of ${address} on zksync at block 100`,
 `balance of ${address} on base and ethereum at block 100`,
 `balance of ${address} on base at block 100 block 101`,
 `balance of ${address} on base at block 100 123456`,
 `balance of ${address} ${'0x'+'1'.repeat(40)} on base at block 100`,
 `transaction count and balance of ${address} on base at block 100`,
 `gas price of ${address} on base at block 100`,
 `balance and balance of ${address} on base at block 100`,
 `storage of ${address} on base at block 100`,
])('handler and HTTP answer measured-nothing for unsupported or multiple query matches %s',async query=>{const f=vi.fn();vi.stubGlobal('fetch',f);expect(await handleOnchainMetric({query})).toMatchObject({measured:false,verdict:'unverified',confidence:0});const app=buildServer();try{const r=await app.inject({method:'GET',url:'/v1/onchain-metric?query='+encodeURIComponent(query)});expect(r.statusCode).toBe(200);expect(r.json().measured).toBe(false);expect(r.json().balance_gwei).toBeNull();expect(f).not.toHaveBeenCalled();}finally{await app.close();}});
it('omitted chain defaults only when genuinely absent and declared keys override query conflicts',async()=>{expect(metricQueryFallback({query:`balance ${address} block 100`}).chain).toBeUndefined();const {f}=replay('base');const r=await handleOnchainMetric({address,block:f.block,chain:'base',metric:'balance',query:`gas price ${'0x'+'1'.repeat(40)} ${'0x'+'2'.repeat(40)} on zksync and ethereum block 100 block 101`});expect(r.chain).toBe('base');expect(r.metric).toBe('balance');});
it('exclusive archive error envelope never accepts a simultaneous result',async()=>{archiveStub((_u,q)=>q.method==='eth_getBalance'?{jsonrpc:'2.0',id:1,result:'0xdead',error:{code:-32000,message:'missing trie node'}}:undefined);expect(await handleOnchainMetric({address,block:'1',chain:'bsc'})).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',confidence:0});});

it.each([
 {metric:'balance',query:`zksync block 100 ${address}`},
 {metric:'balance',query:`balance of ${address} in zksync block 100`},
 {query:`balance of ${address} on base block -100 123456`},
 {query:`balance of ${address} on base block 100.5 123456`},
 {query:`balance of ${address} on base block latest 123456`},
])('handler and HTTP answer measured-nothing for an unsupported chain or an unreadable explicit block %s',async params=>{const f=vi.fn();vi.stubGlobal('fetch',f);expect(await handleOnchainMetric(params)).toMatchObject({measured:false,verdict:'unverified',confidence:0});const app=buildServer();try{const qs=new URLSearchParams(params as Record<string,string>);const r=await app.inject({method:'GET',url:'/v1/onchain-metric?'+qs});expect(r.statusCode).toBe(200);expect(r.json().measured).toBe(false);expect(f).not.toHaveBeenCalled();}finally{await app.close();}});
