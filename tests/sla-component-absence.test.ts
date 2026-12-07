import {afterAll,afterEach,beforeEach,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/sla-cmp-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleSlaCompliance} from '../src/handlers/slaCompliance';import {resetSlaSourceCacheForTests} from '../src/handlers/slaSourceCache';
// Real captures, taken 2026-12-08T23:23Z: www.vercel-status.com and www.githubstatus.com
// /api/v2/summary.json and /api/v2/incidents.json?per_page=100&page=1. Page 2 is stubbed empty,
// marking the end of the log.
const FX=join(__dirname,'fixtures/sla-component');
const fx=(n:string)=>readFileSync(join(FX,n),'utf8');
const CAPTURED='2026-12-08T23:23:00.000Z';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(CAPTURED));});
afterEach(()=>{resetSlaSourceCacheForTests();vi.useRealTimers();vi.unstubAllGlobals();});
function stub(vercelIncidents?:string){vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);
  const page=/[?&]page=(\d+)/.exec(url);
  if(url.includes('vercel-status.com/api/v2/summary.json'))return new Response(fx('vercel-summary.json'));
  if(url.includes('vercel-status.com/api/v2/incidents.json'))return new Response(page&&page[1]==='1'?(vercelIncidents??fx('vercel-incidents-p1.json')):JSON.stringify({incidents:[]}));
  if(url.includes('githubstatus.com/api/v2/summary.json'))return new Response(fx('github-summary.json'));
  if(url.includes('githubstatus.com/api/v2/incidents.json'))return new Response(page&&page[1]==='1'?fx('github-incidents-p1.json'):JSON.stringify({incidents:[]}));
  return new Response('{}',{status:404});});}

it('a component the window never names is a null measurement, not a perfect score',async()=>{
  stub();
  const r:any=await handleSlaCompliance({service:'vercel cli',period:'30d'});
  // Before this change the same request answered 100%, 0 counted incidents, verdict verified:
  // the incident log never named "cli" inside the window and the arithmetic read that as no downtime.
  expect(r.uptime_pct).toBeNull();
  expect(r.status).toBe('unknown');
  expect(r.verdict).toBe('unverified');
  expect(r.counted_incidents).toBe(0);
  expect(r.sla_target_pct).toBeNull();
  expect(r.compliant).toBeNull();
  expect(r.component_requested).toBe('cli');
  const a=String(r.answer);
  expect(a).toContain('no uptime is stated for the component "cli" over the last 30 days');
  expect(a).toContain('is not evidence that it stayed up');
  expect(a).toContain('Unknown is not zero and not fully operational');
  expect(a).not.toContain('100%');
});

it('the service-wide measurement is untouched',async()=>{
  stub();
  const r:any=await handleSlaCompliance({service:'vercel',period:'30d'});
  expect(r).toMatchObject({uptime_pct:99.5617,status:'found',counted_incidents:2,downtime_minutes:189,verdict:'verified'});
});

it('a whole-service word still measures the service, and the number matches the bare name',async()=>{
  stub();
  const bare:any=await handleSlaCompliance({service:'vercel',period:'30d'});
  resetSlaSourceCacheForTests();
  const prose:any=await handleSlaCompliance({service:'vercel services',period:'30d'});
  expect(prose).toMatchObject({uptime_pct:bare.uptime_pct,status:'found',counted_incidents:bare.counted_incidents,verdict:'verified'});
  expect(prose.component_requested).toBeNull();
});

it('a component that the window does name keeps measuring',async()=>{
  stub();
  const r:any=await handleSlaCompliance({service:'github services',period:'30d'});
  // "services" names the whole service, so this is the service-wide figure from the same capture.
  expect(r).toMatchObject({uptime_pct:97.5245,status:'found',counted_incidents:12,downtime_minutes:1069,verdict:'verified'});
});

it('a service-wide window with no counted incident keeps its disclosed 100 percent',async()=>{
  // The guard is the component path only: here the log is addressing the whole service and lists no
  // incident inside the window, which the existing rule answers as 100% with the rule named.
  const capture:any=JSON.parse(fx('vercel-incidents-p1.json'));
  const winStart=Date.parse('2026-11-08T23:23:00.000Z');
  capture.incidents=capture.incidents.filter((i:any)=>Date.parse(i.started_at)<winStart);
  stub(JSON.stringify(capture));
  const r:any=await handleSlaCompliance({service:'vercel',period:'30d'});
  expect(r).toMatchObject({uptime_pct:100,status:'found',counted_incidents:0,downtime_minutes:0,verdict:'verified'});
});
