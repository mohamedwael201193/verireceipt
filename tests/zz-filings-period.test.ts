import {expect,it} from 'vitest';
import {parsePeriod} from '../src/handlers/filings';
it.each(['last 30 days','past 30 days','last 2 weeks','last 12 months','last year','the past 7 days'])('lookback %s resolves to a window',(p)=>{
 const r=parsePeriod(p);expect(r.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);expect(r.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);expect(r.start<r.end).toBe(true);
});
it('last 30 days ends today and starts 30 days back',()=>{
 const r=parsePeriod('last 30 days');const end=Date.parse(r.end+'T00:00:00Z'),start=Date.parse(r.start+'T00:00:00Z');
 expect(Math.round((end-start)/86400000)).toBe(30);
});
