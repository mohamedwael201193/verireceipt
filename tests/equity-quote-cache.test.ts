import {it,expect,vi,beforeEach,afterEach} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/equity-cache-');process.env.SQLITE_PATH=join(dir,'r.sqlite');
import {cachedEquityQuote,cachedYahooSearch,noteYahooRateLimit,assertYahooAllowed,resetEquityCacheForTests} from '../src/handlers/equityQuoteCache';import {handleFinancialData} from '../src/handlers/financialData';import {getReceiptEvidence} from '../src/core/storage';
beforeEach(()=>{resetEquityCacheForTests();vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-23T12:00:00Z'));vi.stubEnv('SEC_USER_AGENT','recorded-replay-only');});afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();});
const ok=()=>{};
it('single acquisition deduplicates concurrent reads and preserves original bytes/time',async()=>{
 const load=vi.fn(async()=> 'real');const results=await Promise.all([cachedEquityQuote('AAPL',load,ok),cachedEquityQuote('AAPL',load,ok)]);expect(load).toHaveBeenCalledTimes(1);expect(results[0]).toEqual(results[1]);
});
it.each(['600',new Date('2026-11-23T12:10:00Z').toUTCString()])('respects RetryAfter %s on the key that was refused',async retry=>{
 noteYahooRateLimit('quote:AAPL',retry);expect(()=>assertYahooAllowed('quote:AAPL')).toThrow('cooldown');await vi.advanceTimersByTimeAsync(599999);expect(()=>assertYahooAllowed('quote:AAPL')).toThrow();await vi.advanceTimersByTimeAsync(1);expect(()=>assertYahooAllowed('quote:AAPL')).not.toThrow();
});
it('cold cache refuses during cooldown with no loader call, minimum60seconds',async()=>{
 noteYahooRateLimit('quote:MSFT','1');const load=vi.fn(async()=> 'fake');await expect(cachedEquityQuote('MSFT',load,ok)).rejects.toThrow('cooldown');expect(load).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(60000);expect(()=>assertYahooAllowed('quote:MSFT')).not.toThrow();
});
it('bounded cooldown map evicts the soonest-expiring key, never the oldest inserted',async()=>{
 const cap=512;for(let i=0;i<300;i++)noteYahooRateLimit('quote:A'+i,'600');noteYahooRateLimit('quote:SOON','60');for(let i=0;i<cap-301;i++)noteYahooRateLimit('quote:B'+i,'600');
 expect(()=>assertYahooAllowed('quote:SOON')).toThrow();expect(()=>assertYahooAllowed('quote:A0')).toThrow();
 noteYahooRateLimit('quote:NEW','600');
 expect(()=>assertYahooAllowed('quote:SOON')).not.toThrow();
 expect(()=>assertYahooAllowed('quote:A0')).toThrow();expect(()=>assertYahooAllowed('quote:B0')).toThrow();expect(()=>assertYahooAllowed('quote:NEW')).toThrow();
});
it('an expired cooldown is dropped at the bound without evicting a live key',async()=>{
 const cap=512;noteYahooRateLimit('quote:OLD','1');await vi.advanceTimersByTimeAsync(60001);for(let i=0;i<cap-1;i++)noteYahooRateLimit('quote:K'+i,'600');
 noteYahooRateLimit('quote:NEW','600');
 expect(()=>assertYahooAllowed('quote:K0')).toThrow();expect(()=>assertYahooAllowed('quote:NEW')).toThrow();
});
it('the reported-shares observation key cannot be reached by caller text',async()=>{
 const {cachedReportedShares}=await import('../src/handlers/equityQuoteCache');
 const load=vi.fn(async()=> 'x');await cachedReportedShares('VOD.L',load,()=>{});await cachedYahooSearch('reported-shares:VOD.L',load,()=>{});await cachedYahooSearch('internal:reported-shares:VOD.L',load,()=>{});
 expect(load).toHaveBeenCalledTimes(3);
});
it('stale exact bytes expire at15minutes and never cross ticker identity',async()=>{
 const first=await cachedEquityQuote('AAPL',async()=> 'real',ok);await vi.advanceTimersByTimeAsync(300001);noteYahooRateLimit('quote:AAPL','900');const load=vi.fn(async()=> 'fake');const stale=await cachedEquityQuote('AAPL',load,ok);expect(stale.body).toBe(first.body);expect(stale.fetchedAt).toBe(first.fetchedAt);expect(stale.staleReason).toContain('429');expect(load).not.toHaveBeenCalled();const other=await cachedEquityQuote('MSFT',load,ok);expect(other.body).toBe('fake');expect(other.body).not.toBe(first.body);await vi.advanceTimersByTimeAsync(599999);await expect(cachedEquityQuote('AAPL',load,ok)).rejects.toThrow();
});
it('invalid200 never falls back or replaces the last valid observation',async()=>{
 await cachedEquityQuote('AAPL',async()=> 'real',ok);await vi.advanceTimersByTimeAsync(300001);await expect(cachedEquityQuote('AAPL',async()=> 'invalid',body=>{if(body==='invalid')throw new Error('invalid');})).rejects.toThrow('invalid');noteYahooRateLimit('quote:AAPL',null);expect((await cachedEquityQuote('AAPL',async()=> 'fake',ok)).body).toBe('real');
});
it('handler replays real captures then discloses429 with identical quote evidence and observed age',async()=>{
 const chart=readFileSync(join(__dirname,'fixtures/financial-data/yahoo-chart-aapl.json'),'utf8'),shares=readFileSync(join(__dirname,'fixtures/financial-data/sec-aapl-shares.json'),'utf8'),tickers=readFileSync(join(__dirname,'fixtures/corporate-registry/company-tickers-excerpt.json'),'utf8');let limited=false,calls=0;
 vi.stubGlobal('fetch',async(url:unknown)=>{const u=String(url);if(u.includes('sec.gov'))return new Response(u.includes('companyconcept')?shares:tickers);calls++;return limited?new Response('',{status:429,headers:{'retry-after':'600'}}):new Response(chart);});
 const first=await handleFinancialData({asset:'AAPL'});await vi.advanceTimersByTimeAsync(300001);limited=true;const stale=await handleFinancialData({asset:'AAPL'});expect(calls).toBe(2);expect(stale.market_cap_usd).toBe(first.market_cap_usd);expect(stale.as_of).toBe(first.as_of);expect(stale.stale).toBe(true);expect(stale.verdict).toBe('stale');expect(stale.quote_age_seconds).toBe(300);expect(stale.answer).toContain('mixed-age derivation');expect(stale.answer).toContain('not current market data');const e=await getReceiptEvidence((stale.receipt as any).receipt_id);const d=JSON.parse(e.evidence!.toString());expect(d.raw_bodies.yahoo_chart).toBe(chart);expect(d.quote_fetched_at).toBe(first.quote_fetched_at);
 await handleFinancialData({asset:'AAPL'});expect(calls).toBe(2);
});
