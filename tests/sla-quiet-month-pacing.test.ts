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
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));});
afterEach(()=>{resetSlaSourceCacheForTests();vi.useRealTimers();});
it('a quiet month whose feed read is paced out says so on our side, not the vendor',async()=>{
 const r:any=await handleSlaCompliance({service:'github',period:'August 2023'});
 expect(r.uptime_pct).toBeNull();
 expect(String(r.answer)).toContain('cannot tell a quiet month from an unmaintained page');
 expect(String(r.answer)).toContain('the incidents feed read was held back by our own pacing queue and did not complete');
 expect(String(r.answer)).not.toContain('the incidents feed could not be read');
});
