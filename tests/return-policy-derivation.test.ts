import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleReturnPolicy,resetReturnPolicyBudgetForTests,deriveRetailer,categoryCarveout} from '../src/handlers/returnPolicy';
const apple=readFileSync('tests/fixtures/return-policy/apple.html','utf8');
const llbean=readFileSync('tests/fixtures/return-expanded/llbean.html','utf8');
const macys=readFileSync('tests/fixtures/return-expanded/macys.html','utf8');
const gamestop=readFileSync('tests/fixtures/return-expanded/gamestop.html','utf8');
const target=readFileSync('tests/fixtures/return-policy/target.html','utf8');
const bestBuy=readFileSync('tests/fixtures/return-expanded/best-buy.html','utf8');
const samsung=readFileSync('tests/fixtures/return-expanded/samsung.html','utf8');
const costco=readFileSync('tests/fixtures/return-policy/costco.html','utf8');
const FIX:Record<string,string>={Target:target,GameStop:gamestop,Samsung:samsung,Costco:costco};
beforeEach(()=>{resetReturnPolicyBudgetForTests();vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T17:00:00Z'));});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.clearAllMocks();});

it('a question naming a bound retailer answers that retailer instead of coverage_only',async()=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is Target return policy for furniture?'});
 expect(out.retailer).toBe('Target US');
 expect(out.return_window_days).toBe(90);
 expect(out.verified).toBe(true);
 expect(out.category_hint).toBe('furniture');
 expect(out.retailer_derived_from).toBe('what is target return policy for furniture?');
 expect(f).toHaveBeenCalledTimes(1);
 expect(vi.mocked(saveReceipt).mock.calls[0][1]).toBe(target);
});

it.each([
 ["How long is Target's return window?",'Target US',90,target],
 ['tell me the target return policy','Target US',90,target],
 ['target return policy','Target US',90,target],
])('derives %s',async(retailer,name,days,raw)=>{
 vi.stubGlobal('fetch',async()=>new Response(raw as string));
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.return_window_days).toBe(days);
 expect(out.verified).toBe(true);
});

it('the canonical shape is untouched: no derivation fields and the same window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(target));
 const out=await handleReturnPolicy({retailer:'target'});
 expect(out.return_window_days).toBe(90);
 expect(out).not.toHaveProperty('category_hint');
 expect(out).not.toHaveProperty('retailer_derived_from');
});

it.each([
 'target.ca return policy',
 'target.com.au return policy',
 'Target Spain return policy',
 'Target return policy in Toronto',
 "Target or Kroger's return policy",
 "Target return policy better than Kroger's",
 "Target return policy instead of Kroger's",
 'Target return policy compared to Zappos',
 'Target and Target return policy',
 'What is Amazon return policy for electronics?',
 'target electronics return policy',
 'does target accept returns for electronics after 90 days',
 'best buy evil',
 'Etsy seller30days',
 'Apple for a phone',
 'return policy',
])('never guesses a retailer for %s',async(retailer)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer});
 expect(out.return_window_days).toBeNull();
 expect(out.verified).toBe(false);
 expect(out.data_status).toBe('coverage_only');
 expect(out).not.toHaveProperty('category_hint');
 expect(f).not.toHaveBeenCalled();
});

it('a category the retailer conditions carve out abstains and names the carve-out',async()=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is Target return policy for electronics?'});
 expect(out.return_window_days).toBeNull();
 expect(out.verified).toBe(false);
 expect(out.data_status).toBe('policy_category_carveout');
 expect(out.reason_code).toBe('POLICY_CATEGORY_CARVEOUT');
 expect(out.category_hint).toBe('electronics');
 expect(String(out.answer)).toContain('Electronics and limited-time collections have separate policies');
 expect(String(out.answer)).not.toContain('the return window is 90 days');
 expect((out.conditions as string[])[0]).toContain('Electronics and limited-time collections');
 expect(f).toHaveBeenCalledTimes(1);
});

it('a category the conditions do not carve out keeps the general window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(target));
 const out=await handleReturnPolicy({retailer:'What is Target return policy for furniture?'});
 expect(out.return_window_days).toBe(90);
 const fake={conditions:['Electronics and limited-time collections have separate policies.']} as any;
 expect(categoryCarveout(fake,'electronics')).toContain('Electronics');
 expect(categoryCarveout(fake,'furniture')).toBeNull();
});

