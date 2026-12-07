import {afterAll,afterEach,beforeEach,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/sla-range-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleSlaCompliance} from '../src/handlers/slaCompliance';import {resetSlaSourceCacheForTests} from '../src/handlers/slaSourceCache';import {parseCalendarMonth} from '../src/handlers/slaHistory';
// Same real captures as sla-calendar-month.test.ts: githubstatus.com history pages 14 and 15, taken 2026-11-26.
const fx=(n:string)=>readFileSync(join(__dirname,'fixtures/sla-history',n+'.json'),'utf8');
const pages:Record<string,string>={'15':fx('github-p15'),'14':fx('github-p14')};
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));});
afterEach(()=>{resetSlaSourceCacheForTests();vi.useRealTimers();vi.unstubAllGlobals();});
function stub(map:Record<string,string>=pages){const urls:string[]=[];vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);urls.push(url);if(url.includes('/api/v2/incidents.json'))return new Response('{}',{status:404});const m=/history\.json\?page=(\d+)/.exec(url);if(!m)return new Response('{}',{status:404});const b=map[m[1]];return b===undefined?new Response('{}',{status:404}):new Response(b,{status:200});});return urls;}

it('a range covering exactly one UTC calendar month is that month; the month-name forms are untouched',()=>{
  expect(parseCalendarMonth('2026-05-01 to 2026-05-31 UTC')).toEqual({year:2026,month:4});
  expect(parseCalendarMonth('2026-05-01 to 2026-05-31')).toEqual({year:2026,month:4});
  expect(parseCalendarMonth('2024-02-01 to 2024-02-29 UTC')).toEqual({year:2024,month:1});
  expect(parseCalendarMonth('2023-12-01 to 2023-12-31 UTC')).toEqual({year:2023,month:11});
  expect(parseCalendarMonth('May 2023')).toEqual({year:2023,month:4});
  expect(parseCalendarMonth('2023-05')).toEqual({year:2023,month:4});
  expect(parseCalendarMonth('SEPTEMBER 2023')).toEqual({year:2023,month:8});
});

it('anything that is not exactly one UTC month stays a refusal, never rounded to a month',()=>{
  for(const bad of [
    '16-30 September 2026',              // half month, the epoch-139 period
    '2026-09-16 to 2026-09-30 UTC',      // same half month written as a range
    '2026-05-01 to 2026-06-30 UTC',      // two months
    '2026-05-02 to 2026-05-31 UTC',      // does not start on the month edge
    '2026-05-01 to 2026-05-30 UTC',      // stops one day short of the month edge
    '2024-02-01 to 2024-02-28 UTC',      // leap February: 29 is the last day
    '2026-05-31 to 2026-05-01 UTC',      // reversed
    '2026-05-01 to 2026-05-31 PST',      // not UTC
    '2026-05-01 through 2026-05-31 UTC', // separator this parser does not bind
  ]) expect(parseCalendarMonth(bad)).toBeNull();
});

it('the epoch-136 period now measures the same number as the month name, from the vendor history',async()=>{
  const urls=stub();
  const byName:any=await handleSlaCompliance({service:'github',period:'May 2023'});
  resetSlaSourceCacheForTests();
  const byRange:any=await handleSlaCompliance({service:'github',period:'2023-05-01 to 2023-05-31 UTC'});
  expect(byName).toMatchObject({uptime_pct:95.3853,counted_incidents:10,downtime_minutes:2060});
  expect(byRange).toMatchObject({uptime_pct:95.3853,status:'found',period_days:31,counted_incidents:10,downtime_minutes:2060,verdict:'verified'});
  expect(byRange.uptime_pct).toBe(byName.uptime_pct);
  expect(byRange.period).toBe('2023-05-01 to 2023-05-31 UTC');
  expect(urls).toEqual(['https://www.githubstatus.com/history.json?page=15','https://www.githubstatus.com/history.json?page=15']);
});

it('the epoch-136 request exactly as the node sent it now measures the month from the vendor history',async()=>{
  // REWRITTEN when the generic service word stopped binding a component: this test used to assert the
  // refusal the component caused. Same request, same receipt (rcpt_2CMI96JE373099FELW4BHN3CHW), and the
  // same real vendor capture of www.vercel-status.com/history.json?page=3 taken 2026-12-08: 92.9973%,
  // 3126 minutes, 19 counted incidents for May 2026.
  const urls=stub({'3':fx('vercel-p3')});
  const r:any=await handleSlaCompliance({service:'vercel services',period:'2026-05-01 to 2026-05-31 UTC'});
  expect(r).toMatchObject({uptime_pct:92.9973,status:'found',period_days:31,counted_incidents:19,downtime_minutes:3126,verdict:'verified',sla_target_pct:99.99,compliant:null});
  expect(String(r.answer)).toContain('92.9973% uptime for May 2026');
  expect(String(r.answer)).toContain('compliant is NOT stated');
  expect(urls).toEqual(['https://www.vercel-status.com/history.json?page=3']);
});

it('the epoch-139 request still refuses in the same words it refused in on the night',async()=>{
  const urls=stub();
  const r:any=await handleSlaCompliance({service:'netlify',period:'16-30 September 2026'});
  expect(r.uptime_pct).toBeNull();
  const a=String(r.answer);
  expect(a).toContain('Period is not a supported rolling 1-90 day observation window');
  expect(a).toContain('No complete calendar-period source window was established');
  expect(a).toContain('Unknown is not zero and not fully operational');
  expect(urls).toHaveLength(0);
});

it('a two-month span is refused at the handler with no source read',async()=>{
  const urls=stub();
  const r:any=await handleSlaCompliance({service:'github',period:'2023-05-01 to 2023-06-30 UTC'});
  expect(r.uptime_pct).toBeNull();
  expect(urls).toHaveLength(0);
});
