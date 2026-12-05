import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {parsePeriod} from '../src/handlers/filings';
it.each(['last 30 days','past 30 days','last 2 weeks','last 12 months','last year','the past 7 days'])('lookback %s resolves to a window',(p)=>{
 const r=parsePeriod(p);expect(r.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);expect(r.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);expect(r.start<r.end).toBe(true);
});
it('last 30 days ends today and starts 30 days back',()=>{
 const r=parsePeriod('last 30 days');const end=Date.parse(r.end+'T00:00:00Z'),start=Date.parse(r.start+'T00:00:00Z');
 expect(Math.round((end-start)/86400000)).toBe(30);
});

beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));});
afterEach(()=>{vi.useRealTimers();});
it('F1 label is exactly "last 30 days (start..end)" under a fixed clock',()=>{
 expect(parsePeriod('last 30 days')).toEqual({start:'2026-11-05',end:'2026-12-05',label:'last 30 days (2026-11-05..2026-12-05)'});
});
it('F2 last 2 weeks is exactly 14 days',()=>{
 expect(parsePeriod('last 2 weeks')).toEqual({start:'2026-11-21',end:'2026-12-05',label:'last 2 weeks (2026-11-21..2026-12-05)'});
});
it('F3 36500 days is accepted and 36501 is refused',()=>{
 expect(parsePeriod('last 36500 days').label).toMatch(/^last 36500 days \(/);
 expect(()=>parsePeriod('last 36501 days')).toThrow();
 expect(()=>parsePeriod('last 5215 weeks')).toThrow();
});
