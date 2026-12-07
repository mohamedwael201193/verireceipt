import {afterAll,afterEach,beforeEach,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/sla-generic-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleSlaCompliance,parseSlaService} from '../src/handlers/slaCompliance';import {resetSlaSourceCacheForTests} from '../src/handlers/slaSourceCache';
const fx=(n:string)=>readFileSync(join(__dirname,'fixtures/sla-history',n+'.json'),'utf8');
const pages:Record<string,string>={'15':fx('github-p15')};
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));});
afterEach(()=>{resetSlaSourceCacheForTests();vi.useRealTimers();vi.unstubAllGlobals();});
function stub(){const urls:string[]=[];vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);urls.push(url);if(url.includes('/api/v2/incidents.json'))return new Response('{}',{status:404});const m=/history\.json\?page=(\d+)/.exec(url);if(!m)return new Response('{}',{status:404});const b=pages[m[1]];return b===undefined?new Response('{}',{status:404}):new Response(b,{status:200});});return urls;}

it('a trailing word that names the whole service is not a component',()=>{
  // The epoch-136 service value, exactly as the node sent it.
  expect(parseSlaService('vercel services')).toEqual({host:'www.vercel-status.com',component:null});
  for(const s of ['github service','github status','github status page','github statuspage','github platform','github cloud','github uptime','github sla','github site','github website'])
    expect(parseSlaService(s).component).toBeNull();
  // A real component word is still read as a component, which is what the rolling path filters on.
  expect(parseSlaService('github actions')).toEqual({host:'www.githubstatus.com',component:'actions'});
  expect(parseSlaService('github api requests')).toEqual({host:'www.githubstatus.com',component:'api requests'});
  expect(parseSlaService('github')).toEqual({host:'www.githubstatus.com',component:null});
});

it('the generic trailing word now reaches the calendar-month path instead of blocking it',async()=>{
  const urls=stub();
  const r:any=await handleSlaCompliance({service:'github services',period:'2023-05-01 to 2023-05-31 UTC'});
  expect(r).toMatchObject({uptime_pct:95.3853,status:'found',period_days:31,counted_incidents:10,downtime_minutes:2060,verdict:'verified'});
  expect(urls).toEqual(['https://www.githubstatus.com/history.json?page=15']);
});

it('a real component word still refuses the month path, as it did before',async()=>{
  const urls=stub();
  const r:any=await handleSlaCompliance({service:'github api requests',period:'May 2023'});
  expect(r.uptime_pct).toBeNull();
  expect(String(r.answer)).toContain('no components per incident');
  expect(urls).toHaveLength(0);
});