it('deriveRetailer is the single gate and refuses on its own',()=>{
 expect(deriveRetailer('What is Target return policy for electronics?')).toEqual({key:'target',category_hint:'electronics'});
 expect(deriveRetailer('target')).toBeNull();
 expect(deriveRetailer('Amazon return policy')).toBeNull();
 expect(deriveRetailer('Target return policy in Canada')).toBeNull();
 expect(deriveRetailer('target.com return policy')).toBeNull();
});

// The category slot was the country blacklist one word over: "for Spain", "for Toronto" and "for best buy" all
// fit the grammar and served Target US 90 days. Retail categories are a closed vocabulary, so the slot takes a
// word from it and nothing else.
it.each([
 'Target return policy for Spain',
 'Target return policy for Canada',
 'Target return policy for Toronto',
 'Target return policy for best buy',
 'Target return policy for target',
 'Target return policy for china',
 'Target return policy for kroger',
 'Target return policy for electronics in Spain',
])('a place or a second retailer in the category slot refuses: %s',async(retailer)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer});
 expect(out.return_window_days).toBeNull();
 expect(out.verified).toBe(false);
 expect(out.data_status).toBe('coverage_only');
 expect(out).not.toHaveProperty('category_hint');
 expect(f).not.toHaveBeenCalled();
});

it('the category slot takes a curated retail category, singular or plural',()=>{
 expect(deriveRetailer('Target return policy for furniture')).toEqual({key:'target',category_hint:'furniture'});
 expect(deriveRetailer('Target return policy for appliances')).toEqual({key:'target',category_hint:'appliances'});
 expect(deriveRetailer('Target return policy for appliance')).toEqual({key:'target',category_hint:'appliance'});
 expect(deriveRetailer('Target return policy for sporting goods')).toEqual({key:'target',category_hint:'sporting goods'});
 expect(deriveRetailer('Target return policy for Spain')).toBeNull();
 expect(deriveRetailer('Target return policy for Toronto')).toBeNull();
 expect(deriveRetailer('Target return policy for best buy')).toBeNull();
 expect(deriveRetailer('Target return policy for target')).toBeNull();
});

// Singular and plural have to reach the same condition sentence, or the general window is served for a category
// the retailer itself carves out: "for phone" served 90 against "14 days for most wireless phones".
// The vehicle is Target because it is an active binding with a real carve-out; the rows name categories
// Target's own conditions carve out. Walmart's phone and appliance rows left with the Walmart binding, which
// is dark until its page can be read again.
it.each([
 ['Target','card','cards','gift cards'],
 ['Target','tv','tvs','electronics'],
 ['GameStop','laptop','laptops','laptops'],
 ['Samsung','tv','tvs','tvs'],
 ['Samsung','television','televisions','tvs'],
])('singular and plural reach the same carve-out sentence: %s for %s / %s',async(retailer,one,many,phrase)=>{
 // A carve-out is answered only from the page this call confirmed, so the page has to be stubbed.
 const f=vi.fn(async()=>new Response(FIX[retailer]));vi.stubGlobal('fetch',f);
 const single=await handleReturnPolicy({retailer:`${retailer} return policy for ${one}`});
 const plural=await handleReturnPolicy({retailer:`${retailer} return policy for ${many}`});
 expect(single.data_status).toBe('policy_category_carveout');
 expect(plural.data_status).toBe('policy_category_carveout');
 expect(single.conditions).toEqual(plural.conditions);
 expect(String((single.conditions as string[])[0]).toLowerCase()).toContain(phrase);
 expect(String(single.answer)).not.toContain('the return window is 90 days');
 expect(f).toHaveBeenCalledTimes(2);
});

it('quotes the condition sentence whose subject is the category, not one that merely mentions it',async()=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'Target return policy for cards'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String(out.answer)).toContain('Gift cards, trading cards, digital downloads and open breast pumps are among final-sale items.');
 expect(String(out.answer)).not.toContain('Membership or card extensions');
});

