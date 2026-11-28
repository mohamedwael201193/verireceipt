import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {metricClass,metricLenBucket,balanceAddressClass,refusalParamClass,REFUSAL_INTENTS} from '../src/core/refusalClass';
import {recordRequestCompletion} from '../src/core/requestMetrics';
let info:string[];
beforeEach(()=>{info=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{info.push(String(m));});});
afterEach(()=>vi.restoreAllMocks());
it.each([
 [undefined,'absent'],['balance','balance'],['tx_count','tx_count'],['Native-Balance','balance_alias'],['NONCE','tx_alias'],
 ['token_balance','other_balance_word'],['Total BALANCES','other_balance_word'],
 ['tx_total','other_count_word'],['txn','other_count_word'],['Count of x','other_count_word'],
 ['eth_blockNumber','other_rpc_name'],['getlogs','other_rpc_name'],
 ['usdc','other_token_word'],['WETH holdings','other_token_word'],['erc20','other_token_word'],['dai','other_token_word'],
 ['gas','other_text'],['','other_text'],['   ','other_text'],['received','other_text'],
])('metricClass(%j)=%s',(v,c)=>{expect(metricClass(v as string|undefined)).toBe(c);});
it('order: balance word beats count and token words; count beats rpc and token',()=>{
 expect(metricClass('usdc_balance_count')).toBe('other_balance_word');
 expect(metricClass('get_usdc_count')).toBe('other_count_word');
 expect(metricClass('eth_usdc')).toBe('other_rpc_name');
});
it('the 100-char cap: a keyword past char 100 is not seen',()=>{expect(metricClass('x'.repeat(100)+'balance')).toBe('other_text');expect(metricClass('x'.repeat(93)+'balance')).toBe('other_balance_word');});
it('metric length buckets',()=>{for(const [n,c] of [[0,'<=8'],[8,'<=8'],[9,'9-16'],[16,'9-16'],[17,'17-32'],[32,'17-32'],[33,'>32']] as const)expect(metricLenBucket('a'.repeat(n))).toBe(c);});
it('onchain line carries metric_has_space and metric_len_bucket',()=>{
 expect(refusalParamClass('/v1/onchain-metric','INVALID_METRIC',{chain:'base',metric:'token balance of x'})).toMatchObject({metric_class:'other_balance_word',metric_has_space:true,metric_len_bucket:'17-32'});
 expect(refusalParamClass('/v1/onchain-metric','INVALID_METRIC',{chain:'base'})).toMatchObject({metric_class:'absent',metric_has_space:false,metric_len_bucket:'<=8'});
});
const A='0x'+'ab'.repeat(20);
it.each([[A,'evm_address'],['vitalik.eth','ens_name'],['sub.name.eth','ens_name'],[A+' on base','evm_address'],['vitalik.eth on polygon','ens_name'],['not an address','other'],['0x123','other'],['','absent'],[undefined,'absent'],['  ','absent']])('balanceAddressClass(%j)=%s',(v,c)=>{expect(balanceAddressClass(v as string|undefined)).toBe(c);});
it('/v1/balance is registered',()=>{expect(REFUSAL_INTENTS['/v1/balance']).toBe('WALLET_BALANCE_CHECK_GENERAL');});
it.each(['UNSUPPORTED_CHAIN','MISSING_PARAM','UNSUPPORTED_TOKEN','INVALID_ADDRESS'])('%s on /v1/balance carries the shape fields',code=>{
 const r=refusalParamClass('/v1/balance',code,{address:A,chain:'Weird-Net',token:'Wrappedether'})!;
 expect(r).toMatchObject({address_class:'evm_address',has_token:true,token_class:'name',chain_shape:{len_bucket:'9-16',has_space:false,has_hyphen:true,ascii:true,first_token_known:'none'}});
 expect(Object.keys(r).sort()).toEqual(['address_class','chain_shape','has_token','token_class']);
});
it('other balance error codes get no class',()=>{expect(refusalParamClass('/v1/balance','CHAIN_MISMATCH',{address:A})).toBeNull();expect(refusalParamClass('/v1/balance','RPC_CONFIG',{address:A})).toBeNull();});
it('chain comes from the address " on <x>" suffix when no chain param; the explicit param wins',()=>{
 expect(refusalParamClass('/v1/balance','UNSUPPORTED_CHAIN',{address:A+' on base sepolia'})).toMatchObject({chain_shape:{has_space:true,first_token_known:'base'}});
 expect(refusalParamClass('/v1/balance','UNSUPPORTED_CHAIN',{address:A+' on base',chain:'ethereum'})).toMatchObject({chain_shape:{len_bucket:'4-8',first_token_known:'ethereum'}});
 expect(refusalParamClass('/v1/balance','MISSING_PARAM',{address:A})).toMatchObject({has_token:false,chain_shape:{len_bucket:'0'}});
 expect(refusalParamClass('/v1/balance','MISSING_PARAM',{address:A,token:'  '})).not.toHaveProperty('token_class');
});
it('canary: a string with every raw word never appears in any logged line',()=>{
 const words=['Canary-Chain-5521','Canary-Token-6632','canary-metric-7743','canary-name-8854.eth'];
 recordRequestCompletion('/v1/balance',400,2,{query:{address:words[3]+' on '+words[0],token:words[1]},errorCode:'UNSUPPORTED_CHAIN',rawErrorCode:'UNSUPPORTED_CHAIN'});
 recordRequestCompletion('/v1/balance',400,2,{query:{address:A,chain:words[0],token:words[1]},errorCode:'UNSUPPORTED_TOKEN',rawErrorCode:'UNSUPPORTED_TOKEN'});
 recordRequestCompletion('/v1/onchain-metric',400,2,{query:{address:A,block:'1',metric:'balance '+words[2]+' usdc'},errorCode:'INVALID_METRIC',rawErrorCode:'INVALID_METRIC'});
 const all=info.join('\n');for(const bad of ['anary','5521','6632','7743','8854','abab'])expect(all).not.toContain(bad);
 const r=info.map(l=>JSON.parse(l)).filter(o=>o.event==='refusal_param_class');
 expect(r).toHaveLength(3);expect(r[0]).toMatchObject({intent:'WALLET_BALANCE_CHECK_GENERAL',address_class:'ens_name'});expect(r[2]).toMatchObject({metric_class:'other_balance_word'});
});
it('extra boundaries',()=>{
 expect(metricClass('x'.repeat(94)+'balance')).toBe('other_text');
 expect(metricClass('x'.repeat(93)+'balance')).toBe('other_balance_word');
 expect(metricClass('nonces')).toBe('other_count_word');
 expect(metricClass('token_x')).toBe('other_token_word');
 expect(balanceAddressClass('a'.repeat(252)+'.eth')).toBe('other');
 expect(balanceAddressClass('a'.repeat(251)+'.eth')).toBe('ens_name');
 expect(refusalParamClass('/v1/balance','UNSUPPORTED_CHAIN',{address:A+' on base',chain:'  '})).toMatchObject({chain_shape:{first_token_known:'base'}});
 expect(refusalParamClass('/v1/balance','MISSING_PARAM',{address:A,token:'  '})).toMatchObject({has_token:false});
});
