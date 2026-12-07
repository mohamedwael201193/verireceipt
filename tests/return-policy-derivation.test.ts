import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleReturnPolicy,resetReturnPolicyBudgetForTests,deriveRetailer,categoryCarveout} from '../src/handlers/returnPolicy';
const walmart=readFileSync('tests/fixtures/return-policy/walmart.html','utf8');
const apple=readFileSync('tests/fixtures/return-policy/apple.html','utf8');
const llbean=readFileSync('tests/fixtures/return-expanded/llbean.html','utf8');
const macys=readFileSync('tests/fixtures/return-expanded/macys.html','utf8');
const gamestop=readFileSync('tests/fixtures/return-expanded/gamestop.html','utf8');
const target=readFileSync('tests/fixtures/return-policy/target.html','utf8');
const bestBuy=readFileSync('tests/fixtures/return-expanded/best-buy.html','utf8');
beforeEach(()=>{resetReturnPolicyBudgetForTests();vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-24T17:00:00Z'));});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.clearAllMocks();});

it('a question naming a bound retailer answers that retailer instead of coverage_only',async()=>{
 const f=vi.fn(async()=>new Response(walmart));vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is Walmart return policy for furniture?'});
 expect(out.retailer).toBe('Walmart US');
 expect(out.return_window_days).toBe(90);
 expect(out.verified).toBe(true);
 expect(out.category_hint).toBe('furniture');
 expect(out.retailer_derived_from).toBe('what is walmart return policy for furniture?');
 expect(f).toHaveBeenCalledTimes(1);
 expect(vi.mocked(saveReceipt).mock.calls[0][1]).toBe(walmart);
});

it.each([
 ["How long is Target's return window?",'Target US',90,target],
 ['What is Best Buy return policy?','Best Buy US',15,bestBuy],
 ['tell me the walmart return policy','Walmart US',90,walmart],
 ['walmart return policy','Walmart US',90,walmart],
])('derives %s',async(retailer,name,days,raw)=>{
 vi.stubGlobal('fetch',async()=>new Response(raw as string));
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.return_window_days).toBe(days);
 expect(out.verified).toBe(true);
});

it('the canonical shape is untouched: no derivation fields and the same window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(walmart));
 const out=await handleReturnPolicy({retailer:'walmart'});
 expect(out.return_window_days).toBe(90);
 expect(out).not.toHaveProperty('category_hint');
 expect(out).not.toHaveProperty('retailer_derived_from');
});

it.each([
 'walmart.ca return policy',
 'target.com.au return policy',
 'Walmart Spain return policy',
 'Walmart return policy in Toronto',
 "Walmart or Kroger's return policy",
 "Walmart return policy better than Kroger's",
 "Walmart return policy instead of Kroger's",
 'Walmart return policy compared to Zappos',
 'Walmart and Target return policy',
 'What is Amazon return policy for electronics?',
 'walmart electronics return policy',
 'does walmart accept returns for electronics after 90 days',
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
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is Walmart return policy for electronics?'});
 expect(out.return_window_days).toBeNull();
 expect(out.verified).toBe(false);
 expect(out.data_status).toBe('policy_category_carveout');
 expect(out.reason_code).toBe('POLICY_CATEGORY_CARVEOUT');
 expect(out.category_hint).toBe('electronics');
 expect(String(out.answer)).toContain('30 days for consumer electronics');
 expect(String(out.answer)).not.toContain('standard return window 90 days');
 expect((out.conditions as string[])[0]).toContain('consumer electronics');
 expect(f).not.toHaveBeenCalled();
});

it('a category the conditions do not carve out keeps the general window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(walmart));
 const out=await handleReturnPolicy({retailer:'What is Walmart return policy for furniture?'});
 expect(out.return_window_days).toBe(90);
 const fake={conditions:['Electronics and limited-time collections have separate policies.']} as any;
 expect(categoryCarveout(fake,'electronics')).toContain('Electronics');
 expect(categoryCarveout(fake,'furniture')).toBeNull();
});

it('deriveRetailer is the single gate and refuses on its own',()=>{
 expect(deriveRetailer('What is Walmart return policy for electronics?')).toEqual({key:'walmart',category_hint:'electronics'});
 expect(deriveRetailer('walmart')).toBeNull();
 expect(deriveRetailer('Amazon return policy')).toBeNull();
 expect(deriveRetailer('Walmart return policy in Canada')).toBeNull();
 expect(deriveRetailer('walmart.com return policy')).toBeNull();
});

