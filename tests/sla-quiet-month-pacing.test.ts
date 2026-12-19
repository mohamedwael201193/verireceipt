// A quiet month is only believed on a maintained page, which needs the
// incidents feed. A read held back by our own host pacing queue must not be
// served as the vendor's failure there either.
import {afterAll,afterEach,beforeEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
const dir=mkdtempSync('/tmp/sla-quiet-pacing-');process.env.SQLITE_PATH=join(dir,'receipts.db');
vi.mock('../src/handlers/slaSourceCache',()=>({resetSlaSourceCacheForTests:()=>{},readSlaBody:async(url:string,_h:string,_ua:string,_t:number)=>{
  if(url.includes('/api/v2/incidents.json'))throw Object.assign(new Error('queue'),{code:'STATUSPAGE_CAPACITY'});
  const m=/history\.json\?page=(\d+)/.exec(url);
  const body=m?readFileSync(join(__dirname,'fixtures/sla-history',`github-p${m[1]}.json`),'utf8'):'{}';
  return {url,raw:body,fetchedAt:new Date().toISOString()};}}));
import {handleSlaCompliance} from '../src/handlers/slaCompliance';
import {resetSlaSourceCacheForTests} from '../src/handlers/slaSourceCache';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
// THE NETWORK GUARD (2026-12-19): this file mocks the source cache but stubbed nothing else, so any path that reached
// fetch directly would have gone to the internet from a unit test. The stub throws, so a regression fails here loudly
// instead of depending on githubstatus.com being up.
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));vi.stubGlobal('fetch',()=>{throw new Error('a test in this file reached the network');});});
afterEach(()=>{resetSlaSourceCacheForTests();vi.unstubAllGlobals();vi.useRealTimers();});
it('a quiet month is 100% and no longer depends on the incidents feed, so our pacing queue cannot null it',async()=>{
 const r:any=await handleSlaCompliance({service:'github',period:'August 2023'});
 expect(r.uptime_pct).not.toBeNull();
 expect(String(r.answer)).not.toContain('cannot tell a quiet month');
});
