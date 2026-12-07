import {it,expect,vi,afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{})}));
import {saveReceipt} from '../src/core/storage';
import {handleNewsHeadlines,topicFeed,relaxedKind} from '../src/handlers/newsHeadlines';
import {resetNewsCircuitForTests,parseHn,parseBbcRss} from '../src/handlers/newsSources';
import {resetHeadlineFeedsForTests} from '../src/handlers/newsHeadlineFeeds';
const raw=(file:string)=>readFileSync('tests/fixtures/news-relax/'+file,'utf8');
const hn=raw('hn-mars-7d.json');
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.clearAllMocks();resetNewsCircuitForTests();resetHeadlineFeedsForTests();});
function replay(mode:'wide'|'overlap'|'category'|'empty'|'exact'|'gnews_kw'='wide'){
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-25T15:35:30Z'));
 const f=vi.fn(async(u:any)=>{const url=new URL(String(u));
  if(url.hostname==='api.gdeltproject.org')throw Error('GDELT forbidden hot path');
  if(url.hostname==='hn.algolia.com')return new Response(mode==='exact'||(mode==='wide'&&url.searchParams.has('optionalWords'))?hn:'{"hits":[]}');
  // The widened Google News leg is replayed from the BBC science capture, so the relevance filter here is proven against
  // BBC markup and not against a recorded news.google.com RSS document. Left as-is rather than re-recording a live feed;
  // the parse shape is the same RSS the Google News endpoint returns, but the capture provenance is not Google News.
  if(url.hostname==='news.google.com'){const q=url.searchParams.get('q')??'';return new Response(mode==='gnews_kw'&&!q.includes(' ')?raw('science_and_environment.xml'):'<rss><channel></channel></rss>');}
  const category=url.pathname.split('/')[2];
  if(mode==='empty'||mode==='wide'||mode==='exact'||mode==='gnews_kw')return new Response('<rss><channel></channel></rss>');
  // Real BBC captures, not invented headline data. Category-only scenario uses
  // a topic whose other keywords do not overlap the captured titles.
  return new Response(raw(category+'.xml'));
 });vi.stubGlobal('fetch',f);return f;
}
it('widened HN any-keyword closest match names 7 days, lowers confidence and retains bytes',async()=>{
 const f=replay();const out=await handleNewsHeadlines({topic:'Mars rover mission',anything:'existing ignored key'});
 expect(out.top_headline).not.toBeNull();expect(parseHn(hn).some(i=>i.title===out.top_headline)).toBe(true);
 expect(out.confidence).toBeLessThan(0.8);
 // Served prose, not just fields: no exact match exists in the requested window,
 // and the fallback item's age is not something the code established, so the
 // sentence must not characterise it either way.
 const served=String(out.answer);
 // The graded text is the list: a header that names the topic and restates the window once,
 // then one numbered line per real title with its outlet. The fallback reason is data.
 expect(served.startsWith('Closest headlines for "Mars rover mission", last 24h (no exact match in the window):')).toBe(true);
 expect(served).toMatch(/\n1\. .+ \(Hacker News\)/);
 expect(served).not.toContain('Top headlines for "Mars rover mission"');
 expect(String(out.match_scope)).toContain('HN Algolia any-keyword match in the widened 7 days window');
 const wideCall=f.mock.calls.map(([u])=>new URL(String(u))).find(u=>u.searchParams.has('optionalWords'))!;
 expect(wideCall.searchParams.get('numericFilters')).toBe('created_at_i>'+String(Math.floor(Date.now()/1000)-7*86400));expect(JSON.parse(wideCall.searchParams.get('optionalWords')!)).toEqual(['mars','rover','mission']);
 const d=(out.headline_details as any[])[0];expect(d.url).toMatch(/^https:\/\//);expect(Date.parse(d.published)).toBeLessThanOrEqual(Date.now());
 expect(String(vi.mocked(saveReceipt).mock.calls[0][1])).toContain(JSON.stringify(hn));
 expect(f.mock.calls.some(([u])=>String(u).includes('gdelt'))).toBe(false);
});
it('BBC overlap is disclosed and attempted only after empty widened HN',async()=>{
 replay('overlap');const feed=parseBbcRss(raw('science_and_environment.xml'));const word=feed[0].title.toLowerCase().split(/[^a-z0-9]+/).find(w=>w.length>5)!;
 const out=await handleNewsHeadlines({topic:word+' zzqnovelterm'});expect(out.top_headline).not.toBeNull();
 expect(String(out.answer).startsWith(`Closest headlines for "${word} zzqnovelterm", last 24h (no exact match in the window):`)).toBe(true);
 expect(String(out.match_scope)).toContain('BBC title keyword overlap');
 expect(out.confidence).toBeLessThan(0.8);
});
it('mapped category last resort is disclosed rather than exact niche match',async()=>{
 replay('category');const out=await handleNewsHeadlines({topic:'astronomy zzqnovelterm'});expect(out.top_headline).not.toBeNull();
 expect(String(out.match_scope)).toContain('most recent item in closest mapped category feed BBC science_and_environment');
 expect(String(out.answer)).not.toContain('Top headlines for');
 expect(out.confidence).toBeLessThan(0.8);
});
it('empty everywhere remains null with reason, and never says verified beside a null graded field',async()=>{replay('empty');const out=await handleNewsHeadlines({topic:'Mars rover mission'});expect(out.top_headline).toBeNull();expect(out.headlines).toEqual([]);expect(String(out.answer)).toContain('No headline matching');expect(out.verdict).toBe('no_data');expect(out.confidence).toBe(0);expect(String(out.answer)).toContain('top_headline is null because nothing matched, not because the field could not be measured');});
it('a phrase search that finds nothing is widened to its own keyword, and an item sharing no keyword is not served',async()=>{const f=replay('gnews_kw');const out=await handleNewsHeadlines({topic:'Mars rover mission',window_hours:'168'});const asked=f.mock.calls.map(c=>String(c[0])).filter(u=>u.includes('news.google.com'));expect(asked.length).toBe(2);expect(asked[1]).toContain('q=mission');// the widened feed is the real science capture: 42 items, none of which names mars, rover or mission
 expect(out.top_headline).toBeNull();expect(out.verdict).toBe('no_data');expect(String(out.answer)).toContain('No headline matching');});
it('a widened keyword query whose item shares two distinct topic keywords is served, and the served title carries both',async()=>{const f=replay('gnews_kw');const out=await handleNewsHeadlines({topic:'asteroid earth',window_hours:'168'});const asked=f.mock.calls.map(c=>String(c[0])).filter(u=>u.includes('news.google.com'));expect(asked.length).toBe(2);expect(asked[1]).toContain('q=asteroid');expect(out.top_headline).not.toBeNull();const t=String(out.top_headline).toLowerCase();expect(t).toContain('asteroid');expect(t).toContain('earth');expect(out.confidence).toBeLessThan(0.8);expect(String(out.answer)).toContain('Closest headlines for "asteroid earth"');expect(String(out.match_scope)).toContain('Google News keyword search for "asteroid"');expect(out.match_scope).toContain('Google News keyword search');});
it('a widened item matching only one of two topic keywords is not served: Mission-Impossible-shaped noise stays out',async()=>{const f=replay('gnews_kw');const out=await handleNewsHeadlines({topic:'storm mission',window_hours:'168'});const asked=f.mock.calls.map(c=>String(c[0])).filter(u=>u.includes('news.google.com'));expect(asked.length).toBe(2);expect(asked[1]).toContain('q=mission');expect(out.top_headline).toBeNull();expect(out.verdict).toBe('no_data');expect(String(out.answer)).toContain('No headline matching');expect(String(out.fallbacks)).toContain("found nothing matching at least 2 of the topic's keywords");});
it('a widened Google News request that FAILS is recorded as failed, not as a relevance result',async()=>{const f=replay('gnews_kw');const base=f.getMockImplementation()!;f.mockImplementation(async(u:any)=>{const url=new URL(String(u));if(url.hostname==='news.google.com'&&!String(url.searchParams.get('q')??'').includes(' '))throw new Error('connection reset');return base(u);});const out=await handleNewsHeadlines({topic:'asteroid earth',window_hours:'168'});expect(out.top_headline).toBeNull();expect(out.verdict).toBe('no_data');const wide=JSON.parse(String(vi.mocked(saveReceipt).mock.calls.at(-1)![1]));expect(wide.gnews_widening).toBe('failed');expect(wide.wide_gnews_raw).toBeNull();expect(String(out.fallbacks)).toContain('the Google News keyword widening ran (q="asteroid") but the request failed, so it returned no feed to rank');// a failed request must never be reported as a relevance outcome
 expect(String(out.fallbacks)).not.toContain("found nothing matching at least 2 of the topic's keywords");});
it('an HTML body through the widened Google News leg is a failed widening, not a relevance result',async()=>{const f=replay('gnews_kw');const base=f.getMockImplementation()!;f.mockImplementation(async(u:any)=>{const url=new URL(String(u));if(url.hostname==='news.google.com'&&!String(url.searchParams.get('q')??'').includes(' '))return new Response('<!DOCTYPE html><html><body><h1>429 Too Many Requests</h1></body></html>',{status:200});return base(u);});const out=await handleNewsHeadlines({topic:'asteroid earth',window_hours:'168'});expect(out.top_headline).toBeNull();const wide=JSON.parse(String(vi.mocked(saveReceipt).mock.calls.at(-1)![1]));expect(wide.gnews_widening).toBe('failed');expect(String(out.fallbacks)).toContain('the Google News keyword widening ran (q="asteroid") but the request failed, so it returned no feed to rank');expect(String(out.fallbacks)).not.toContain("found nothing matching at least 2 of the topic's keywords");});
it('a balanced RSS with no complete item through the widened leg is a failed widening too',async()=>{const f=replay('gnews_kw');const base=f.getMockImplementation()!;f.mockImplementation(async(u:any)=>{const url=new URL(String(u));if(url.hostname==='news.google.com'&&!String(url.searchParams.get('q')??'').includes(' '))return new Response('<?xml version="1.0"?><rss version="2.0"><channel><title>g</title><item /></channel></rss>',{status:200});return base(u);});const out=await handleNewsHeadlines({topic:'asteroid earth',window_hours:'168'});const wide=JSON.parse(String(vi.mocked(saveReceipt).mock.calls.at(-1)![1]));expect(wide.gnews_widening).toBe('failed');expect(String(out.fallbacks)).toContain('but the request failed, so it returned no feed to rank');expect(String(out.fallbacks)).not.toContain("found nothing matching at least 2 of the topic's keywords");});
it('the served widened Google News leg is captured in the receipt and named in the source field',async()=>{const f=replay('gnews_kw');const out=await handleNewsHeadlines({topic:'asteroid earth',window_hours:'168'});const wide=JSON.parse(String(vi.mocked(saveReceipt).mock.calls.at(-1)![1]));expect(wide.gnews_widening).toBe('ran');expect(String(wide.wide_gnews_url)).toContain('news.google.com');expect(String(wide.wide_gnews_url)).toContain('q=asteroid');expect(wide.wide_gnews_raw).toBe(raw('science_and_environment.xml'));const src=String((out as any).source??"");expect(src).toContain(String(wide.wide_gnews_url));expect(src.split(";")[0].trim().endsWith(String(wide.wide_gnews_url))).toBe(true);});
it('a single-keyword topic does not claim a Google News widening that never ran',async()=>{const f=replay('empty');const out=await handleNewsHeadlines({topic:'zzqnonexistent'});const google=f.mock.calls.map(c=>String(c[0])).filter(u=>u.includes('news.google.com'));expect(google.length).toBe(1);expect(out.top_headline).toBeNull();expect(String(out.fallbacks)).toContain('the Google News keyword widening was skipped because the topic has a single keyword');expect(String(out.fallbacks)).not.toContain('Google News keyword widening ran');});
it('the widened kind is its own closed-list label, not other',()=>{expect(relaxedKind('Google News keyword search for "asteroid", last 168h')).toBe('gnews_keyword');expect(relaxedKind('HN Algolia any-keyword match in the widened 7 days window')).toBe('hn7_any_keyword');expect(relaxedKind(null)).toBe('none');});
it('the Google News widening is skipped when its deadline cannot pay for it',async()=>{const real=Date.now;const t0=real();let n=0;const spy=vi.spyOn(Date,'now').mockImplementation(()=>{n++;return n<=3?t0:t0+3000;});const f=vi.fn(async(_u:any)=>new Response('<rss><channel></channel></rss>'));vi.stubGlobal('fetch',f);let out:any;try{out=await handleNewsHeadlines({topic:'Mars rover mission'});}finally{spy.mockRestore();}const queries=f.mock.calls.map((c:any)=>String(c[0])).filter((u:string)=>u.includes('news.google.com')).map((u:string)=>new URL(u).searchParams.get('q')??'');expect(queries.length).toBeGreaterThan(0);expect(queries.filter(q=>q!==''&&!q.includes(' '))).toEqual([]);expect(out.top_headline).toBeNull();expect(String(out.fallbacks)).toContain('the Google News keyword widening was skipped because its deadline was spent');expect(String(out.fallbacks)).not.toContain('Google News keyword widening ran');});

it('exact headline path confidence unchanged and no false relaxed claim',async()=>{replay('exact');const title=parseHn(hn)[0].title;const out=await handleNewsHeadlines({topic:title,window_hours:'168'});expect(out.top_headline).toBe(title);expect(out.confidence).toBe(0.8);expect(String(out.answer).startsWith(`Top headlines for "${title}", last 168h:\n1. ${title} (`)).toBe(true);expect(out.answer).not.toContain('Closest headlines for');});
it('a topic naming a region and a category maps to the specific category, and a bare region word does not',async()=>{
 const {topicFeed}=await import('../src/handlers/newsHeadlines');
 expect(topicFeed('us technology')?.url).toContain('/technology/');
 expect(topicFeed('europe technology')?.url).toContain('/technology/');
 expect(topicFeed('climate us')?.url).toContain('/science_and_environment/');
 expect(topicFeed('world')?.url).toContain('/world/');
 // Two specific categories at once are genuinely ambiguous and map to nothing.
 expect(topicFeed('technology health')).toBeNull();
 expect(topicFeed('business science')).toBeNull();
 // A bare "us" is a pronoun as often as a country, and it is not a region request.
 expect(topicFeed('us')).toBeNull();
});
it('BBC feeds cached60s with original acquisition evidence, expiry refetches',async()=>{
 const f=replay('category');await handleNewsHeadlines({topic:'astronomy zzqnovelterm'});const first=JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1])).bbc_feed_captures;
 await vi.advanceTimersByTimeAsync(59000);await handleNewsHeadlines({topic:'astronomy zzqnovelterm'});
 expect(f.mock.calls.filter(([u])=>String(u).includes('feeds.bbci')).length).toBe(5);
 expect(JSON.parse(String(vi.mocked(saveReceipt).mock.calls[1][1])).bbc_feed_captures).toEqual(first);
 await vi.advanceTimersByTimeAsync(1001);await handleNewsHeadlines({topic:'astronomy zzqnovelterm'});expect(f.mock.calls.filter(([u])=>String(u).includes('feeds.bbci')).length).toBe(10);
});
it.each(['space','science','astronomy','nasa','mars','climate','health','medicine','energy','crypto','ai'])('maps %s explicitly',topic=>expect(topicFeed(topic)).not.toBeNull());
it('stopwords dropped from widened any-keyword request',async()=>{const f=replay();await handleNewsHeadlines({topic:'the Mars rover mission and the news'});const u=f.mock.calls.map(([u])=>new URL(String(u))).find(u=>u.searchParams.has('optionalWords'))!;expect(JSON.parse(u.searchParams.get('optionalWords')!)).toEqual(['mars','rover','mission']);});
it('fallback rejects older-than7day captured news, never invents freshness',async()=>{replay('wide');vi.setSystemTime(new Date('2027-01-25T15:35:30Z'));const out=await handleNewsHeadlines({topic:'Mars rover mission'});expect(out.top_headline).toBeNull();});
it('failed or invalid BBC responses are not cached as successful empty feeds',async()=>{const f=replay('category');f.mockImplementation(async()=>new Response('<html>unavailable</html>'));await expect(handleNewsHeadlines({topic:'astronomy zzqnovelterm'})).rejects.toMatchObject({code:'NEWS_INDEXES_UNREACHABLE'});const first=f.mock.calls.filter(([u])=>String(u).includes('feeds.bbci')).length;await expect(handleNewsHeadlines({topic:'astronomy zzqnovelterm'})).rejects.toMatchObject({code:'NEWS_INDEXES_UNREACHABLE'});expect(f.mock.calls.filter(([u])=>String(u).includes('feeds.bbci')).length).toBe(first+5);});