// The category slot was the country blacklist one word over: "for Spain", "for Toronto" and "for best buy" all
// fit the grammar and served Walmart US 90 days. Retail categories are a closed vocabulary, so the slot takes a
// word from it and nothing else.
it.each([
 'Walmart return policy for Spain',
 'Walmart return policy for Canada',
 'Walmart return policy for Toronto',
 'Walmart return policy for best buy',
 'Walmart return policy for target',
 'Walmart return policy for china',
 'Walmart return policy for kroger',
 'Walmart return policy for electronics in Spain',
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
 expect(deriveRetailer('Walmart return policy for furniture')).toEqual({key:'walmart',category_hint:'furniture'});
 expect(deriveRetailer('Walmart return policy for appliances')).toEqual({key:'walmart',category_hint:'appliances'});
 expect(deriveRetailer('Walmart return policy for appliance')).toEqual({key:'walmart',category_hint:'appliance'});
 expect(deriveRetailer('Walmart return policy for sporting goods')).toEqual({key:'walmart',category_hint:'sporting goods'});
 expect(deriveRetailer('Walmart return policy for Spain')).toBeNull();
 expect(deriveRetailer('Walmart return policy for Toronto')).toBeNull();
 expect(deriveRetailer('Walmart return policy for best buy')).toBeNull();
 expect(deriveRetailer('Walmart return policy for target')).toBeNull();
});

// Singular and plural have to reach the same condition sentence, or the general window is served for a category
// the retailer itself carves out: "for phone" served 90 against "14 days for most wireless phones".
it.each([
 ['Walmart','phone','phones','wireless phones'],
 ['Walmart','appliance','appliances','major appliances'],
 ['Target','card','cards','gift cards'],
 ['GameStop','laptop','laptops','laptops'],
 ['Samsung','tv','tvs','tvs'],
 ['Samsung','television','televisions','tvs'],
])('singular and plural reach the same carve-out sentence: %s for %s / %s',async(retailer,one,many,phrase)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const single=await handleReturnPolicy({retailer:`${retailer} return policy for ${one}`});
 const plural=await handleReturnPolicy({retailer:`${retailer} return policy for ${many}`});
 expect(single.data_status).toBe('policy_category_carveout');
 expect(plural.data_status).toBe('policy_category_carveout');
 expect(single.conditions).toEqual(plural.conditions);
 expect(String((single.conditions as string[])[0]).toLowerCase()).toContain(phrase);
 expect(String(single.answer)).not.toContain('standard return window');
 expect(f).not.toHaveBeenCalled();
});

it('quotes the condition sentence whose subject is the category, not one that merely mentions it',async()=>{
 vi.stubGlobal('fetch',vi.fn());
 const out=await handleReturnPolicy({retailer:'Target return policy for cards'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String(out.answer)).toContain('Gift cards, trading cards, digital downloads and open breast pumps are among final-sale items.');
 expect(String(out.answer)).not.toContain('Membership or card extensions');
});

// A rule's terms have to reach every word its own conditions use for the category, including the wider class:
// Walmart gives consumer electronics 30 days, so a TV or a laptop question may not take its 90.
it.each([
 ['Walmart return policy for tv','consumer electronics'],
 ['Walmart return policy for laptop','consumer electronics'],
 ['Target return policy for tv','separate policies'],
 ['Costco return policy for tv','90-day window'],
])('a category filed under a broader class abstains: %s',async(retailer,phrase)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String((out.conditions as string[])[0]).toLowerCase()).toContain(phrase);
 expect(f).not.toHaveBeenCalled();
});

// The words the reviewed conditions use that the first vocabulary missed.
it.each(['iphone','ipad','dyson','optical','hearing','luxury','marketplace'])('the category slot accepts %s',(word)=>{
 expect(deriveRetailer(`Walmart return policy for ${word}`)).not.toBeNull();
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

it('a category no condition sentence covers under any word keeps its general window',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(bestBuy));
 const out=await handleReturnPolicy({retailer:'Best Buy return policy for cameras'});
 expect(out.data_status).toBeUndefined();
 expect(out.return_window_days).toBe(15);
 expect(out.category_hint).toBe('cameras');
});

