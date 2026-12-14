import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleReturnPolicy,resetReturnPolicyBudgetForTests} from '../src/handlers/returnPolicy';
import {sha256Hex} from '../src/core/receipt';
const apple=readFileSync('tests/fixtures/return-policy/apple.html','utf8'),walmart=readFileSync('tests/fixtures/return-policy/walmart.html','utf8');
beforeEach(()=>{resetReturnPolicyBudgetForTests();vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T17:00:00Z'));});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.clearAllMocks();});
it.each([['Apple US',apple,14]])('reviewed official %s section supplies a standard window and retained fixture bytes',async(retailer,raw,days)=>{
 vi.stubGlobal('fetch',async()=>new Response(raw));const out=await handleReturnPolicy({retailer});expect(out).not.toHaveProperty('checked_at');expect(out.return_window_days).toBe(days);expect(out.verified).toBe(true);expect(out.answer).toContain(`the return window is ${days} calendar days from receipt for eligible Apple Store Online products`);expect(out.scope).toContain('not a decision about a particular item');
 const [receipt,evidence]=vi.mocked(saveReceipt).mock.calls[0];expect(evidence).toBe(raw);expect(receipt.raw_response_sha256).toBe(sha256Hex(raw));
 expect(JSON.stringify(out.conditions)).toContain('Holiday exception');expect(out.sources).toHaveLength(1);
});
// Walmart is dark until its page can be read again: its own pin no longer carries the reviewed section, so
// the pinned window is not served and the answer is the one line. This is the assertion that would have caught
// the global-expiry bug, because a stubbed page cannot reach a window while the binding has no review.
it('a dark binding serves no window even when its old pinned body is served',async()=>{
 const f=vi.fn(async()=>new Response(walmart));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'Walmart US'});
 expect(out.return_window_days).toBeNull();expect(out.verified).toBe(false);
 expect(out.reason_code).toBe('POLICY_REVIEW_EXPIRED');
 expect(out.answer).toBe('Walmart US: the return window could not be verified.');
 expect(f).not.toHaveBeenCalled();
});
it('a dark binding is not reached by a category carve-out either',async()=>{
 const f=vi.fn(async()=>new Response(walmart));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is Walmart return policy for electronics?'});
 expect(out.return_window_days).toBeNull();
 expect(out.data_status).toBe('policy_unverified');
 expect(out.answer).toBe('Walmart US: the return window could not be verified.');
 expect(f).not.toHaveBeenCalled();
});
it('Apple holiday deadline and carrier exclusions are explicit, without replacing standard14',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(apple));const out=await handleReturnPolicy({retailer:'Apple'});expect(out.return_window_days).toBe(14);// Deliberate change with the answer-register fix: the headline states the window and the one condition
 // that qualifies it. The holiday deadline and the carrier exclusions are conditions, which is a declared
 // field of this intent, and they stay published there rather than in the sentence.
 // The holiday clause is asserted as one contiguous unit, not as words scattered through the answer: the phrase