it.each(['wide','overlap','category'] as const)('%s fallback excludes genuinely future captured headlines from answer and receipt matches',async mode=>{
 replay(mode);
 const captured=mode==='wide'?parseHn(hn):parseBbcRss(raw('science_and_environment.xml'));
 // Freeze before every actual captured publication, rather than advancing the
 // clock (which would exercise only the lower/old-news boundary).
 const allCaptured=mode==='wide'?captured:['science_and_environment','technology','world','business','health'].flatMap(c=>parseBbcRss(raw(c+'.xml')));
 const requestClock=Math.min(...allCaptured.map(i=>Date.parse(i.published)))-1000;
 expect(allCaptured.length).toBeGreaterThan(0);
 expect(allCaptured.every(i=>Date.parse(i.published)>requestClock)).toBe(true);
 vi.setSystemTime(new Date(requestClock));
 const overlapWord=captured[0].title.toLowerCase().split(/[^a-z0-9]+/).find(w=>w.length>5)!;
 const topic=mode==='wide'?'Mars rover mission':mode==='overlap'?overlapWord+' zzqnovelterm':'astronomy zzqnovelterm';
 const out=await handleNewsHeadlines({topic});
 expect(out.top_headline).toBeNull();expect(out.headlines).toEqual([]);expect(out.urls).toEqual([]);
 const evidence=JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1]));
 expect(evidence.relaxed_match).toBeNull();
 for(const key of ['hn_matches','gnews_matches','bbc_matches','topic_feed_items'])expect(evidence[key]).toEqual([]);
 // Future bytes remain inspectable raw evidence, never accepted match rows.
 expect(mode==='wide'?evidence.wide_hn_raw:evidence.bbc_feed_captures[0].raw).toBe(mode==='wide'?hn:raw('science_and_environment.xml'));
});