// A rule's terms have to reach every word its own conditions use for the category, including the wider class:
// Target gives consumer electronics 30 days, so a TV or a laptop question may not take its 90.
// A carve-out is answered only from the page this call confirmed, so the page is stubbed and the phrase is
// the sentence the retailer's own conditions carry.
it.each([
 ['Target return policy for tv','electronics'],
 ['Target return policy for laptop','electronics'],
 ['Target return policy for tv','separate policies'],
 ['Costco return policy for tv','90-day window'],
])('a category filed under a broader class abstains: %s',async(retailer,phrase)=>{
 const f=vi.fn(async()=>new Response(FIX[retailer.split(' ')[0]]));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String((out.conditions as string[])[0]).toLowerCase()).toContain(phrase);
 expect(f).toHaveBeenCalledTimes(1);
});

// The words the reviewed conditions use that the first vocabulary missed.
it.each(['iphone','ipad','dyson','optical','hearing','luxury','marketplace'])('the category slot accepts %s',(word)=>{
 expect(deriveRetailer(`Target return policy for ${word}`)).not.toBeNull();
});

it('a sentence that only mentions the category without a different rule keeps the general window',async()=>{
 const f=vi.fn(async()=>new Response(apple));
 vi.stubGlobal('fetch',f);
 for(const word of ['iphone','ipad','laptop']){
  const out=await handleReturnPolicy({retailer:`Apple return policy for ${word}`});
  expect(out.data_status).toBeUndefined();
  expect(out.return_window_days).toBe(14);
  expect(out.verified).toBe(true);
 }
 expect(f).toHaveBeenCalledTimes(3);
});

// Vehicle moved from Best Buy to Target: Best Buy is dark until its page can be read again, and the subject
// here is that a category no condition covers keeps the general window.
it('a category no condition sentence covers under any word keeps its general window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(target));
 const out=await handleReturnPolicy({retailer:'Target return policy for furniture'});
 expect(out.data_status).toBeUndefined();
 expect(out.return_window_days).toBe(90);
 expect(out.category_hint).toBe('furniture');
});

it('an exception named for the category abstains',async()=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'Target return policy for gift card'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String((out.conditions as string[])[0])).toContain('Gift cards');
});

// A name that needs an apostrophe or no space used to be rewritten only when it was the whole input or carried
// a US suffix, so "L.L.Bean return policy for clothing" answered coverage_only about a retailer we bind.
// L.L.Bean is dark until its page can be read again, so every shape here asserts that the name resolves and
// that the answer is the unverified line. The window assertions return with the pin.
it('a retailer name normalises wherever it appears in the sentence',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const derived=await handleReturnPolicy({retailer:'L.L.Bean return policy for clothing'});
 expect(derived.retailer).toBe('L.L.Bean US');
 expect(derived.category_hint).toBe('clothing');
 expect(derived.verified).toBe(false);
 expect(derived.answer).toBe('L.L.Bean US: the return window could not be verified.');
 const canonical=await handleReturnPolicy({retailer:'llbean'});
 expect(canonical.retailer).toBe('L.L.Bean US');
 expect(canonical.verified).toBe(false);
 expect(canonical).not.toHaveProperty('category_hint');
 const withUs=await handleReturnPolicy({retailer:'L.L.Bean US'});
 expect(withUs.retailer).toBe('L.L.Bean US');
 expect(withUs.verified).toBe(false);
 expect(f).not.toHaveBeenCalled();
});

// Macys is dark until its page can be read again (403 on 2026-12-14), so the rewrite is asserted through the
// retailer name it resolves to and the answer is the unverified line. The window assertion returns with the pin.
it('the same rewrite carries the other apostrophe name through a sentence',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'Macys return policy for clothing'});
 expect(out.retailer).toBe('Macys US');
 expect(out.return_window_days).toBeNull();
 expect(out.verified).toBe(false);
 expect(out.reason_code).toBe('POLICY_REVIEW_EXPIRED');
 expect(out.answer).toBe('Macys US: the return window could not be verified.');
 expect(f).not.toHaveBeenCalled();
});