it('an exception named for the category abstains',async()=>{
 vi.stubGlobal('fetch',vi.fn());
 const out=await handleReturnPolicy({retailer:'Walmart return policy for dyson'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(String((out.conditions as string[])[0])).toContain('Dyson');
});

// A name that needs an apostrophe or no space used to be rewritten only when it was the whole input or carried
// a US suffix, so "L.L.Bean return policy for clothing" answered coverage_only about a retailer we bind.
it('a retailer name normalises wherever it appears in the sentence',async()=>{
 const f=vi.fn(async()=>new Response(llbean));vi.stubGlobal('fetch',f);
 const derived=await handleReturnPolicy({retailer:'L.L.Bean return policy for clothing'});
 expect(derived.retailer).toBe('L.L.Bean US');
 expect(derived.category_hint).toBe('clothing');
 expect(derived.verified).toBe(true);
 expect(derived).not.toHaveProperty('data_status');
 const canonical=await handleReturnPolicy({retailer:'llbean'});
 expect(canonical.retailer).toBe('L.L.Bean US');
 expect(canonical.verified).toBe(true);
 expect(canonical).not.toHaveProperty('category_hint');
 const withUs=await handleReturnPolicy({retailer:'L.L.Bean US'});
 expect(withUs.retailer).toBe('L.L.Bean US');
 expect(withUs.verified).toBe(true);
 expect(f).toHaveBeenCalledTimes(3);
});

it('the same rewrite carries the other apostrophe name through a sentence',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(macys));
 const out=await handleReturnPolicy({retailer:'Macys return policy for clothing'});
 expect(out.retailer).toBe('Macys US');
 expect(out.return_window_days).toBe(30);
 expect(out.verified).toBe(true);
});

// "Walmart US return policy" is a shape a person writes. The exact alias "walmart us" was accepted and the
// sentence was not, so one optional us/usa token is allowed between the name and the return phrase.
it.each([
 ['Walmart US return policy','Walmart US',90],
 ['Walmart USA return policy for furniture','Walmart US',90],
])('a US suffix between the name and the phrase still derives: %s',async(retailer,name,days)=>{
 vi.stubGlobal('fetch',async()=>new Response(walmart));
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.verified).toBe(true);
 expect(out.return_window_days).toBe(days);
});

it('a US suffix does not stop a carve-out from being found',async()=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const out=await handleReturnPolicy({retailer:'What is the Walmart US return policy for electronics?'});
 expect(out.data_status).toBe('policy_category_carveout');
 expect(f).not.toHaveBeenCalled();
});

it('L.L.Bean US return policy answers the bound retailer',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(llbean));
 const out=await handleReturnPolicy({retailer:'L.L.Bean US return policy'});
 expect(out.retailer).toBe('L.L.Bean US');
 expect(out.verified).toBe(true);
 expect(out.return_window_days).toBeNull();
});

// "for a phone", "for my laptop", "for the television": one leading article or possessive, dropped before the
// vocabulary is consulted, and the same carve-out sentence as the bare form.
it.each([
 ['Walmart return policy for phone','Walmart return policy for a phone'],
 ['Walmart return policy for laptop','Walmart return policy for my laptop'],
 ['Walmart return policy for television','Walmart return policy for the television'],
])('%s and %s reach the same answer',async(bare,withArticle)=>{
 const f=vi.fn();vi.stubGlobal('fetch',f);
 const a=await handleReturnPolicy({retailer:bare});
 const b=await handleReturnPolicy({retailer:withArticle});
 expect(b.data_status).toBe('policy_category_carveout');
 expect(b.conditions).toEqual(a.conditions);
 expect(b.category_hint).toBe(a.category_hint);
 expect(String((b.conditions as string[])[0]).toLowerCase()).toContain('consumer electronics');
 expect(f).not.toHaveBeenCalled();
});

// "What is <retailer> return policy?" is the most likely sentence in this intent, and the alias rewrite was
// anchored to the start of the input, so the scaffold defeated it for the two names that need rewriting.
it.each([
 ['What is Macys return policy?','Macys US',30,macys],
 ['What is L.L.Bean return policy?','L.L.Bean US',null,llbean],
])('the scaffolded form answers the bound retailer: %s',async(retailer,name,days,raw)=>{
 vi.stubGlobal('fetch',async()=>new Response(raw as string));
 const out=await handleReturnPolicy({retailer});
 expect(out.retailer).toBe(name);
 expect(out.verified).toBe(true);
 expect(out.return_window_days).toBe(days);
});

it('the canonical forms of those two names are unchanged',async()=>{
 vi.stubGlobal('fetch',async()=>new Response(macys));
 const macysOut=await handleReturnPolicy({retailer:"macy's"});
 expect(macysOut.retailer).toBe('Macys US');
 expect(macysOut.return_window_days).toBe(30);
 vi.stubGlobal('fetch',async()=>new Response(llbean));
 const bean=await handleReturnPolicy({retailer:'llbean'});
 expect(bean.retailer).toBe('L.L.Bean US');
 expect(bean.verified).toBe(true);
 expect(bean).not.toHaveProperty('category_hint');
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
