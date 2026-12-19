import {it,expect,beforeEach,afterEach,vi} from 'vitest';import {readFileSync} from 'node:fs';import {join} from 'node:path';
import {handleFilings,__seedTickersCacheForTests,__clearTickersCacheForTests} from '../src/handlers/filings';import {mergeFormSpecs} from '../src/handlers/filingsForms';
const raw=readFileSync(join(__dirname,'fixtures/corporate-registry/edgar-submissions-apple.json'),'utf8');
beforeEach(()=>{vi.stubEnv('SEC_USER_AGENT','recorded-only-no-network');__seedTickersCacheForTests({'0':{cik_str:320193,ticker:'AAPL',title:'Apple Inc.'}});});afterEach(()=>{vi.unstubAllEnvs();__clearTickersCacheForTests();});
const deps={fetchImpl:async()=>new Response(raw),saveReceiptImpl:async()=>{}};

// 2026-12-19: the organic 422 at 01:53:11Z was entity="Apple 10-K and 10-Q" - the forms were read correctly out of
// the entity phrase and then refused by mergeFormSpecs because they arrived in a field other than form_type. The
// entity is a place we parse forms from, so an ask that names them there is answered, not refused.
// 2026-12-19 (review): counts and form sets are not enough. Two asks can agree on "4 rows, 10-K:1 10-Q:3" while
// returning different filings, so every period is compared ROW FOR ROW by accession, the identifier the receipt and
// the SEC both key on. A wrong row would pass a count assertion; it cannot pass this one.
it.each(['2026','2023','2022'])('answers a multi-form list named in the ENTITY, with the same rows the form_type list returns (%s)',async period=>{
  const viaEntity=await handleFilings({entity:'Apple 10-K and 10-Q',period},deps);
  const viaFormType=await handleFilings({entity:'Apple',period,form_type:'10-K,10-Q'},deps);
  expect(viaEntity.filing_count).toBe(viaFormType.filing_count);
  expect(viaEntity.form_counts).toEqual(viaFormType.form_counts);
  expect(viaEntity.requested_forms).toEqual(['10-K','10-Q']);
  const rows=(r:any)=>r.filings_detail.map((f:any)=>f.accession).sort();
  expect(rows(viaEntity).length).toBe(viaEntity.filing_count);
  expect(rows(viaEntity).length).toBeGreaterThan(0);
  expect(rows(viaEntity)).toEqual(rows(viaFormType));
  expect((viaEntity.filings_detail as any[]).every(f=>['10-K','10-Q'].includes(f.form))).toBe(true);
});

it('still refuses a multi-form list in a field it does not read forms from',async()=>{
  // The exemption above names the entity and nothing else. A multi-form set arriving in any other field is a shape
  // this handler does not read, and widening it would answer a question the caller did not ask.
  expect(()=>mergeFormSpecs([{field:'period',forms:['10-K','10-Q']}])).toThrowError(/explicit form_type list/);
  expect(()=>mergeFormSpecs([{field:'entity',forms:['10-K','10-Q']}])).not.toThrow();
  // and the period field, which is the only other place a form phrase can land, refuses it at its own parser
  await expect(handleFilings({entity:'Apple',period:'2026 10-K and 10-Q'},deps)).rejects.toMatchObject({code:'INVALID_PERIOD'});
});

it('a malformed list names its own rule, not the shape refusal',async()=>{
  await expect(handleFilings({entity:'Apple',period:'2026',form_type:'10-K,,10-Q'},deps)).rejects.toMatchObject({code:'FORM_LIST_SHAPE'});
  await expect(handleFilings({entity:'Apple',period:'2026',form_type:'10-K,'.repeat(11)+'10-Q'},deps)).rejects.toMatchObject({code:'FORM_LIST_SHAPE'});
});
