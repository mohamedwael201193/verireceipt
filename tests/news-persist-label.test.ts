// NEWS_HEADLINES_GENERAL: a failed receipt save logs one closed-vocabulary line; the refusal is unchanged.
// Source bodies are the real recorded fixtures (HN Algolia, BBC RSS). The failing save and the unreachable Google leg are injected and labelled.
import {it,expect,vi,afterEach,beforeEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleNewsHeadlines} from '../src/handlers/newsHeadlines';
import {resetHeadlineFeedsForTests} from '../src/handlers/newsHeadlineFeeds';
import {resetNewsCircuitForTests,logNewsPersistFailure} from '../src/handlers/newsSources';
const hn=readFileSync('tests/fixtures/news/hn-algolia-openai-7d.json','utf8');
const bbc=readFileSync('tests/fixtures/news/bbc-world-rss.xml','utf8');
let warn:ReturnType<typeof vi.spyOn>;
beforeEach(()=>{warn=vi.spyOn(console,'warn').mockImplementation(()=>{});});
afterEach(()=>{warn.mockRestore();vi.useRealTimers();vi.unstubAllGlobals();vi.mocked(saveReceipt).mockReset();resetNewsCircuitForTests();resetHeadlineFeedsForTests();});
const lines=()=>warn.mock.calls.map(c=>String(c[0])).filter(l=>l.includes('news_receipt_persist_failed')).map(l=>JSON.parse(l));
const stub=(googleDown:boolean)=>vi.stubGlobal('fetch',async(u:any)=>{const s=String(u);if(googleDown&&s.includes('news.google.com'))throw new Error('injected google outage');return new Response(s.includes('algolia')?hn:bbc);});
const go=async(ms:number)=>{const p=handleNewsHeadlines({topic:'technology',window:'24h'}).catch((e:any)=>e);await vi.advanceTimersByTimeAsync(ms);return p;};
it('a save that rejects with another error is labelled error, fast bucket, and the refusal is unchanged',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:00:00Z'));stub(false);
 vi.mocked(saveReceipt).mockImplementation(async()=>{throw new Error('disk full /secret/path rcpt_X');});
 const e=await go(5000);
 expect(e).toMatchObject({status:502,code:'RECEIPT_PERSIST_FAILED'});expect(String(e.message)).toBe('receipt evidence could not be stored; answer unavailable');
 const l=lines();expect(l).toHaveLength(1);
 expect(l[0]).toEqual({event:'news_receipt_persist_failed',intent:'NEWS_HEADLINES_GENERAL',persist_outcome:'error',persist_ms_bucket:'le_450',gnews_unavailable:false});
 expect(JSON.stringify(l[0])).not.toMatch(/disk|secret|rcpt/);
});
it('a hanging save hits the deadline: labelled deadline, and gnews_unavailable follows the failed-index list',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:00:00Z'));stub(true);
 vi.mocked(saveReceipt).mockImplementation(()=>new Promise(()=>{}));
 const e=await go(8000);
 expect(e).toMatchObject({status:502,code:'RECEIPT_PERSIST_FAILED'});
 const l=lines();expect(l).toHaveLength(1);expect(l[0].persist_outcome).toBe('deadline');expect(l[0].gnews_unavailable).toBe(true);expect(['le_450','le_1000','gt_1000']).toContain(l[0].persist_ms_bucket);
});
it('a successful save logs nothing',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T01:00:00Z'));stub(false);
 const out:any=await go(5000);expect(out).toHaveProperty('verdict');expect(lines()).toHaveLength(0);
});
it('buckets are exact at the edges and the line never throws',()=>{
 const run=(ms:number,err:unknown=new Error('x'))=>{warn.mockClear();vi.useFakeTimers();vi.setSystemTime(10000);logNewsPersistFailure('NEWS_HEADLINES_GENERAL',err,10000-ms,false);vi.useRealTimers();return lines()[0];};
 expect(run(0).persist_ms_bucket).toBe('le_450');expect(run(450).persist_ms_bucket).toBe('le_450');expect(run(451).persist_ms_bucket).toBe('le_1000');
 expect(run(1000).persist_ms_bucket).toBe('le_1000');expect(run(1001).persist_ms_bucket).toBe('gt_1000');
 expect(run(10,new Error('news persistence deadline')).persist_outcome).toBe('deadline');expect(run(10,'news persistence deadline').persist_outcome).toBe('error');
 warn.mockImplementation(()=>{throw new Error('console broke');});expect(()=>logNewsPersistFailure('X',new Error('y'),Date.now(),true)).not.toThrow();
});