// "Target US return policy" is a shape a person writes. The exact alias "target us" was accepted and the
// sentence was not, so one optional us/usa token is allowed between the name and the return phrase.
it.each([
 ['Target US return policy','Target US',90],
 ['Target USA return policy for furniture','Target US',90],
])('a US suffix between the name and the phrase still derives: %s',async(retailer,name,days)=>{
 vi.stubGlobal('fetch',async()=>new Response(target));
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.verified).toBe(true);
 expect(out.return_window_days).toBe(days);
});

it('a US suffix does not stop a carve-out from being found',async()=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is the Target US return policy for electronics?'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(f).toHaveBeenCalledTimes(1);
});

// L.L.Bean is dark until its page can be read again (a 2KB stub on 2026-12-14, markers absent), so the alias
// resolves and the answer is the unverified line.
it('L.L.Bean US return policy answers the bound retailer',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'L.L.Bean US return policy'});
 expect(out.retailer).toBe('L.L.Bean US');
 expect(out.verified).toBe(false);
 expect(out.return_window_days).toBeNull();
 expect(out.answer).toBe('L.L.Bean US: the return window could not be verified.');
 expect(f).not.toHaveBeenCalled();
});

// "for a phone", "for my laptop", "for the television": one leading article or possessive, dropped before the
// vocabulary is consulted, and the same carve-out sentence as the bare form.
it.each([
 ['Target return policy for phone','Target return policy for a phone'],
 ['Target return policy for laptop','Target return policy for my laptop'],
 ['Target return policy for television','Target return policy for the television'],
])('%s and %s reach the same answer',async(bare,withArticle)=>{
 const f=vi.fn(async()=>new Response(target));vi.stubGlobal('fetch',f);
 const a=await handleReturnPolicy({retailer:bare});
 const b=await handleReturnPolicy({retailer:withArticle});
 expect(b.data_status).toBe('policy_category_carveout');
 expect(b.conditions).toEqual(a.conditions);
 expect(b.category_hint).toBe(a.category_hint);
 expect(String((b.conditions as string[])[0]).toLowerCase()).toContain('electronics');
 expect(f).toHaveBeenCalledTimes(2);
});

// "What is <retailer> return policy?" is the most likely sentence in this intent, and the alias rewrite was
// anchored to the start of the input, so the scaffold defeated it for the two names that need rewriting.
it.each([
 ['What is Macys return policy?','Macys US',30,macys],
 ['What is L.L.Bean return policy?','L.L.Bean US',null,llbean],
// Both names are dark on 2026-12-14, so the scaffold assertion is that the name resolves and the answer is the
// unverified line. Restore the window assertions when either pin is re-reviewed.
])('the scaffolded form answers the bound retailer: %s',async(retailer,name,_days,_raw)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.verified).toBe(false);
 expect(out.return_window_days).toBeNull();
 expect(out.answer).toBe(`${name}: the return window could not be verified.`);
 expect(f).not.toHaveBeenCalled();
});

it('the canonical forms of those two names are unchanged',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const macysOut=await handleReturnPolicy({retailer:"macy's"});
 expect(macysOut.retailer).toBe('Macys US');
 expect(macysOut.return_window_days).toBeNull();
 expect(macysOut.answer).toBe('Macys US: the return window could not be verified.');
 const bean=await handleReturnPolicy({retailer:'llbean'});
 expect(bean.retailer).toBe('L.L.Bean US');
 expect(bean.verified).toBe(false);
 expect(bean).not.toHaveProperty('category_hint');
 expect(f).not.toHaveBeenCalled();
});

// A sentence that restates the retailer's own general window is not a carve-out: GameStop's "15 days ...
// unworn apparel with tags" is the 15 days the object already serves.
it('a sentence stating the retailer\'s own window does not abstain, a differing one does',async()=>{
 const f=vi.fn(async()=>new Response(gamestop));
 vi.stubGlobal('fetch',f);
 const clothing=await handleReturnPolicy({retailer:'GameStop return policy for clothing'});
 expect(clothing.data_status).toBeUndefined();
 expect(clothing.return_window_days).toBe(15);
 expect(clothing.verified).toBe(true);
 const accessories=await handleReturnPolicy({retailer:'GameStop return policy for accessories'});
 expect(accessories.data_status).toBe('policy_category_carveout');
 expect(String((accessories.conditions as string[])[0])).toContain('7 days');
});
