import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {periodShape,periodLenBucket,refusalParamClass} from '../src/core/refusalClass';
import {recordRequestCompletion} from '../src/core/requestMetrics';
let info:string[];
beforeEach(()=>{info=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{info.push(String(m));});});
afterEach(()=>vi.restoreAllMocks());
const SENTENCE='Please give me whatever the company reported about its results for the period, including every note and table that was attached to it, thanks a lot for the help with this one.';
it('the 200-char sentence is long and other_text',()=>{const v=SENTENCE.padEnd(200,'x ');expect(v.length).toBe(200);expect(periodShape(v)).toBe('other_text');expect(periodLenBucket(v)).toBe('>100');});
it.each([
 ['latest','word_latest'],['most recent 10-Q','word_latest'],['LAST FILING','word_latest'],['newest','word_latest'],['current quarter','word_latest'],
 ['fiscal period','fiscal_word'],['FY ended June','fiscal_word'],
 ['Q3 FY2026 ended Sep 30','quarter_word'],['the third quarter results','quarter_word'],['Q4 results','quarter_word'],
 ['March 3, 2026','month_day'],['Sep 30','month_day'],['3rd of March','month_day'],['Dec 31st 2025','month_day'],
 ['2026-03-31','iso_date'],['2026-03-31 and 2026-04-30','year_in_text'],['03/31/2026','slash_date'],['3/31','slash_date'],
 ['filed in 2025 or later','year_in_text'],['since 2024','year_in_text'],['around 2100 maybe','year_in_text'],
 ['since January','relative_word'],['5 days ago','relative_word'],['previous year','relative_word'],['trailing twelve','relative_word'],
 ['---','empty_or_symbol'],['  ?! ','empty_or_symbol'],['','empty_or_symbol'],[undefined,'empty_or_symbol'],
 ['annual report','other_text'],['القاهرة','other_text'],['1980 filings','other_text'],['2101 outlook','other_text'],['notify me','other_text'],['marketing 5','other_text'],
])('%j -> %s',(v,c)=>{expect(periodShape(v as string|undefined)).toBe(c);});
it.each([['2024','year4'],['2023-2024','range'],['Q3 2024','quarter_like'],['2024 Q3','quarter_like'],['FY2023','fiscal_like'],['fiscal year 2023','fiscal_like'],['last 6 months','relative_months'],['6 months','relative_months'],['March 2024','month_name'],['Jan 2023','month_name'],['2023-01-01..2023-12-31','range']])('existing %j is unchanged: %s',(v,c)=>{expect(periodShape(v)).toBe(c);});
it('length buckets',()=>{for(const [n,c] of [[0,'<=10'],[10,'<=10'],[11,'11-30'],[30,'11-30'],[31,'31-100'],[100,'31-100'],[101,'>100']] as const)expect(periodLenBucket('x'.repeat(n))).toBe(c);expect(periodLenBucket(undefined)).toBe('<=10');expect(periodLenBucket('  ab  ')).toBe('<=10');});
it.each(['INVALID_PERIOD','PERIOD_TOO_BROAD'])('%s carries shape, length bucket and has_form_type',code=>{
 expect(refusalParamClass('/v1/filings',code,{period:'most recent 10-Q',form_type:'10-Q'})).toEqual({period_shape:'word_latest',period_len_bucket:'11-30',has_form_type:true});
 expect(refusalParamClass('/v1/filings',code,{period:'03/31/2026'})).toEqual({period_shape:'slash_date',period_len_bucket:'<=10',has_form_type:false});
});
it('no log line contains the input',()=>{
 const inputs=['Canary-Latest-Filing-8812','Q3 FY2026 ended Canary','canary 03/31/2026 secret','Since Canary January',SENTENCE];
 for(const period of inputs){recordRequestCompletion('/v1/filings',400,3,{query:{entity:'Entity-Canary',period,form_type:'10-K'},errorCode:'INVALID_PERIOD',rawErrorCode:'INVALID_PERIOD'});recordRequestCompletion('/v1/filings',422,3,{query:{entity:'Entity-Canary',period},errorCode:'PERIOD_TOO_BROAD',rawErrorCode:'PERIOD_TOO_BROAD'});}
 const all=info.join('\n');for(const bad of ['anary','8812','secret','Entity','03/31','FY2026','Please','thanks','January'])expect(all).not.toContain(bad);
 const r=info.map(l=>JSON.parse(l)).filter(o=>o.event==='refusal_param_class');
 expect(r).toHaveLength(10);
 expect(r[0]).toMatchObject({error_code:'INVALID_PERIOD',period_shape:'word_latest',period_len_bucket:'11-30'});
 expect(r[1]).toMatchObject({error_code:'PERIOD_TOO_BROAD',period_shape:'word_latest'});
 expect(r.slice(2,4).map(o=>o.period_shape)).toEqual(['quarter_word','quarter_word']);
 expect(r[9]).toMatchObject({period_shape:'other_text',period_len_bucket:'>100'});
});
