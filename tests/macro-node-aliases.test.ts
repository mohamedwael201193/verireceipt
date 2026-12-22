import {it,expect,vi,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{}),storageBackend:()=> 'postgres'}));
import {handleMacro,normalizeIndicator,resetMacroCachesForTests} from '../src/handlers/macroEconomic';
import {answerDiagnostics} from '../src/core/answerClass';
const catalog=readFileSync('tests/fixtures/macro-fuzzy/countries.json','utf8');
const FRED_CSV='observation_date,DFF\n2026-11-25,3.88\n2026-11-26,3.88\n2026-11-27,3.90\n';
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();vi.clearAllMocks();resetMacroCachesForTests();});
const stub=(indicatorBody?:string)=>vi.stubGlobal('fetch',vi.fn(async(u:unknown)=>{
  const url=String(u);
  if(url.includes('fredgraph.csv'))return new Response(FRED_CSV);
  if(url.includes('/indicator/'))return new Response(indicatorBody??'[{"page":1,"pages":1,"per_page":"100","total":0},[]]');
  return new Response(catalog);
}));

/**
 * These seven strings are not invented: each was recorded verbatim in the node's own
 * failure_reason for MACRO_ECONOMIC_INDICATOR_GENERAL between epochs 41 and 57, where the
 * intent was refused with 422 UNSUPPORTED_INDICATOR. Six distinct series, one trap.
 * Do not widen this table by guessing at phrasings the node has not sent.
 */
it.each([
  ['GDP','gdp'],
  ['GDP growth rate','gdp growth'],
  ['real GDP growth','gdp growth'],
  ['real GDP growth rate','gdp growth'],
  ['annual consumer price inflation','inflation'],
  ['CPI inflation','inflation'],
  ['Bank Rate','policy rate'],
])('recorded node phrasing %s resolves exactly to %s',(input,canonical)=>{
  expect(normalizeIndicator(input)).toBe(canonical);
  // Exact, not the bounded word-overlap fallback: the fallback would report the match as a
  // closest-series read, and a mapped indicator should not be described as a near miss.
  expect(normalizeIndicator(input,true)).toBe(canonical);
});

it('Bank Rate is a policy rate and never an inflation measure',()=>{
  expect(normalizeIndicator('Bank Rate')).toBe('policy rate');
  expect(normalizeIndicator('Bank Rate')).not.toBe('inflation');
  expect(normalizeIndicator('bank rate')).toBe('policy rate');
});

it.each([
  'nominal gdp growth rate',
  'core cpi inflation',
  'core inflation',
  'bank of england bank rate',
  'bank rate of england',
  'real gdp growth rate per capita',
  'gdp growth rate excluding oil',
  'consumer price index',
])('unmapped phrasing %s stays unmapped',(input)=>{
  expect(normalizeIndicator(input)).toBeNull();
  expect(normalizeIndicator(input,true)).toBeNull();
});

it.each([
  ['real GDP growth','NY.GDP.MKTP.KD.ZG','deu-gdp-2022.json'],
  ['real GDP growth rate','NY.GDP.MKTP.KD.ZG','deu-gdp-2022.json'],
  ['annual consumer price inflation','FP.CPI.TOTL.ZG','deu-cpi-2022.json'],
])('handler binds %s to %s as an exact alias, not a closest series',async(indicator,id,fixture)=>{
  const raw=readFileSync('tests/fixtures/macro-alias/'+fixture,'utf8');
  stub(raw);
  const out:any=await handleMacro({indicator,country:'DE',year:'2022'});
  expect(out.indicator_id).toBe(id);
  expect(String(out.answer)).toContain('World Bank Open Data indicator '+id);
  expect(String(out.answer)).not.toContain('Closest series used');
  expect(answerDiagnostics('MACRO_ECONOMIC_INDICATOR_GENERAL',out).answerClass).toEqual({alias_known:true,matched_series:id,indicator_selection:'exact'});
});

it('Bank Rate for the United States answers the policy rate it names',async()=>{
  stub();
  const out:any=await handleMacro({indicator:'Bank Rate',country:'US'});
  expect(out.indicator_id).toBe('FRED:DFF');
  expect(out.indicator).toBe('policy rate');
  expect(out.rate_pct).toBe(3.9);
  expect(out.verdict).toBe('verified');
  expect(String(out.answer)).toContain('Mapping: policy rate -> FRED DFF');
});

it('Bank Rate outside the policy-rate source scope is a disclosed limitation, not inflation and not a borrowed rate',async()=>{
  stub();
  const out:any=await handleMacro({indicator:'Bank Rate',country:'GB'});
  expect(out.country_iso3).toBe('GBR');
  expect(out.indicator).toBe('policy rate');
  expect(out.indicator_id).toBe('FRED:DFF');
  expect(out.rate_pct).toBeNull();
  expect(out.value).toBeNull();
  expect(out.verdict).toBe('no_data');
  expect(String(out.answer)).toContain('no policy rate for United Kingdom is configured');
  // The trap in the other direction: nothing here may describe the answer as an inflation measure,
  // and no number for another country may appear as this country's rate.
  expect(String(out.answer).toLowerCase()).not.toContain('inflation');
});

it('a core measure is not answered with headline CPI',async()=>{
  stub();
  const out:any=await handleMacro({indicator:'core cpi inflation',country:'DE',year:'2022'});
  // Present and null, not absent: the field set is the contract, and a null says no series was bound.
  expect(out.indicator_id).toBeNull();
  // No series was bound, so the answer carries no measurement and says so.
  expect(out.verdict).toBe('unverified');
  expect(out.rate_pct).toBeNull();
});
