// CRYPTO_PRICE_USD: SPOT_PRICE_CONFLICT carries a closed answer_class (deviation_bucket, symbol_class); the refusal itself is unchanged.
// BTC cases reuse the real recorded Coinbase body and replace only the Kraken trade price (labelled synthetic perturbation, as crypto-crosscheck.test.ts does).
// The non-BTC/ETH case uses a synthetic body pair, labelled as such.
import{it,expect,vi,afterEach}from'vitest';import{readFileSync}from'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import{handleCryptoPrice,deviationBucket}from'../src/handlers/cryptoPrice';
import{answerDiagnostics}from'../src/core/answerClass';
afterEach(()=>{vi.unstubAllGlobals();});
const cb=readFileSync('tests/fixtures/crypto-crosscheck/coinbase-btc.json','utf8'),kr=readFileSync('tests/fixtures/crypto-crosscheck/kraken-btc.json','utf8');
const cbPrice=JSON.parse(cb).data.amount as string; // 59856.575
const fail=async(krakenPrice:string)=>{const j=JSON.parse(kr);j.result['BTC/USD'].c[0]=krakenPrice;vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify(j):cb));return handleCryptoPrice({symbol:'BTC'}).then(()=>null as any,(e:any)=>e);};
const label=(e:any)=>answerDiagnostics('CRYPTO_PRICE_USD',e).answerClass;
it.each([['60100','20-50bps'],['59700','20-50bps'],['60500','50-200bps'],['62000','>200bps'],['59000','50-200bps'],['55000','>200bps']])('real Coinbase body vs Kraken %s gives %s and the refusal is unchanged',async(k,want)=>{
  const e=await fail(k);
  expect(e).toMatchObject({status:502,code:'SPOT_PRICE_CONFLICT'});
  expect(e.message).toBe('Coinbase and Kraken spot differ by more than20basispoints; no price certified');
  expect(label(e)).toEqual({deviation_bucket:want,symbol_class:'btc_eth'});
});
it('bucket edges are exact and decimal-safe (inclusive upper edges)',()=>{
  expect(deviationBucket('100','100.2000001')).toBe('20-50bps');
  expect(deviationBucket('100','100.5')).toBe('20-50bps');
  expect(deviationBucket('100','99.5')).toBe('20-50bps');
  expect(deviationBucket('100','100.500001')).toBe('50-200bps');
  expect(deviationBucket('100','102')).toBe('50-200bps');
  expect(deviationBucket('100','98')).toBe('50-200bps');
  expect(deviationBucket('100','102.000001')).toBe('>200bps');
  expect(deviationBucket('100','97.999999')).toBe('>200bps');
});
it('synthetic non-BTC/ETH symbol is other_listed (ETH is btc_eth), with no raw number or symbol in the label',async()=>{
  const body=(sym:string,amt:string)=>JSON.stringify({data:{base:sym,currency:'USD',amount:amt}});
  const run=async(sym:string)=>{vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify({error:[],result:{[sym+'/USD']:{c:['110']}}}):body(sym,'100')));return handleCryptoPrice({symbol:sym}).then(()=>null as any,(e:any)=>e);};
  const sol=await run('SOL');expect(sol).toMatchObject({code:'SPOT_PRICE_CONFLICT'});
  expect(label(sol)).toEqual({deviation_bucket:'>200bps',symbol_class:'other_listed'});
  expect(JSON.stringify(label(sol))).not.toMatch(/SOL|110|100/);
  const eth=await run('ETH');expect(label(eth)).toEqual({deviation_bucket:'>200bps',symbol_class:'btc_eth'});
});
it('agreement within 20bps and cross-check outages are unchanged and carry no conflict label',async()=>{
  const j=JSON.parse(kr);j.result['BTC/USD'].c[0]='59873.4';
  vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify(j):cb));
  const ok=await handleCryptoPrice({symbol:'BTC'});expect(ok.price_method).toBe('two_source_median');
  vi.stubGlobal('fetch',async(u:any)=>String(u).includes('kraken')?new Response('',{status:503}):new Response(cb));
  const solo=await handleCryptoPrice({symbol:'BTC'});expect(solo.price_method).toBe('coinbase_spot');
  vi.stubGlobal('fetch',async()=>new Response('',{status:503}));
  const down=await handleCryptoPrice({symbol:'BTC'}).then(()=>null as any,(e:any)=>e);
  expect(down).toMatchObject({code:'COINBASE_UNREACHABLE'});expect(label(down)??{}).not.toHaveProperty('deviation_bucket');
});
