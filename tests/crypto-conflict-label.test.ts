// CRYPTO_PRICE_USD: the Kraken leg is a recorded cross-check, never a veto. A divergence answers Coinbase spot with
// crosscheck_status 'diverge' and the deviation disclosed; the closed deviation_bucket labels are unchanged.
// BTC cases reuse the real recorded Coinbase body and replace only the Kraken trade price (labelled synthetic perturbation,
// as crypto-crosscheck.test.ts does). The non-BTC/ETH case uses a synthetic body pair, labelled as such.
import{it,expect,vi,afterEach}from'vitest';import{readFileSync}from'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import{handleCryptoPrice,deviationBucket}from'../src/handlers/cryptoPrice';
afterEach(()=>{vi.unstubAllGlobals();});
const cb=readFileSync('tests/fixtures/crypto-crosscheck/coinbase-btc.json','utf8'),kr=readFileSync('tests/fixtures/crypto-crosscheck/kraken-btc.json','utf8');
const cbPrice=JSON.parse(cb).data.amount as string; // 59856.575
const run=async(krakenPrice:string)=>{const j=JSON.parse(kr);j.result['BTC/USD'].c[0]=krakenPrice;vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify(j):cb));return handleCryptoPrice({symbol:'BTC'});};
it.each([['60100','20-50bps'],['59700','20-50bps'],['60500','50-200bps'],['62000','>200bps'],['59000','50-200bps'],['55000','>200bps']])('real Coinbase body vs Kraken %s answers Coinbase spot and labels the gap %s',async(k,want)=>{
  const out=await run(k);
  expect(out.price_usd).toBe(Number(cbPrice));
  expect(out.price_method).toBe('coinbase_spot');
  expect(out.crosscheck_status).toBe('diverge');
  expect(deviationBucket(cbPrice,k)).toBe(want);
  expect(out.answer).toContain('diverged');
  expect(out.answer).toContain('no median was calculated');
  expect(out.answer).not.toContain('two-price median');
});
it('a 300 bps divergence still answers Coinbase spot with the divergence disclosed',async()=>{
  const out=await run('61600');
  expect(out.price_usd).toBe(Number(cbPrice));
  expect(out.crosscheck_status).toBe('diverge');
  expect(out.deviation_bps as number).toBeGreaterThan(290);
  expect(out.deviation_bps as number).toBeLessThan(310);
  expect(out.answer).toContain('Coinbase single-source spot');
  expect(out.answer).toContain('not an index or VWAP');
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
it('synthetic non-BTC/ETH symbol answers Coinbase spot too, with no raw Kraken number in the answer policy',async()=>{
  const body=(sym:string,amt:string)=>JSON.stringify({data:{base:sym,currency:'USD',amount:amt}});
  const sol=async(sym:string)=>{vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify({error:[],result:{[sym+'/USD']:{c:['110']}}}):body(sym,'100')));return handleCryptoPrice({symbol:sym});};
  const s=await sol('SOL');expect(s.price_usd).toBe(100);expect(s.crosscheck_status).toBe('diverge');expect(deviationBucket('100','110')).toBe('>200bps');
  const e=await sol('ETH');expect(e.price_usd).toBe(100);expect(e.crosscheck_status).toBe('diverge');
});
it('an unusable Coinbase leg still refuses, and agreement and outage paths are unchanged',async()=>{
  const j=JSON.parse(kr);j.result['BTC/USD'].c[0]='59873.4';
  vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify(j):cb));
  const ok=await handleCryptoPrice({symbol:'BTC'});expect(ok.price_method).toBe('two_source_median');expect(ok.crosscheck_status).toBe('agree');
  expect(ok.answer).toContain('agree within 20 bps');
  vi.stubGlobal('fetch',async(u:any)=>String(u).includes('kraken')?new Response('',{status:503}):new Response(cb));
  const solo=await handleCryptoPrice({symbol:'BTC'});expect(solo.price_method).toBe('coinbase_spot');expect(solo.crosscheck_status).toBe('unavailable');
  vi.stubGlobal('fetch',async()=>new Response('',{status:503}));
  const down=await handleCryptoPrice({symbol:'BTC'});
  expect(down).toMatchObject({measured:false,reason_code:'PRICE_SOURCES_UNAVAILABLE',price_usd:null,receipt_stored:false});
  // The Coinbase leg itself is unusable: identity mismatch, bad body and out-of-range all still refuse.
  for(const bad of ['{"data":{"base":"ETH","currency":"USD","amount":"100"}}','{"data":{"base":"BTC","currency":"USD","amount":"abc"}}','{"data":{"base":"BTC","currency":"USD","amount":"0.00001"}}']){
    vi.stubGlobal('fetch',async(u:any)=>new Response(String(u).includes('kraken')?JSON.stringify(j):bad));
    const bad2=await handleCryptoPrice({symbol:'BTC'});
    expect(bad2).toMatchObject({measured:false,price_usd:null});
    expect(['PRICE_SOURCES_UNAVAILABLE','OUT_OF_CONTRACT_RANGE']).toContain(bad2.reason_code);
  }
});
