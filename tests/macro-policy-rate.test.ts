import {it,expect,vi,afterEach} from 'vitest';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {handleMacro,normalizeIndicator,resetMacroCachesForTests,FRED_SERIES} from '../src/handlers/macroEconomic';
const catalog=JSON.stringify([{},[
 {id:'USA',iso2Code:'US',name:'United States',region:{value:'North America'}},
 {id:'EGY',iso2Code:'EG',name:'Egypt, Arab Rep.',region:{value:'Middle East, North Africa and Gulf Administration'}},
]]);
const CSV='observation_date,DFF\n2026-11-25,3.88\n2026-11-26,3.88\n2026-11-27,3.90\n';
const CSV_2025='observation_date,DFF\n2025-06-02,4.33\n2025-06-03,4.33\n';
afterEach(()=>{resetMacroCachesForTests();vi.unstubAllGlobals();});
const stub=(body=CSV)=>vi.stubGlobal('fetch',vi.fn(async(u:unknown)=>new Response(String(u).includes('fredgraph.csv')?body:catalog)));

it('policy_rate resolves to FRED DFF and answers a number for the United States',async()=>{
 stub();
 const r:any=await handleMacro({indicator:'policy_rate',country:'US'});
 expect(r.verdict).toBe('verified');
 expect(r.rate_pct).toBe(3.9);
 expect(r.value).toBe(3.9);
 expect(r.indicator).toBe('policy rate');
 expect(r.indicator_id).toBe('FRED:DFF');
 expect(r.country).toBe('United States');
 expect(r.country_iso3).toBe('USA');
 expect(r.year).toBe(2026);
 expect(r.as_of).toBe('2026-11-27T00:00:00.000Z');
 expect(r.confidence).toBe(1);
 expect(String(r.source)).toContain('FRED');
 expect(String(r.answer)).toContain('Mapping: policy rate -> FRED DFF');
 expect(String(r.answer)).toContain('not a policy rate for any other country');
});

it('an explicit year is asked of FRED and reported, not ignored',async()=>{
 const f=vi.fn(async(u:unknown)=>new Response(String(u).includes('fredgraph.csv')?CSV_2025:catalog));
 vi.stubGlobal('fetch',f);
 const r:any=await handleMacro({indicator:'policy rate',country:'US',year:'2025'});
 expect(f.mock.calls.map(c=>String(c[0])).some(u=>u.includes('cosd=2025-01-01&coed=2025-12-31'))).toBe(true);
 expect(r.year).toBe(2025);
 expect(r.year_resolution).toBe('requested_year');
 expect(r.rate_pct).toBe(4.33);
});

it('a country FRED does not cover is a disclosed limitation, never a borrowed number',async()=>{
 stub();
 const r:any=await handleMacro({indicator:'policy_rate',country:'EG'});
 expect(r.verdict).toBe('no_data');
 expect(r.rate_pct).toBeNull();
 expect(r.value).toBeNull();
 expect(r.country_iso3).toBe('EGY');
 expect(r.data_status).toBe('no_data');
 expect(String(r.answer)).toContain('no policy rate for Egypt, Arab Rep. is configured');
 expect(String(r.answer)).toContain('rate_pct is null');
 // The United States figure in the receipt is never asserted as Egypt's rate.
 expect(String(r.answer)).not.toContain('3.9');
 expect(r.confidence).toBe(0);
});

it('a year with no published observation answers no_data rather than zero',async()=>{
 stub('observation_date,DFF\n');
 const r:any=await handleMacro({indicator:'policy_rate',country:'US',year:'2019'});
 expect(r.verdict).toBe('no_data');
 expect(r.rate_pct).toBeNull();
 expect(String(r.answer)).toContain('rate_pct is null, not zero');
});

it('the underscore and phrase spellings of the indicator agree',()=>{
 for(const input of ['policy_rate','policy rate','policy-rate','Policy Rate','federal funds rate','fed funds rate','DFF','FEDFUNDS'])
  expect(normalizeIndicator(input)).toBe('policy rate');
 // The long phrases stay unmapped: three base suites pin them as catalog-only disclosures.
 for(const input of ['policy interest rate','central bank policy rate'])expect(normalizeIndicator(input)).toBeNull();
 // A qualified or different measure is not silently read as the policy rate.
 expect(normalizeIndicator('youth policy rate')).toBeNull();
 expect(normalizeIndicator('policy rate forecast')).toBeNull();
 expect(FRED_SERIES['policy rate'].id).toBe('DFF');
});
