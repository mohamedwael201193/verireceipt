import {it,expect,vi,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleNewsHeadlines,relaxedKind,topAgeBucket} from '../src/handlers/newsHeadlines';
import {resetNewsCircuitForTests,parseHn,parseBbcRss,GNEWS_INDEX} from '../src/handlers/newsSources';
import {resetHeadlineFeedsForTests} from '../src/handlers/newsHeadlineFeeds';
import {answerDiagnostics,sanitizeAnswerClass} from '../src/core/answerClass';
// REAL BYTES: the existing offline fixtures in tests/fixtures/news-relax (real HN Algolia and BBC RSS captures, see PROVENANCE.json), replayed by URL exactly as tests/news-relax.test.ts does.
// The label is process-local metadata (WeakMap); these tests assert it and that the response and the stored evidence carry none of it.
const INTENT='NEWS_HEADLINES_GENERAL';
const raw=(file:string)=>readFileSync('tests/fixtures/news-relax/'+file,'utf8');
const hn=raw('hn-mars-7d.json');
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.clearAllMocks();resetNewsCircuitForTests();resetHeadlineFeedsForTests();});
function replay(mode:'wide'|'overlap'|'category'|'empty'|'exact'){
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-25T15:35:30Z'));
 vi.stubGlobal('fetch',vi.fn(async(u:any)=>{const url=new URL(String(u));
  if(url.hostname==='api.gdeltproject.org')throw Error('GDELT forbidden hot path');
  if(url.hostname==='hn.algolia.com')return new Response(mode==='exact'||(mode==='wide'&&url.searchParams.has('optionalWords'))?hn:'{"hits":[]}');
  if(url.hostname==='news.google.com')return new Response('<rss><channel></channel></rss>');
  const category=url.pathname.split('/')[2];
  if(mode==='empty'||mode==='wide'||mode==='exact')return new Response('<rss><channel></channel></rss>');
  return new Response(raw(category+'.xml'));
 }));
}
const cls=(out:object)=>answerDiagnostics(INTENT,out).answerClass;
const LABEL_KEYS=['headlines_outcome','relaxed_kind','source_ok_count','degraded_count','top_age_bucket','topic_feed_used'];
it('exact: label is exact/none, with source counts and a closed age bucket',async()=>{
 replay('exact');const title=parseHn(hn)[0].title;const out=await handleNewsHeadlines({topic:title,window_hours:'168'});
 expect(out.top_headline).toBe(title);
 expect(cls(out)).toEqual({headlines_outcome:'exact',relaxed_kind:'none',source_ok_count:8,degraded_count:0,top_age_bucket:expect.stringMatching(/^(lt_1h|1_6h|6_24h|24_72h|gt_72h)$/),topic_feed_used:false});
});
it('relaxed HN any-keyword: relaxed / hn7_any_keyword',async()=>{
 replay('wide');const out=await handleNewsHeadlines({topic:'Mars rover mission'});
 expect(cls(out)).toMatchObject({headlines_outcome:'relaxed',relaxed_kind:'hn7_any_keyword',topic_feed_used:false});
});
it('relaxed BBC overlap and closest category: relaxed / bbc_closest',async()=>{
 replay('overlap');const feed=parseBbcRss(raw('science_and_environment.xml'));const word=feed[0].title.toLowerCase().split(/[^a-z0-9]+/).find(w=>w.length>5)!;
 const o1=await handleNewsHeadlines({topic:word+' zzqnovelterm'});expect(cls(o1)).toMatchObject({headlines_outcome:'relaxed',relaxed_kind:'bbc_closest'});
 replay('category');const o2=await handleNewsHeadlines({topic:'astronomy zzqnovelterm'});expect(String(o2.match_scope)).toContain('closest mapped category feed');expect(cls(o2)).toMatchObject({headlines_outcome:'relaxed',relaxed_kind:'bbc_closest'});
});
it('empty: empty / none / age none, sources counted',async()=>{
 replay('empty');const out=await handleNewsHeadlines({topic:'zzqnovelterm qqxnoresult'});
 expect(out.top_headline).toBeNull();
 expect(cls(out)).toEqual({headlines_outcome:'empty',relaxed_kind:'none',source_ok_count:expect.any(Number),degraded_count:0,top_age_bucket:'none',topic_feed_used:false});
});
it('the response and the stored evidence carry no label and no label values; no label contains topic text',async()=>{
 replay('wide');const topic='Mars rover mission';const out=await handleNewsHeadlines({topic});
 const body=JSON.stringify(out);for(const k of LABEL_KEYS)expect(body).not.toContain(k);expect(body).not.toContain('hn7_any_keyword');
 const evidence=String(vi.mocked(saveReceipt).mock.calls[0][1]);for(const k of LABEL_KEYS)expect(evidence).not.toContain(k);
 for(const k of LABEL_KEYS)expect(Object.keys(out)).not.toContain(k);
 const label=JSON.stringify(cls(out)).toLowerCase();for(const w of topic.toLowerCase().split(' '))expect(label).not.toContain(w);
});
it('sanitizer: only closed values pass',()=>{
 expect(sanitizeAnswerClass(INTENT,{headlines_outcome:'Mars rover',relaxed_kind:'x',top_age_bucket:'yesterday',source_ok_count:10,degraded_count:-1,topic_feed_used:'yes',extra:'Mars'})).toBeUndefined();
 expect(sanitizeAnswerClass(INTENT,{headlines_outcome:'exact',relaxed_kind:'other',top_age_bucket:'gt_72h',source_ok_count:9,degraded_count:0,topic_feed_used:true,extra:'Mars'})).toEqual({headlines_outcome:'exact',relaxed_kind:'other',top_age_bucket:'gt_72h',source_ok_count:9,degraded_count:0,topic_feed_used:true});
 expect(sanitizeAnswerClass('CRYPTO_PRICE_USD',{headlines_outcome:'exact'})).toBeUndefined();
});
it('relaxedKind prefix mapping and age buckets',()=>{
 expect(relaxedKind(null)).toBe('none');expect(relaxedKind('HN Algolia any-keyword match in the widened 7 days window')).toBe('hn7_any_keyword');
 expect(relaxedKind('BBC title keyword overlap across x')).toBe('bbc_closest');expect(relaxedKind('most recent item in closest mapped category feed BBC x, last 7 days')).toBe('bbc_closest');expect(relaxedKind('something else')).toBe('other');
 const n=Date.parse('2026-11-25T12:00:00Z'),at=(h:number)=>new Date(n-h*3_600_000).toISOString();
 expect([0.5,1,5.9,6,23.9,24,71.9,72,100].map(h=>topAgeBucket(at(h),n))).toEqual(['lt_1h','1_6h','1_6h','6_24h','6_24h','24_72h','24_72h','gt_72h','gt_72h']);
 expect(topAgeBucket(at(-2),n)).toBe('lt_1h');expect(topAgeBucket('garbage',n)).toBe('none');expect(topAgeBucket(undefined,n)).toBe('none');
});
it('INJECTED failure (labelled): Google News answering 500 counts one degraded source, one fewer ok source, response unchanged in shape',async()=>{
 replay('exact');const inner=globalThis.fetch as any;
 vi.stubGlobal('fetch',vi.fn(async(u:any,i:any)=>String(u).includes('news.google.com')?new Response('down',{status:500}):inner(u,i)));
 const title=parseHn(hn)[0].title;const out=await handleNewsHeadlines({topic:title,window_hours:'168'});
 expect(cls(out)).toMatchObject({headlines_outcome:'exact',degraded_count:1,source_ok_count:7});expect(out.sources_unavailable as string[]).toEqual([GNEWS_INDEX]);
});
