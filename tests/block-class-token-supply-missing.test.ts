import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {blockClass,refusalParamClass,supplyTokenLenBucket} from '../src/core/refusalClass';
import {recordRequestCompletion} from '../src/core/requestMetrics';
let info:string[];
beforeEach(()=>{info=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{info.push(String(m));});});
afterEach(()=>vi.restoreAllMocks());
it.each([
 [undefined,'absent'],['','absent'],['   ','absent'],
 ['12345678901234','numeric_over_13'],['1'.repeat(20),'numeric_over_13'],
 ['19000000','numeric'],['0','numeric'],['1'.repeat(13),'numeric'],[' 42 ','numeric'],
 ['0x12d687','hex'],['0XABCDEF','hex'],
 ['latest','tag_word'],['FINALIZED','tag_word'],['Pending','tag_word'],['safe','tag_word'],['earliest','tag_word'],
 ['19,000,000','comma_or_dot'],['19.000.000','comma_or_dot'],['19_000_000','comma_or_dot'],['19 000 000','comma_or_dot'],['1.9e7','comma_or_dot'],['19e6','comma_or_dot'],['1.5','comma_or_dot'],
 ['+100','signed'],['-5','signed'],['-1.5x','signed'],
 ['1'.repeat(21),'too_long'],['x'.repeat(101),'too_long'],['1,'.repeat(60),'too_long'],
 ['0xzz','other'],['block 5','other'],['latestblock','other'],['0x','other'],
])('blockClass(%j)=%s',(v,c)=>{expect(blockClass(v as string|undefined)).toBe(c);});
it('the onchain refusal line carries the new block labels',()=>{
 expect(refusalParamClass('/v1/onchain-metric','INVALID_BLOCK',{chain:'ethereum',block:'12345678901234567'})).toMatchObject({block_class:'numeric_over_13'});
});
it('token_len buckets',()=>{for(const [n,c] of [[0,'<=4'],[4,'<=4'],[5,'5-6'],[6,'5-6'],[7,'7-12'],[12,'7-12'],[13,'13-20'],[20,'13-20'],[21,'>20']] as const)expect(supplyTokenLenBucket('a'.repeat(n))).toBe(c);});
it.each([
 ['Wrappedether',{token_class:'name',token_len:'7-12',ascii_only:true,has_dash_or_digit:false}],
 ['Terra-Classic',{token_class:'name',token_len:'13-20',ascii_only:true,has_dash_or_digit:true}],
 ['1INCH',{token_class:'symbol',token_len:'5-6',ascii_only:true,has_dash_or_digit:true}],
 ['0x'+'a'.repeat(40),{token_class:'address',token_len:'>20',ascii_only:true,has_dash_or_digit:true}],
 ['Ünïcode',{token_class:'name',token_len:'7-12',ascii_only:false,has_dash_or_digit:false}],
 ['two words',{token_class:'has_space',token_len:'7-12',ascii_only:true,has_dash_or_digit:false}],
])('MISSING_PARAM with token %j',(token,extra)=>{
 expect(refusalParamClass('/v1/token-supply','MISSING_PARAM',{token})).toEqual({chain_class:'other',...extra});
});
it('free-text query: the token part is classified, chain from the on-suffix',()=>{
 expect(refusalParamClass('/v1/token-supply','MISSING_PARAM',{query:'Zzzcoin-2 on ethereum'})).toEqual({chain_class:'ethereum',token_class:'name',token_len:'7-12',ascii_only:true,has_dash_or_digit:true});
});
it('empty or absent token logs no class, as before; other codes unchanged',()=>{
 expect(refusalParamClass('/v1/token-supply','MISSING_PARAM',{})).toEqual({chain_class:'other'});
 expect(refusalParamClass('/v1/token-supply','MISSING_PARAM',{token:'  '})).toEqual({chain_class:'other'});
 expect(refusalParamClass('/v1/token-supply','UNSUPPORTED_TOKEN',{token:'Abc',chain:'ethereum'})).toEqual({chain_class:'ethereum',token_class:'symbol'});
 expect(refusalParamClass('/v1/token-supply','UNSUPPORTED_CHAIN',{token:'Abc'})).toEqual({chain_class:'other'});
});
it('no first-letter or text field exists on the line',()=>{
 const r=refusalParamClass('/v1/token-supply','MISSING_PARAM',{token:'Zzzcoin-2'})!;expect(Object.keys(r).sort()).toEqual(['ascii_only','chain_class','has_dash_or_digit','token_class','token_len']);
});
it('canary: no log line contains the token or block text',()=>{
 for(const token of ['Canary-Token-4471','0x'+'c'.repeat(40),'Zq9'])recordRequestCompletion('/v1/token-supply',400,2,{query:{token},errorCode:'MISSING_PARAM',rawErrorCode:'MISSING_PARAM'});
 recordRequestCompletion('/v1/onchain-metric',400,2,{query:{address:'0x'+'0'.repeat(40),block:'1,9,Canary-Block-3390'},errorCode:'INVALID_BLOCK',rawErrorCode:'INVALID_BLOCK'});
 const all=info.join('\n');for(const bad of ['anary','4471','3390','cccc','Zq9','Token'])expect(all).not.toContain(bad);
 const r=info.map(l=>JSON.parse(l)).filter(o=>o.event==='refusal_param_class');
 expect(r).toHaveLength(4);expect(r[0]).toMatchObject({token_class:'name',token_len:'13-20'});expect(r[1]).toMatchObject({token_class:'address'});expect(r[2]).toMatchObject({token_class:'symbol',token_len:'<=4'});expect(r[3]).toMatchObject({block_class:'other'});
});