// "eligible Apple Store Online products" also appears in the standard sentence, so a toContain over the whole
// answer stayed green when it was removed from the HOLIDAY sentence alone. This fails if any part of the clause -
// eligibility limit, received range, deadline or exclusions - is dropped or reordered.
 const a=String(out.answer),conds=JSON.stringify(out.conditions);
 const HOLIDAY='Eligible Apple Store Online products received November 6 through December 25, 2026 may be returned through January 8, 2027; carrier-financed iPhones on T-Mobile or Verizon and Verizon-financed iPads are excluded.';
 expect(a).toContain(HOLIDAY);
 // the same clause is carried in the conditions field, prefixed with "Holiday exception: " there
 expect(conds.toLowerCase()).toContain(HOLIDAY.toLowerCase());
 expect(a).toContain('the return window is 14 calendar days from receipt for eligible Apple Store Online products bought directly from Apple');
 expect(a.split('Eligible Apple Store Online products received').length-1).toBe(1);
});
it.each(['Apple UK','Walmart Canada','Apple for a phone','https://apple.com',''])('no retailer/country substitution for %s',async retailer=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);if(!retailer)await expect(handleReturnPolicy({retailer})).rejects.toMatchObject({status:400});else{const out=await handleReturnPolicy({retailer});expect(out).not.toHaveProperty('checked_at');expect(out.return_window_days).toBeNull();expect(out.verified).toBe(false);}expect(f).not.toHaveBeenCalled();
});
it.each(['window','holiday','exception','missing'])('refuses changed %s section, never returns a remembered window',async mode=>{
 const raw=mode==='window'?apple.replace('You have 14 calendar days','You have 30 calendar days'):mode==='holiday'?apple.replace(/January 8, 2027/g,'January 9, 2027'):mode==='exception'?apple.replace(/Opened software/g,'Different exclusion'):'<html>unavailable</html>';
 vi.stubGlobal('fetch',async()=>new Response(raw));
 // Deliberate change: a bound retailer whose reviewed section cannot be confirmed now answers an
 // abstention that names the failure instead of a 502. No window is asserted in either shape.
 const out=await handleReturnPolicy({retailer:'Apple US'});
 expect(out.return_window_days).toBeNull();expect(out.verified).toBe(false);expect(out.data_status).toBe('policy_unverified');
 expect(out.reason_code).toBe('POLICY_SECTION_CHANGED');expect(out.answer).toBe('Apple US: the return window could not be verified.');expect(saveReceipt).toHaveBeenCalledTimes(1);
});
it('live read every call; transport403 never uses prior successful body',async()=>{
 const f=vi.fn().mockResolvedValueOnce(new Response(apple)).mockResolvedValueOnce(new Response('blocked',{status:403}));vi.stubGlobal('fetch',f);await handleReturnPolicy({retailer:'Apple US'});const second=await handleReturnPolicy({retailer:'Apple US'});expect(second.reason_code).toBe('POLICY_SOURCE_UNAVAILABLE');expect(second.return_window_days).toBeNull();expect(f).toHaveBeenCalledTimes(2);expect(saveReceipt).toHaveBeenCalledTimes(2);
});
it('expired reviewed interpretation abstains without fetch (review valid through 2027-01-13T23:59:59Z)',async()=>{
 vi.setSystemTime(new Date('2027-01-14T00:00:00Z'));const f=vi.fn();vi.stubGlobal('fetch',f);
 // Deliberate change: a lapsed review keeps its own reason code and sentence, and answers instead of a 502.
 const out=await handleReturnPolicy({retailer:'Apple'});
 expect(out.reason_code).toBe('POLICY_REVIEW_EXPIRED');expect(out.return_window_days).toBeNull();expect(out.verified).toBe(false);
 expect(out.answer).toBe('Apple US: the return window could not be verified.');expect(f).not.toHaveBeenCalled();
});
it('the review is not expired before 2027-01-13T23:59:59Z, and is from the first moment after it',async()=>{
 for(const at of ['2026-12-14T03:30:00Z','2027-01-13T23:59:59Z']){vi.setSystemTime(new Date(at));const f=vi.fn(async()=>{throw new Error('injected network failure');});vi.stubGlobal('fetch',f);
  const e:any=await handleReturnPolicy({retailer:'Apple'}).then(()=>null,(x:any)=>x);expect(e?.code).not.toBe('POLICY_REVIEW_EXPIRED');expect(f).toHaveBeenCalled();}
 vi.setSystemTime(new Date('2027-01-13T23:59:59.001Z'));const g=vi.fn();vi.stubGlobal('fetch',g);
 const out=await handleReturnPolicy({retailer:'Apple'});expect(out.reason_code).toBe('POLICY_REVIEW_EXPIRED');expect(out.return_window_days).toBeNull();expect(g).not.toHaveBeenCalled();
});
it('abort-ignoring network never holds caller or writes a late receipt',async()=>{
 let release:(r:Response)=>void=()=>{};vi.stubGlobal('fetch',async()=>new Promise<Response>(r=>{release=r;}));const pending=handleReturnPolicy({retailer:'Apple'}).catch(e=>e);await vi.advanceTimersByTimeAsync(3500);const settled=await pending;expect(settled.reason_code).toBe('POLICY_SOURCE_UNAVAILABLE');expect(settled.return_window_days).toBeNull();release(new Response(apple));await vi.advanceTimersByTimeAsync(1);expect(vi.mocked(saveReceipt).mock.calls[0][1]).not.toBe(apple);
});
it('storage failure does not certify policy',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(apple));vi.mocked(saveReceipt).mockRejectedValueOnce(Error('storage'));await expect(handleReturnPolicy({retailer:'Apple'})).rejects.toMatchObject({code:'RECEIPT_PERSIST_FAILED'});
});

it('start budget blocks21strequest without network',async()=>{
 const f=vi.fn(async()=>new Response(apple));vi.stubGlobal('fetch',f);for(let i=0;i<20;i++)await handleReturnPolicy({retailer:'Apple'});
 await expect(handleReturnPolicy({retailer:'Apple'})).rejects.toMatchObject({code:'POLICY_BUDGET'});expect(f).toHaveBeenCalledTimes(20);
});
it.each([403,429,500])('HTTP%s refusal is not retried or certified',async status=>{
 const f=vi.fn(async()=>new Response('unavailable',{status}));vi.stubGlobal('fetch',f);const out=await handleReturnPolicy({retailer:'Target US'});expect(out.reason_code).toBe('POLICY_SOURCE_UNAVAILABLE');expect(out.return_window_days).toBeNull();expect(out.verified).toBe(false);expect(f).toHaveBeenCalledTimes(1);
});
