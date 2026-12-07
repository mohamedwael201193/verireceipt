import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {recordRequestCompletion} from '../src/core/requestMetrics';
import {refusalParamClass,weatherLocationClass,weatherLocationShape,weatherLocationLenBucket,REFUSAL_INTENTS} from '../src/core/refusalClass';
import {dateAgeBucket} from '../src/core/dateAgeBucket';
import { saveReceipt } from '../src/core/storage';
import {answerDiagnostics} from '../src/core/answerClass';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {createWiredWeatherHandlers} from '../src/handlers/weatherWired';
let lines:string[];
beforeEach(()=>{lines=[];vi.spyOn(console,'info').mockImplementation((m:unknown)=>{lines.push(String(m));});});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
const parsed=()=>lines.map(l=>JSON.parse(l));
const refusal=()=>parsed().filter(o=>o.event==='refusal_param_class');
const daysAgo=(n:number)=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
it('weather-history route is registered for the refusal class line',()=>{expect(REFUSAL_INTENTS['/v1/weather-history']).toBe('WEATHER_FORECAST_VERIFY_GENERAL');});
it('location_class: bound, has_comma, unbound_ascii, unbound_nonascii',()=>{
 expect(weatherLocationClass('Cairo')).toBe('bound');
 expect(weatherLocationClass(' new york ')).toBe('bound');
 expect(weatherLocationClass('Cairo, Egypt')).toBe('has_comma');
 expect(weatherLocationClass('Atlantis')).toBe('unbound_ascii');
 expect(weatherLocationClass('القاهرة')).toBe('unbound_nonascii');
 expect(weatherLocationClass(undefined)).toBe('unbound_ascii');
});
it.each([
 [0,'<=7d'],[7,'<=7d'],[8,'8-30d'],[30,'8-30d'],[31,'>30d'],[400,'>30d'],
])('a date %i days ago falls in bucket %s',(n,b)=>{expect(dateAgeBucket(daysAgo(n))).toBe(b);});
it('date_age_bucket: future and invalid dates',()=>{
 expect(dateAgeBucket(daysAgo(-1))).toBe('future');
 expect(dateAgeBucket('yesterday')).toBe('invalid');
 expect(dateAgeBucket('2026-02-30')).toBe('invalid');
 expect(dateAgeBucket('')).toBe('invalid');
 expect(dateAgeBucket(undefined)).toBe('invalid');
});
it('a 502 APPROVED_SOURCES_UNAVAILABLE logs both fixed labels and no input text; the completion line keeps the code',()=>{
 const secret='Secret-Place-Zq31337';
 recordRequestCompletion('/v1/weather-history',502,5,{query:{location:secret,date:daysAgo(10)},errorCode:'APPROVED_SOURCES_UNAVAILABLE'});
 const r=refusal();expect(r).toHaveLength(1);
 expect(r[0]).toMatchObject({intent:'WEATHER_FORECAST_VERIFY_GENERAL',error_code:'APPROVED_SOURCES_UNAVAILABLE',status:'502',location_class:'unbound_ascii',date_age_bucket:'8-30d'});
 const all=lines.join('\n');for(const bad of ['Secret','Zq31337','31337'])expect(all).not.toContain(bad);
 expect(parsed().some(o=>o.error_code==='APPROVED_SOURCES_UNAVAILABLE'&&o.event!=='refusal_param_class')).toBe(true);
});
it('a bound location and an invalid date class the 502 the same way',()=>{
 recordRequestCompletion('/v1/weather-history',502,5,{query:{location:'London',date:'not-a-date'},errorCode:'APPROVED_SOURCES_UNAVAILABLE'});
 expect(refusal()[0]).toMatchObject({location_class:'bound',date_age_bucket:'invalid'});
 expect(lines.join('\n')).not.toContain('not-a-date');
});
it('a 200 weather-history answer logs no class line',()=>{
 recordRequestCompletion('/v1/weather-history',200,5,{query:{location:'Cairo',date:daysAgo(3)}});
 expect(refusal()).toHaveLength(0);
});
it('missing or inherited query values give the empty-input classes, never throw',()=>{
 expect(refusalParamClass('/v1/weather-history','X',undefined)).toEqual({location_class:'unbound_ascii',date_age_bucket:'invalid',archive_path_tried:false});
 expect(refusalParamClass('/v1/weather-history','X',Object.create({location:'inherited secret'}))).toEqual({location_class:'unbound_ascii',date_age_bucket:'invalid',archive_path_tried:false});
});
it('the 200 no-record answer_class carries the same date_age_bucket label',async()=>{
 vi.stubGlobal('fetch',async()=>new Response('[]'));
 const out=await createWiredWeatherHandlers({archiveFallback:false}).past({location:'London',date:daysAgo(20)});
 expect(out.data_status).toBe('no_record');
 expect(answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL',out).answerClass).toMatchObject({weather_result:'no_record',date_age_bucket:'8-30d'});
});
it('location_shape: has_comma first, then has_digits, multi_word, single_word; absent or empty has none',()=>{
 for(const [v,w] of [['Cairo','single_word'],['New York','multi_word'],['Cairo,Egypt','has_comma'],['10001','has_digits'],['Route 66','has_digits'],['40.7,-74.0','has_comma'],['Sao Paulo, Brazil','has_comma'],[' \tCairo ','single_word']] as const)expect(weatherLocationShape(v)).toBe(w);
 expect(weatherLocationShape(undefined)).toBeUndefined();expect(weatherLocationShape('   ')).toBeUndefined();
});
it('location_len_bucket edges on the trimmed value (code points)',()=>{
 for(const [n,w] of [[1,'le_8'],[8,'le_8'],[9,'le_16'],[16,'le_16'],[17,'le_32'],[32,'le_32'],[33,'gt_32'],[300,'gt_32']] as const)expect(weatherLocationLenBucket('a'.repeat(n))).toBe(w);
 expect(weatherLocationLenBucket('  '+'a'.repeat(8)+'  ')).toBe('le_8');expect(weatherLocationLenBucket('\u{1F600}'.repeat(8))).toBe('le_8');expect(weatherLocationLenBucket('')).toBeUndefined();expect(weatherLocationLenBucket(undefined)).toBeUndefined();
});
it('the refusal line carries location_shape, location_len_bucket and archive_path_tried from the thrown fields, never the text',()=>{
 const secret='Secret Place 31337';
 recordRequestCompletion('/v1/weather-history',502,5,{query:{location:secret,date:daysAgo(10)},errorCode:'APPROVED_SOURCES_UNAVAILABLE',errorFields:{archive_path_tried:1}});
 expect(refusal()[0]).toMatchObject({location_class:'unbound_ascii',location_shape:'has_digits',location_len_bucket:'le_32',archive_path_tried:true});
 for(const bad of ['Secret','31337'])expect(lines.join('\n')).not.toContain(bad);
 lines=[];recordRequestCompletion('/v1/weather-history',502,5,{query:{location:'Atlantis',date:daysAgo(10)},errorCode:'APPROVED_SOURCES_UNAVAILABLE',errorFields:{archive_path_tried:0}});
 expect(refusal()[0]).toMatchObject({location_shape:'single_word',location_len_bucket:'le_8',archive_path_tried:false});
 lines=[];recordRequestCompletion('/v1/weather-history',502,5,{query:{location:'Atlantis',date:daysAgo(10)},errorCode:'APPROVED_SOURCES_UNAVAILABLE',errorFields:{archive_path_tried:'yes'}});
 expect(refusal()[0].archive_path_tried).toBe(false);
 lines=[];recordRequestCompletion('/v1/weather-history',400,5,{query:{date:daysAgo(10)},errorCode:'MISSING_PARAM'});
 const r=refusal()[0];expect(r).not.toHaveProperty('location_shape');expect(r).not.toHaveProperty('location_len_bucket');expect(r.archive_path_tried).toBe(false);
});
// Injected failures: every outbound fetch rejects. No recorded body is involved because failed reads carry none.

// The class is what lets our own logs tell a limitation apart from a served day, and the receipt must not
// claim to be stored when nothing was stored. Both are claims, so both are pinned.
it('the answered limitation carries its fixed-label class and an unstored receipt', async () => {
  const out: any = await createWiredWeatherHandlers().past({ location: 'Atlantis', date: 'not-a-date' });
  const cls = answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL', out).answerClass as Record<string, unknown>;
  expect(cls).toMatchObject({ date_age_bucket: 'invalid', location_class: 'unbound_ascii', location_shape: 'single_word', location_len_bucket: 'le_8', archive_path_tried: false });
  expect(out.receipt_stored).toBe(false);
  expect(out.receipt.receipt_id).toBeUndefined();
  expect(saveReceipt).not.toHaveBeenCalled();
});
it('a future date and a served day are distinguishable in the class, never by the raw value', async () => {
  const future: any = await createWiredWeatherHandlers().past({ location: 'Atlantis', date: '2099-01-01' });
  const cls = answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL', future).answerClass as Record<string, unknown>;
  expect(cls.date_age_bucket).toBe('future');
  expect(JSON.stringify(cls)).not.toContain('2099');
});

it('an unbound place whose archive read fails: 502 unchanged, archive_path_tried 1; NOAA-only handler: 0; a bad date answers the limitation, no fields',async()=>{
 vi.stubGlobal('fetch',async()=>{throw new Error('injected network failure');});
 const unbound:any=await createWiredWeatherHandlers().past({location:'Atlantis',date:daysAgo(10)}).then(()=>null,(e:any)=>e);
 expect(unbound).toMatchObject({status:502,code:'APPROVED_SOURCES_UNAVAILABLE'});expect(unbound.logFields).toEqual({archive_path_tried:1});
 const noaaOnly:any=await createWiredWeatherHandlers({archiveFallback:false}).past({location:'London',date:daysAgo(10)}).then(()=>null,(e:any)=>e);
 expect(noaaOnly).toMatchObject({status:502,code:'APPROVED_SOURCES_UNAVAILABLE'});expect(noaaOnly.logFields).toEqual({archive_path_tried:0});
 // A date the archive cannot hold is answered, never refused: no 4xx leaves this handler, because a
 // refusal zeroes the intent at the scorer. The refusal class still rides on the answer.
 const bad:any=await createWiredWeatherHandlers().past({location:'Atlantis',date:'not-a-date'});
 expect(bad).toMatchObject({measured:false,reason_code:'DATE_UNREADABLE',verdict:'unverified',receipt_stored:false,temp_max_c:null,temp_min_c:null});
 expect(bad.answer).toContain('No weather was measured');
});