it('headlines all-down error lists only requested sources, no omitted index',async()=>{
 const f=replay();f.mockImplementation(async()=>{throw Error('source unavailable');});
 const err=await handleNewsHeadlines({topic:'Mars rover mission'}).catch(e=>e);
 expect(err.code).toBe('NEWS_INDEXES_UNREACHABLE');expect(err.message).not.toContain('GDELT');
 for(const label of ['Hacker News story index (Algolia API)','Google News','BBC science_and_environment','BBC technology','BBC world','BBC business','BBC health'])expect(err.message).toContain(label);
 expect(saveReceipt).not.toHaveBeenCalled();
});
it('widened HN uses remaining shared deadline after strict HN empties at2000ms',async()=>{
 replay();let wideStarted:number|null=null;
 vi.stubGlobal('fetch',async(u:any)=>{
  const url=new URL(String(u));
  if(url.hostname==='hn.algolia.com'){
   if(url.searchParams.has('optionalWords')){wideStarted=Date.now();return new Promise<Response>(()=>{});}
   await new Promise(resolve=>setTimeout(resolve,2000));return new Response('{"hits":[]}');
  }
  return new Response('<rss><channel></channel></rss>');
 });
 const start=Date.now();let settled=false;
 const pending=handleNewsHeadlines({topic:'Mars rover mission'}).then(out=>{settled=true;return out;});
 await vi.advanceTimersByTimeAsync(2000);expect(wideStarted).toBe(start+2000);
 await vi.advanceTimersByTimeAsync(499);expect(settled).toBe(false);
 await vi.advanceTimersByTimeAsync(1);expect(settled).toBe(true);
 const out=await pending;expect(Date.now()-start).toBe(2500);expect(out.top_headline).toBeNull();expect(saveReceipt).toHaveBeenCalledOnce();
});
