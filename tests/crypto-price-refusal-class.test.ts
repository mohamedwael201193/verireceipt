// Brief Z2: refusal_param_class line for /v1/crypto-price refusals. Logging only; fixed labels, never the symbol.
import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const scratch=mkdtempSync('/tmp/crypto-refusal-test-');process.env.SQLITE_PATH=join(scratch,'receipts.sqlite');
import {recordRequestCompletion} from '../src/core/requestMetrics';
import {refusalParamClass,symbolClass,REFUSAL_INTENTS} from '../src/core/refusalClass';
let lines:string[];
beforeEach(()=>{lines=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{lines.push(String(m));});});
afterEach(()=>{vi.restoreAllMocks();});
afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const refusal=()=>lines.map(l=>JSON.parse(l)).filter(o=>o.event==='refusal_param_class');
const run=(status:number,code:string,symbol?:string)=>recordRequestCompletion('/v1/crypto-price',status,5,{query:symbol===undefined?{}:{symbol},errorCode:code});
const MAJORS='BTC ETH SOL XRP ADA DOGE AVAX DOT LINK MATIC LTC BCH ATOM UNI XLM ETC FIL NEAR APT ARB OP INJ SUI TON TRX'.split(' ');

it('intent is registered',()=>expect(REFUSAL_INTENTS['/v1/crypto-price']).toBe('CRYPTO_PRICE_USD'));
it('all 25 majors classify, case and space insensitive',()=>{expect(MAJORS).toHaveLength(25);for(const m of MAJORS){expect(symbolClass(m)).toBe('major_ticker');expect(symbolClass(` ${m.toLowerCase()} `)).toBe('major_ticker');}});
it.each([['ZZZZ','name_word'],['BITCOIN','name_word'],['1INCH','digit_mixed'],['123','digit_mixed'],['','empty'],['   ','empty'],[undefined,'empty'],['AB','other'],['A-B','other'],['x'.repeat(13),'other'],['Zürich','other'],['__proto__','other']])('class of %j is %s',(v,t)=>expect(symbolClass(v as string|undefined)).toBe(t));
it('classifier only: a 422 SYMBOL_NOT_LISTED line labels name_word with shape fields and no symbol text (the handler now answers this case 200, so this pins the classifier, not live traffic)',()=>{
 run(422,'SYMBOL_NOT_LISTED','ZZZZ');const r=refusal();expect(r).toHaveLength(1);
 expect(r[0]).toMatchObject({intent:'CRYPTO_PRICE_USD',error_code:'SYMBOL_NOT_LISTED',status:'422',symbol_len_bucket:'<=4',ascii_only:true,has_dash_or_digit:false,symbol_class:'name_word'});
 expect(lines.join('\n')).not.toContain('ZZZZ');
});
it('BITCOIN is name_word, 1INCH is digit_mixed, ETH 422 is major_ticker',()=>{
 run(422,'SYMBOL_NOT_LISTED','BITCOIN');run(422,'SYMBOL_NOT_LISTED','1INCH');run(422,'SYMBOL_NOT_LISTED','ETH');
 const r=refusal();expect(r.map(o=>o.symbol_class)).toEqual(['name_word','digit_mixed','major_ticker']);
 expect(r[0].symbol_len_bucket).toBe('7-12');expect(r[1]).toMatchObject({has_dash_or_digit:true,symbol_len_bucket:'5-6'});
 const all=lines.join('\n');for(const bad of ['BITCOIN','1INCH','"ETH"'])expect(all).not.toContain(bad);
});
it('BAD_SYMBOL and MISSING_PARAM are labelled; non-ascii flagged; other codes and 200 are not',()=>{
 run(400,'BAD_SYMBOL','Zürich');run(400,'MISSING_PARAM');
 const r=refusal();expect(r[0]).toMatchObject({ascii_only:false,symbol_class:'other'});expect(r[1]).toMatchObject({symbol_class:'empty',symbol_len_bucket:'<=4'});
 for(const c of ['UPSTREAM_UNAVAILABLE','SPOT_PRICE_CONFLICT','X'])expect(refusalParamClass('/v1/crypto-price',c,{symbol:'BTC'})).toBeNull();
 lines.length=0;run(200,'','BTC');expect(refusal()).toHaveLength(0);
});
it('other routes are byte-identical',()=>{
 expect(refusalParamClass('/v1/gas-price','CHAIN_NOT_SERVED',{chain:'zzz'})).toEqual(refusalParamClass('/v1/gas-price','CHAIN_NOT_SERVED',{chain:'zzz',symbol:'ZZZZ'}));
 expect(refusalParamClass('/v1/balance','SYMBOL_NOT_LISTED',{symbol:'ZZZZ'})).toBeNull();
 lines.length=0;recordRequestCompletion('/v1/gas-price',422,5,{query:{chain:'zzz'},errorCode:'CHAIN_NOT_SERVED'});const a=lines.join('\n');
 expect(a).toContain('"intent":"GAS_PRICE_GENERAL"');expect(a).not.toContain('symbol_class');
});
it('a getter-backed symbol cannot throw or leak',()=>{
 const q:any={};Object.defineProperty(q,'symbol',{get(){throw new Error('ran');},enumerable:true});
 expect(()=>recordRequestCompletion('/v1/crypto-price',422,5,{query:q,errorCode:'SYMBOL_NOT_LISTED'})).not.toThrow();
 expect(refusal()[0]).toMatchObject({symbol_class:'empty'});
});
