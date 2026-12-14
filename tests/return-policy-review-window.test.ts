import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {REVIEWED_ON,REVIEW_VALID_UNTIL,REVIEW_WINDOW_DAYS,REVIEW_LEAD_DAYS,reviewDueForRefresh,reviewState} from '../src/handlers/returnPolicy';

// A lapsed review constant turns a correct answer into a sentence about this process: on 2026-12-09 the
// constant expired and every bound retailer answered "no return window asserted ... the reviewed
// interpretation lapsed" for five days, with no alarm anywhere. The score was the alarm. These tests are the
// alarm instead, and they fail before the lapse rather than after it.
const DAY=86400000;

describe('return policy review window',()=>{
 it('has not lapsed',()=>{
  expect(Date.parse(REVIEW_VALID_UNTIL)).toBeGreaterThan(Date.now());
 });
 it('still has more than the lead time left, so the re-review starts before the answer changes',()=>{
  expect(Date.parse(REVIEW_VALID_UNTIL)-Date.now()).toBeGreaterThan(REVIEW_LEAD_DAYS*DAY);
 });
 it('is the declared window from the review date, to the end of that day',()=>{
  const span=Date.parse(REVIEW_VALID_UNTIL)-Date.parse(REVIEWED_ON);
  expect(span).toBeGreaterThanOrEqual(REVIEW_WINDOW_DAYS*DAY);
  expect(span).toBeLessThan((REVIEW_WINDOW_DAYS+1)*DAY);
 });
 it('was reviewed before it expires',()=>{
  expect(Date.parse(REVIEWED_ON)).toBeLessThan(Date.parse(REVIEW_VALID_UNTIL));
 });
});

describe('the lead time is a real check, not a description',()=>{
 const validUntil='2027-01-13T23:59:59Z';
 const at=(daysLeft:number)=>Date.parse(validUntil)-daysLeft*DAY;
 it('is due for refresh inside the lead time',()=>{
  expect(reviewDueForRefresh({validUntil},at(3))).toBe(true);
  expect(reviewDueForRefresh({validUntil},at(REVIEW_LEAD_DAYS-1))).toBe(true);
 });
 it('is not due while there is more than the lead time left',()=>{
  expect(reviewDueForRefresh({validUntil},at(REVIEW_LEAD_DAYS+1))).toBe(false);
  expect(reviewDueForRefresh({validUntil},at(REVIEW_WINDOW_DAYS))).toBe(false);
 });
 it('is due on the day it lapses, and the binding is inactive from that moment',()=>{
  const justBefore=Date.parse(validUntil)-1;
  expect(reviewDueForRefresh({validUntil},justBefore)).toBe(true);
  expect(reviewState({reviewedOn:REVIEWED_ON,validUntil},justBefore).active).toBe(true);
  expect(reviewState({reviewedOn:REVIEWED_ON,validUntil},Date.parse(validUntil)+1).active).toBe(false);
 });
 it('abstains for a CORE binding when the registry has lapsed, not only for the expanded ones',()=>{
  // The reviewer expired the registry and found Apple, IKEA, Target and Costco still serving policy, because
  // their bindings carried their own dates. Keyed calls must read the registry and nothing else.
  const after=Date.parse(REVIEW_VALID_UNTIL)+1;
  for(const key of ['apple','costco','ikea','target','purism','etsy'])expect(reviewState({key},after).active).toBe(false);
  // And a binding object that still carries dates of its own cannot override the registry. The supplied expiry
  // is deliberately LATER than the registry's: with the same date the two rules are indistinguishable, and the
  // reviewer reintroduced the override while this test stayed green. Later, plus one millisecond past the
  // REGISTRY expiry, means only a registry-first runtime can pass.
  const laterThanRegistry=new Date(Date.parse(REVIEW_VALID_UNTIL)+86400000).toISOString();
  expect(reviewState({key:'target',reviewedOn:REVIEWED_ON,validUntil:laterThanRegistry},after).active).toBe(false);
  expect(reviewState({key:'target',reviewedOn:REVIEWED_ON,validUntil:laterThanRegistry},Date.now()).active).toBe(true);
  expect(reviewState({key:'target'},Date.now()).active).toBe(true);
 });
 it('treats a binding with no review at all as due and inactive',()=>{
  expect(reviewDueForRefresh({},Date.now())).toBe(true);
  expect(reviewState({},Date.now()).active).toBe(false);
 });
});

describe('the alarm is wired where the bug happened',()=>{
 // The Render build is npm ci plus npm run build, so a guard that only lives in the test suite cannot fire
 // there. The build runs scripts/check-policy-review.mjs through npm prebuild, and it exits non-zero on a lapse.
 it('the build runs the policy review check before it compiles',()=>{
  const pkg=JSON.parse(readFileSync('package.json','utf8'));
  expect(pkg.scripts.prebuild).toBe('node scripts/check-policy-review.mjs');
 });
 it('the check reads the same registry the runtime reads, and fails on a lapse',()=>{
  const script=readFileSync('scripts/check-policy-review.mjs','utf8');
  // It must read the registry, not a constant the runtime stopped using: that was the last branch's bug.
  expect(script).toContain('../src/data/policyReview.json');
  expect(script).not.toContain('returnPolicy.ts');
  expect(script).toContain('process.exit(1)');
  expect(script).toContain('LAPSED');
 });
 it('the registry the runtime reads is the one the build checks',()=>{
  const registry=JSON.parse(readFileSync('src/data/policyReview.json','utf8'));
  expect(registry.valid_until).toBe(REVIEW_VALID_UNTIL);
  expect(registry.reviewed_on).toBe(REVIEWED_ON);
  expect(registry.lead_days).toBe(REVIEW_LEAD_DAYS);
  expect(registry.reviewed).toEqual(expect.arrayContaining(['apple','target','costco','ikea']));
  expect(Object.keys(registry.dark).sort()).toEqual(['best buy','llbean',"macy's",'walmart']);
 });
 it('the check passes right now against the real registry',()=>{
  const {execFileSync}=require('node:child_process');
  const run=()=>{try{execFileSync('node',['scripts/check-policy-review.mjs'],{stdio:'pipe'});return 0;}catch(e:any){return e.status;}};
  expect(run()).toBe(0);
 });
});
