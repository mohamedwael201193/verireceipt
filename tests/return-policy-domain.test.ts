import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {createHash} from 'node:crypto';
const dir=mkdtempSync('/tmp/return-policy-domain-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleReturnPolicy,resetReturnPolicyBudgetForTests} from '../src/handlers/returnPolicy';
import {policySections,pickSection,windowValues,roleWindows} from '../src/handlers/returnPolicyDomain';
import {__setLookupForTests} from '../src/handlers/ssrfGuard';
import {getReceiptEvidence} from '../src/core/storage';
// REAL BYTES: tests/fixtures/return-policy/thepihut-refund-policy-2026-12-03.html is the raw page served by
// https://thepihut.com/policies/refund-policy on 2026-12-03 (HTTP 200, 308246 bytes, sha256 b1d625716ec7... of the original bytes; the repo .gitattributes normalizes CRLF to LF on commit, so the stored copy hashes differently and the tests hash the stored copy). INJECTED: DNS is stubbed to a documentation
// address so the SSRF guard runs without the network, and fetch is stubbed per URL. SYNTHETIC EDITS are labelled where used.
const page=readFileSync(join(__dirname,'fixtures/return-policy/thepihut-refund-policy-2026-12-03.html'),'utf8');
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const REFUND='https://thepihut.com/policies/refund-policy',RETURN='https://thepihut.com/policies/return-policy';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
beforeEach(()=>{resetReturnPolicyBudgetForTests();__setLookupForTests((async()=>[{address:'93.184.216.34',family:4}]) as any);});
afterEach(()=>{vi.unstubAllGlobals();__setLookupForTests(null);});
const stub=(map:Record<string,Response|(()=>Response)>)=>{const urls:string[]=[];vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);urls.push(url);const r=map[url];if(!r)return new Response('not found',{status:404});return typeof r==='function'?r():r;});return urls;};
describe('section extraction on the real page',()=>{
  const secs=policySections(page);
  it('finds the change-of-mind section by its bold lead-in, with the full verbatim text',()=>{
    const p=pickSection(secs)!;expect(p.kind).toBe('change_of_mind');expect(p.section.heading).toBe('If you change your mind');
    expect(p.section.body).toContain('within 7 working days of receipt');expect(p.section.body).toContain('you have 28 calendar days to do so');
    expect(p.section.body).not.toContain('14 days');expect(p.section.body).not.toContain('Delivery Duty Unpaid');
  });
  it('windows from other sections are never combined (14, 14 working, 28 faulty stay out)',()=>{
    expect(windowValues(pickSection(secs)!.section.body)).toEqual([7,28]);
    expect(secs.map(s=>s.heading)).toContain('Items Faulty on Arrival');
  });
  it('window parsing: a single value, repeats of one value, and no value',()=>{
    expect(windowValues('return within 30 days. 30 days is firm.')).toEqual([30]);expect(windowValues('no number here')).toEqual([]);
    expect(windowValues('14 business days or 30 calendar days')).toEqual([14,30]);
  });
});
describe('handleReturnPolicy with a bare domain',()=>{
  it('real page: two windows by role give the send-back window (28 calendar days) as return_window_days, the notification deadline in the sentence, verbatim quote, verified true',async()=>{
    const urls=stub({[REFUND]:new Response(page)});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(urls).toEqual([REFUND]);
    expect(r.return_window_days).toBe(28);expect(r.window_basis).toContain('send-back window');expect(r.verified).toBe(true);expect(r.verdict).toBe('verified');expect(r.confidence).toBe(0.8);expect(r.window_values_in_section).toEqual([7,28]);
    expect(r.policy_quotes).toHaveLength(1);expect(r.policy_quotes[0]).toContain('within 7 working days of receipt');expect(r.policy_quotes[0]).toContain('you have 28 calendar days to do so');
    expect(r.conditions).toHaveLength(1);expect(r.conditions[0]).toContain('7 working days');expect(r.conditions[0]).toContain('Notification deadline');
    // Answer register: the window and its condition in one line, no raw URL (the URL stays in sources).
    expect(r.answer).toBe('thepihut.com: for a change-of-mind return you must tell them within 7 working days of receipt, and you then have 28 calendar days to send it back, at your own expense.');
    expect(r.answer).not.toContain('http');
    expect(r.page_sha256).toBe(sha(page));expect(r.source_url).toBe(REFUND);expect(typeof r.fetched_at).toBe('string');
    expect(r.receipt.raw_response_sha256).toBe(sha(page));
    const ev=await getReceiptEvidence(r.receipt.receipt_id);expect(sha(ev.evidence!.toString())).toBe(sha(page));
  });
  it('role is never decided by size: SYNTHETIC EDIT swapping the numbers gives the send-back window (7), not the inform one (28)',async()=>{
    const swapped=page.replace('within 7 working days of receipt','within 28 working days of receipt').replace('you have 28 calendar days to do so','you have 7 calendar days to do so');expect(swapped).not.toBe(page);
    stub({[REFUND]:new Response(swapped)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBe(7);expect(r.verified).toBe(true);expect(r.conditions[0]).toContain('Notification deadline');expect(r.conditions[0]).toContain('28 working days');
  });
  it('SYNTHETIC EDIT: both sentences inform-role stays null, verified false, original several-windows answer',async()=>{
    const both=page.replace('you have 28 calendar days to do so','you must tell us your decision and return within 28 calendar days');expect(both).not.toBe(page);
    stub({[REFUND]:new Response(both)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBeNull();expect(r.verified).toBe(false);expect(r.conditions).toEqual([]);
    expect(r.answer).toBe('thepihut.com: the change-of-mind section states several different windows (7, 28 days).');
  });
  it('SYNTHETIC EDIT: neither sentence inform-role stays null',async()=>{
    const none=page.replace('provided you inform us of your decision within 7 working days of receipt','within 7 working days of receipt');expect(none).not.toBe(page);
    stub({[REFUND]:new Response(none)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.return_window_days).toBeNull();expect(r.verified).toBe(false);
  });
  it('SYNTHETIC EDIT: two windows sharing one sentence stay null',async()=>{
    const shared=page.replace('within 7 working days of receipt.','within 7 working days of receipt or 28 calendar days to do so.').replace('you have 28 calendar days to do so','you can do so');expect(shared).not.toBe(page);
    stub({[REFUND]:new Response(shared)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.return_window_days).toBeNull();expect(r.verified).toBe(false);
  });
  it('roleWindows unit cases: three windows, equal numbers and a non-change-of-mind section never use the role rule',()=>{
    expect(roleWindows('Tell us within 7 days. Send back in 14 days. Refund in 30 days.')).toBeNull();
    expect(roleWindows('Tell us within 7 days. Send back in 7 working days.')).toBeNull();
    expect(roleWindows('Tell us within 7 days. Send back in 28 days.')).toMatchObject({inform:{days:7},other:{days:28}});
    expect(roleWindows('Send it back within 28 days. Notify us within 7 days.')).toMatchObject({inform:{days:7},other:{days:28}});
    expect(roleWindows('Send back in 28 days. Let us know within 7 days.')).toMatchObject({inform:{days:7}});
    expect(roleWindows('Tell us in 7 days or 28 days. Send back in 14 days.')).toBeNull();
  });
  it('a return or refund section (not change of mind) with two windows stays null even if role words are present',async()=>{
    stub({[REFUND]:new Response('<html><body><h2>Returns and refunds</h2><p>Tell us within 7 days. Send it back within 28 days.</p></body></html>')});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.return_window_days).toBeNull();expect(r.verified).toBe(false);
  });
  it('SYNTHETIC EDIT of the real page: one window in the change-of-mind section gives that number and a verified short answer',async()=>{
    const edited=page.replace(/within 7 working days of receipt/,'within the stated period of receipt');expect(edited).not.toBe(page);
    const edited2=edited.replace(/you have 28 calendar days to do so/,'you must do so promptly');expect(edited2).not.toBe(edited);
    const one=edited2.replace('within the stated period of receipt','within 14 days of receipt');
    stub({[REFUND]:new Response(one)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBe(14);expect(r.verified).toBe(true);expect(r.answer).toBe('thepihut.com: the change-of-mind return window is 14 days.');
  });
  // The regression a blanket swap would fail. Drop the send-back sentence so the change-of-mind section
  // states only "within 7 working days of receipt": one window, so the role rule (which needs two) never
  // fires and the number is the notification deadline itself, returned as it always was.
  it('a working-day inform window with no send-back clause returns that number: one window never reaches the role rule',async()=>{
    const only=page.replace(" Once you've informed us that you wish to return goods under the DSR, you have 28 calendar days to do so, at your own expense.","");expect(only).not.toBe(page);
    stub({[REFUND]:new Response(only)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBe(7);expect(r.verified).toBe(true);expect(r.window_values_in_section).toEqual([7]);
    expect(r.answer).toBe('thepihut.com: the change-of-mind return window is 7 days.');
  });
  it('falls through to the return-policy page when the refund page has no usable section',async()=>{
    const urls=stub({[REFUND]:new Response('not found',{status:404}),[RETURN]:new Response(page)});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(urls).toEqual([REFUND,RETURN]);expect(r.source_url).toBe(RETURN);
  });
  it('403 is an honest refusal with no bypass and no second request',async()=>{
    const urls=stub({[REFUND]:new Response('blocked',{status:403})});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(urls).toEqual([REFUND]);
    expect(r).toMatchObject({return_window_days:null,verified:false,data_status:'source_blocked_no_bypass',verdict:'unverified'});
  });
  it('429 is the same honest refusal',async()=>{
    const urls=stub({[REFUND]:new Response('slow down',{status:429})});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(urls).toHaveLength(1);expect(r.data_status).toBe('source_blocked_no_bypass');
  });
  it('an unreadable domain answers the one unverified line and nothing else',async()=>{
   vi.stubGlobal('fetch',async()=>new Response('<html>nothing here</html>'));
   const r:any=await handleReturnPolicy({retailer:'example-shop.com'});
   expect(r.answer).toBe('example-shop.com: the return window could not be verified.');
   expect(r.return_window_days).toBeNull();
   expect(r.verified).toBe(false);
  });
  it('a return-or-refund section with a stated window is a verified read, and its category is its own field',async()=>{
    // The allbirds shape: the section is not a change-of-mind section, but we read it, it states a window, and the
    // bytes are hashed and timestamped. verified must say so, and the category must not be able to demote it.
    stub({['https://allbirds.com/policies/refund-policy']:new Response('<html><body><h2>Returns and refunds</h2><p>You may return any item within 15 days from the date your order was delivered.</p></body></html>')});
    const r:any=await handleReturnPolicy({retailer:'allbirds.com'});
    expect(r.return_window_days).toBe(15);
    expect(r.verified).toBe(true);
    expect(r.verdict).toBe('verified');
    expect(r.policy_section_kind).toBe('return_refund');
    expect(typeof r.page_sha256).toBe('string');
    expect(typeof r.fetched_at).toBe('string');
  });
  it('a redirect is not followed, and no response means source_unavailable, never a claim about the site',async()=>{
    vi.stubGlobal('fetch',async()=>{throw new TypeError('redirect mode is set to error');});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.return_window_days).toBeNull();
    expect(r.data_status).toBe('source_unavailable');
    expect(r.answer).toBe('thepihut.com: the return window could not be verified.');
  });
  it('a 404 on both paths is a response, so the site is read and has no policy page: no_policy_section',async()=>{
    stub({});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBeNull();expect(r.data_status).toBe('no_policy_section');
  });
  it('SYNTHETIC EDIT: a qualified expense clause is dropped, never published unqualified',async()=>{
    const qual=page.replace('you have 28 calendar days to do so, at your own expense.','you have 28 calendar days to do so, at your own expense unless the item is faulty.');expect(qual).not.toBe(page);
    stub({[REFUND]:new Response(qual)});const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
    expect(r.return_window_days).toBe(28);
    expect(r.answer).not.toContain('at your own expense');
    expect(r.answer).toBe('thepihut.com: for a change-of-mind return you must tell them within 7 working days of receipt, and you then have 28 calendar days to send it back.');
  });
  it('a page with no return or refund section gives null, never an invented window',async()=>{
    stub({[REFUND]:new Response('<html><body><h2>About us</h2><p>We ship in 3 days.</p></body></html>'),[RETURN]:new Response('<html><body><p>nothing</p></body></html>')});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.return_window_days).toBeNull();expect(r.data_status).toBe('no_policy_section');
  });
  it('only fetches the retailer own host, only the two policy paths, nothing else',async()=>{
    const urls=stub({});await handleReturnPolicy({retailer:'thepihut.com'});
    expect(urls).toEqual([REFUND,RETURN]);
  });
  it('the reviewed US bindings are untouched: a brand name never takes the domain path',async()=>{
    const urls=stub({});const out:any=await handleReturnPolicy({retailer:'apple'});
    // Deliberate change: the binding path still owns this input, and a page it cannot confirm now answers an
    // abstention that names the failure instead of a 502. The domain path is still never taken.
    expect(out.return_window_days).toBeNull();expect(out.data_status).toBe('policy_unverified');expect(out.reason_code).toBeTruthy();
    expect(urls.every(u=>u.startsWith('https://www.apple.com/'))).toBe(true);
  });
  it('non-domain inputs (scheme, path, spaces, no dot, ip) never take the domain path',async()=>{
    for(const q of ['https://thepihut.com','thepihut.com/policies','the pihut','thepihut','127.0.0.1']){const urls=stub({});const r:any=await handleReturnPolicy({retailer:q});expect(urls.length).toBe(0);expect(r.data_status).toBe('coverage_only');}
  });
  it('six graded calls in a row all read the page (the SSRF guard does not apply the per-minute probe limit here); the shared budget still bounds volume',async()=>{
    stub({[REFUND]:()=>new Response(page)});
    for(let i=0;i<6;i++){const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(r.page_sha256).toBe(sha(page));}
    for(let i=0;i<14;i++)await handleReturnPolicy({retailer:'thepihut.com'});
    await expect(handleReturnPolicy({retailer:'thepihut.com'})).rejects.toMatchObject({code:'POLICY_BUDGET'});
  });
  it('a private host is refused by the guard with no fetch',async()=>{
    __setLookupForTests((async()=>[{address:'10.0.0.5',family:4}]) as any);const urls=stub({});
    const r:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(urls).toHaveLength(0);expect(r.return_window_days).toBeNull();
  });
});
// Merge-commit additions (Brief 15 x 16b interaction; reviewer nit on 16c).
describe('merge: checked_at opt-out and the cancel role word',()=>{
  it('both domain-path envelopes (answer and refusal) carry no checked_at, as the other return-policy sites',async()=>{
    stub({[REFUND]:new Response(page)});const ok:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(ok).not.toHaveProperty('checked_at');expect(ok.receipt.fetched_at).toBeTruthy();
    stub({[REFUND]:new Response('blocked',{status:403})});const no:any=await handleReturnPolicy({retailer:'thepihut.com'});expect(no.data_status).toBe('source_blocked_no_bypass');expect(no).not.toHaveProperty('checked_at');
  });
  it('SYNTHETIC EDIT: "cancel" alone marks the inform-role sentence',()=>{
    expect(roleWindows('You may cancel within 7 days. Send it back within 28 days.')).toMatchObject({inform:{days:7},other:{days:28}});
    expect(roleWindows('Send it back within 28 days. You may cancel within 7 days.')).toMatchObject({inform:{days:7},other:{days:28}});
    expect(roleWindows('You may cancel within 7 days. Send it back within 28 days or cancel.')).toBeNull();
  });
});
