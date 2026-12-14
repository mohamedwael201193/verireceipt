import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/return-policy-redirect-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleReturnPolicy,resetReturnPolicyBudgetForTests} from '../src/handlers/returnPolicy';
import {redirectAllowed} from '../src/handlers/returnPolicyDomain';
import {__setLookupForTests} from '../src/handlers/ssrfGuard';
// REAL BYTES: the same retained thepihut.com refund page the domain tests use. INJECTED: DNS is stubbed to a
// documentation address so the SSRF guard runs without the network; fetch is stubbed per URL and HONOURS the
// redirect mode the way the platform does, so a 301 with redirect:'error' throws and with 'manual' is returned.
const page=readFileSync(join(__dirname,'fixtures/return-policy/thepihut-refund-policy-2026-12-03.html'),'utf8');
const APEX='https://thepihut.com/policies/refund-policy',WWW='https://www.thepihut.com/policies/refund-policy';
type Entry={status:number;location?:string;body?:string};
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
beforeEach(()=>{resetReturnPolicyBudgetForTests();__setLookupForTests((async()=>[{address:'93.184.216.34',family:4}]) as any);});
afterEach(()=>{vi.unstubAllGlobals();__setLookupForTests(null);});
const stub=(map:Record<string,Entry>)=>{
 const urls:string[]=[];
 vi.stubGlobal('fetch',async(u:unknown,init:unknown)=>{
  const url=String(u);urls.push(url);
  const e=map[url];
  if(!e)return new Response('not found',{status:404});
  const mode=(init as {redirect?:string}|undefined)?.redirect;
  if(e.location){if(mode==='error')throw new TypeError('unexpected redirect');return new Response('',{status:e.status,headers:{location:e.location}});}
  return new Response(e.body??'',{status:e.status});
 });
 return urls;
};
describe('the one redirect hop the domain path follows',()=>{
 it('apex to www is followed and the page read there is what the number is attested to',async()=>{
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(r.answer).toBe('thepihut.com: for a change-of-mind return you must tell them within 7 working days of receipt, and you then have 28 calendar days to send it back, at your own expense.');
  expect(r.return_window_days).toBe(7);expect(r.verified).toBe(true);
  expect(r.source_url).toBe(WWW);
  expect(r.requested_url).toBe(APEX);
  expect(r.receipt.upstream_url).toBe(WWW);
  expect(urls).toEqual([APEX,WWW]);
 });
 it('www to apex is followed the same way',async()=>{
  const W='https://www.example-shop.com/policies/refund-policy',A='https://example-shop.com/policies/refund-policy';
  const urls=stub({[W]:{status:308,location:A},[A]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'www.example-shop.com'});
  expect(r.return_window_days).toBe(7);expect(r.source_url).toBe(A);expect(urls).toEqual([W,A]);
 });
 it('a redirect to a different registrable domain is not followed, and the answer is the one unverified line',async()=>{
  const EVIL='https://evil.example/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:EVIL},[EVIL]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(EVIL);
  expect(r.answer).toBe('thepihut.com: the return window could not be verified.');
  expect(r.return_window_days).toBeNull();expect(r.data_status).toBe('source_unavailable');
 });
 it('an http downgrade is never requested, and one that also changes the host is refused outright',async()=>{
  // A same-host downgrade is retried once as the https form of the same URL, which is covered in the https-upgrade
  // suite. This case is a downgrade to a host we never asked for, so nothing is substituted and nothing is fetched.
  const PLAIN='http://elsewhere.example/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:PLAIN},[PLAIN]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(PLAIN);expect(urls).not.toContain('https://elsewhere.example/policies/refund-policy');
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a three-hop chain stops at the second hop and reports the refusal',async()=>{
  // Every host here is one the rule allows on its own, so this isolates the chain bound from the host rule:
  // apex to www to apex to www. Two hops are taken, the third is refused, and the page is never reached.
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:301,location:APEX}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls.slice(0,3)).toEqual([APEX,WWW,APEX]);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a second hop to a different registrable domain is refused',async()=>{
  const MID='https://www.thepihut.com/policies/refund-policy',EVIL='https://evil.example/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:MID},[MID]:{status:301,location:EVIL},[EVIL]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(EVIL);expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a second hop that downgrades to a different host is refused',async()=>{
  const MID='https://www.thepihut.com/policies/refund-policy',PLAIN='http://elsewhere.example/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:MID},[MID]:{status:301,location:PLAIN}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(PLAIN);expect(urls).not.toContain('https://elsewhere.example/policies/refund-policy');
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a redirect to a non-www subdomain of the same site is refused',async()=>{
  const CHECKOUT='https://us.checkout.thepihut.com/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:CHECKOUT},[CHECKOUT]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(CHECKOUT);expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a redirect that changes the path on the same host follows and reads, and the receipt names the page read',async()=>{
  const OTHER='https://www.thepihut.com/pages/refund-policy';
  const urls=stub({[APEX]:{status:301,location:OTHER},[OTHER]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).toContain(OTHER);
  expect(r.return_window_days).toBe(7);expect(r.verified).toBe(true);
  expect(r.source_url).toBe(OTHER);
  expect(r.requested_url).toBe(APEX);
  expect(r.receipt.upstream_url).toBe(OTHER);
 });
 it('a 302 at the first hop is a real answer from the site and is not followed',async()=>{
  const urls=stub({[APEX]:{status:302,location:WWW},[WWW]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(WWW);expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 // NOT the walmart case, despite the shape. Probed with our own client fingerprint and redirect manual,
 // www.walmart.com/policies/refund-policy answers 404 with a 126,164-byte bot-challenge body, not a 3xx, so our
 // reader sees a real 404 and walmart is dark with a label that is wrong in the other direction. Telling a
 // challenge 404 from a real one needs a body heuristic, which is the guessed-label class we do not add.
 it('a 307 on the hop is a refused hop and not an empty page',async()=>{
  const WALL='https://www.thepihut.com/blocked?url=%2Fpolicies%2Frefund-policy';
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:307,location:WALL},[WALL]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(WALL);
  expect(r.return_window_days).toBeNull();
  expect(r.answer).toBe('thepihut.com: the return window could not be verified.');
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a hop the SSRF guard refuses keeps the refusal at source_unavailable even when the other path answers',async()=>{
  // The apex resolves public and redirects to www, which resolves to a link-local address: the guard must refuse
  // the hop before any request is made, and that refusal must not be reported as the site having no policy page.
  __setLookupForTests((async(host:string)=>[{address:String(host).startsWith('www.')?'169.254.169.254':'93.184.216.34',family:4}]) as any);
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(WWW);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a 307 back to the same path is refused by the status gate, not by the host or path rule',async()=>{
  // Same host and same path, so redirectAllowed allows it and only "follow 301 and 308" can refuse it: this pins
  // the status gate on its own, which a 307 that also changes the path cannot do.
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:307,location:WWW}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls.filter(u=>u===WWW)).toHaveLength(1);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('a 404 at the end of a followed hop is the site answering, not a refused hop',async()=>{
  // apex redirects to www, and www answers 404 on both our paths: the site answered, so the label is the site's
  // (no policy section) rather than a limit of our read.
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:404}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).toContain(WWW);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('no_policy_section');
 });
 it('the policy itself: host, scheme, port and path are all checked',()=>{
  expect(redirectAllowed(APEX,WWW)).toBe(true);
  expect(redirectAllowed(WWW,APEX)).toBe(true);
  expect(redirectAllowed(APEX,APEX)).toBe(true);
  expect(redirectAllowed(APEX,'https://evil.example/policies/refund-policy')).toBe(false);
  expect(redirectAllowed(APEX,'http://www.thepihut.com/policies/refund-policy')).toBe(false);
  expect(redirectAllowed(APEX,'https://www.thepihut.com:8443/policies/refund-policy')).toBe(false);
  expect(redirectAllowed(APEX,'https://www.thepihut.com/other')).toBe(true);
  expect(redirectAllowed(APEX,'https://evil.example/policies/refund-policy')).toBe(false);
  expect(redirectAllowed(APEX,'https://us.checkout.thepihut.com/policies/refund-policy')).toBe(false);
  expect(redirectAllowed(APEX,'not a url')).toBe(false);
 });
});
