import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/return-policy-https-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleReturnPolicy,resetReturnPolicyBudgetForTests} from '../src/handlers/returnPolicy';
import {httpsUpgradeOf} from '../src/handlers/returnPolicyDomain';
import {__setLookupForTests} from '../src/handlers/ssrfGuard';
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
describe('a hop refused only for downgrading the scheme is retried once as https',()=>{
 it('http-only hop to the same host and path retries as https, and the 403 there is the honest status',async()=>{
  const PLAIN='http://www.thepihut.com/policies/refund-policy';
  // The https form of the refused hop answers 403: a refusal we would otherwise never see, because the only
  // reason we refused the hop was its scheme.
  const urls=stub({[APEX]:{status:301,location:PLAIN},[WWW]:{status:403}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain(PLAIN);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_blocked_no_bypass');
 });
 it('the retry is made to the https form of the same URL, and a page there is read and attested',async()=>{
  const PLAIN='http://www.thepihut.com/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:PLAIN},[WWW]:{status:200,body:page}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).toContain(WWW);expect(urls).not.toContain(PLAIN);
  expect(r.return_window_days).toBe(7);expect(r.verified).toBe(true);
  expect(r.source_url).toBe(WWW);
 });
 it('a hop that changes the host is not retried',async()=>{
  const PLAIN='http://elsewhere.example/policies/refund-policy';
  const urls=stub({[APEX]:{status:301,location:PLAIN}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).not.toContain('https://elsewhere.example/policies/refund-policy');
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_unavailable');
 });
 it('the homedepot shape, two hops: apex to www, then www to a downgraded policy path, and the 403 is the label',async()=>{
  // homedepot.com/returns 301s to https://www.homedepot.com/returns, that 301s to
  // http://www.homedepot.com/c/Return_Policy, and only that third URL answers 403. Two hops, the second corrected
  // to https, and the refusal is what the site gets called rather than "no policy page".
  const PLAIN='http://www.thepihut.com/c/Return_Policy';
  const NEW='https://www.thepihut.com/c/Return_Policy';
  const urls=stub({[APEX]:{status:301,location:WWW},[WWW]:{status:301,location:PLAIN},[NEW]:{status:403}});
  const r:any=await handleReturnPolicy({retailer:'thepihut.com'});
  expect(urls).toContain(WWW);expect(urls).toContain(NEW);expect(urls).not.toContain(PLAIN);
  expect(r.return_window_days).toBeNull();
  expect(r.data_status).toBe('source_blocked_no_bypass');
  expect(r.answer).toBe('thepihut.com: the return window could not be verified.');
  // A refusal carries the chain it tried rather than a source_url, because there is no page it could name.
  expect(r.attempted_sources).toEqual([APEX,WWW,NEW]);
 });
 it('the rule itself: only an https asked URL and an http target that is otherwise identical',()=>{
  expect(httpsUpgradeOf(APEX,'http://thepihut.com/policies/refund-policy')).toBe(APEX);
  expect(httpsUpgradeOf(APEX,'http://www.thepihut.com/policies/refund-policy')).toBe(WWW);
  expect(httpsUpgradeOf(APEX,'http://elsewhere.example/policies/refund-policy')).toBeNull();
  expect(httpsUpgradeOf(APEX,'http://www.thepihut.com/c/Return_Policy')).toBe('https://www.thepihut.com/c/Return_Policy');
  expect(httpsUpgradeOf(APEX,'https://www.thepihut.com/policies/refund-policy')).toBeNull();
 });
});
