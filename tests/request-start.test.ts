import {it,expect,vi,afterEach,describe} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH=mkdtempSync('/tmp/request-start-')+'/db';
import {buildServer} from '../src/server';
import {recordRequestArrival,recordRequestCompletion,safeRequestEnums,resetRequestMetricsForTests} from '../src/core/requestMetrics';
afterEach(()=>{vi.restoreAllMocks();resetRequestMetricsForTests();});
it('logs start with fixed intent keys and only canonical route-owned enums',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 recordRequestArrival('/v1/filings',{entity:'PRIVATE_NAME',period:'last 12 months',form_type:'10-k',PRIVATE_KEY:'PRIVATE_SECRET'});
 expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({event:'request_start',intent:'REGULATORY_FILING_MONITOR_GENERAL',path:'/v1/filings',param_keys:['entity','form_type','period'],input_enums:{form_type:'10-K',period_kind:'relative_months'}});
 expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
 recordRequestCompletion('/v1/filings',422,1,{errorCode:'MULTIPLE_FORM_TYPES'});expect(JSON.parse(log.mock.calls[1][0] as string).error_code).toBe('MULTIPLE_FORM_TYPES');
});
it('never echoes free text values, unknown keys, arbitrary errors or route fields',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 for(const route of ['/v1/filings','/v1/code-patch','/v1/weather-forecast','/v1/dns','/v1/fx','/v1/balance'])recordRequestArrival(route,{entity:'private@example.com',patch:'private@example.com',location:'private@example.com',chain:'private@example.com',base:'private@example.com',form_type:'private@example.com',period:'private@example.com',record_type:'private@example.com','private@example.com':'secret'});
 expect(JSON.stringify(log.mock.calls)).not.toContain('private@example.com');expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
 expect(safeRequestEnums('/v1/weather-forecast',{chain:'ethereum',form_type:'10-K'})).toEqual({});
});
it('does not execute getters or log unknown routes',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});const query=Object.defineProperty({},'form_type',{get(){throw new Error('PRIVATE');}});
 recordRequestArrival('/v1/filings',query);expect(JSON.parse(log.mock.calls[0][0] as string).input_enums).toEqual({});recordRequestArrival('/PRIVATE',query);expect(log).toHaveBeenCalledTimes(1);
});
it('has finite classifications rather than exposing dates or values',()=>{
 expect(safeRequestEnums('/v1/filings',{period:'2026',form:'10-K, 10-Q'})).toEqual({period_kind:'year',form:'other'});
 expect(safeRequestEnums('/v1/filings',{period:'2026-01-01..2026-03-31'})).toEqual({period_kind:'date_range'});
 expect(safeRequestEnums('/v1/balance',{chain:'Ethereum',amount:'1234',address:'secret'})).toEqual({chain:'ethereum'});
});
// Brief 17: unmapped_request. Closed labels only; no path text, no query keys or values, no IPs; one line per route-shape label per minute.
import {unmappedRouteShape,unmappedMethodClass} from '../src/core/requestMetrics';
const lines=(log:any)=>log.mock.calls.map((c:any[])=>JSON.parse(c[0] as string));
it('unmapped_request: route-shape labels are a closed set and ignore the query string',()=>{
 const cases:[string,string][]=[['/','root'],['/?x=1','root'],['/health','health'],['/health/deep','health'],['/v1/receipts/abc','receipts'],['/receipts/abc','receipts'],['/api','api'],['/api/v1/x','api'],['/v1','v1_prefix_unknown'],['/v1/not-a-real-route?q=PRIVATE','v1_prefix_unknown'],['/robots.txt','non_v1'],['/v2/anything','non_v1'],['no-slash','other']];
 for(const [u,l] of cases)expect(unmappedRouteShape(u),u).toBe(l);
 expect(unmappedRouteShape(undefined)).toBe('other');expect(unmappedRouteShape(42)).toBe('other');
});
it('unmapped_request: method classes are a closed set',()=>{
 expect([unmappedMethodClass('GET'),unmappedMethodClass('post'),unmappedMethodClass('HEAD'),unmappedMethodClass('OPTIONS'),unmappedMethodClass('PROPFIND'),unmappedMethodClass(undefined)]).toEqual(['get','post','head','options','other','other']);
});
it('unmapped_request: logs one closed-label line, never the path, query or values',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 recordRequestArrival(undefined,{entity:'PRIVATE_NAME',secret:'PRIVATE_SECRET'},{method:'GET',url:'/v1/PRIVATE-route?token=PRIVATE_TOKEN&entity=PRIVATE_NAME'});
 expect(lines(log)).toEqual([{event:'unmapped_request',method_class:'get',route_shape:'v1_prefix_unknown'}]);
 expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
});
it('unmapped_request: rate limited to one line per route-shape per minute, shapes independent',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
 try{
  for(let i=0;i<5;i++)recordRequestArrival(undefined,{},{method:'GET',url:'/v1/x'+i});
  expect(lines(log)).toHaveLength(1);
  recordRequestArrival(undefined,{},{method:'POST',url:'/robots.txt'});expect(lines(log)).toHaveLength(2);
  vi.setSystemTime(new Date('2026-12-03T00:00:59Z'));recordRequestArrival(undefined,{},{method:'GET',url:'/v1/y'});expect(lines(log)).toHaveLength(2);
  vi.setSystemTime(new Date('2026-12-03T00:01:00Z'));recordRequestArrival(undefined,{},{method:'GET',url:'/v1/y'});expect(lines(log)).toHaveLength(3);
 }finally{vi.useRealTimers();}
});
it('unmapped_request: mapped routes and calls without request shape emit nothing new',()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 recordRequestArrival('/v1/filings',{},{method:'GET',url:'/v1/filings'});expect(lines(log).map((l:any)=>l.event)).toEqual(['request_start']);
 recordRequestArrival(undefined,{});expect(lines(log)).toHaveLength(1);
});
it('unmapped_request: counts still arrive under other and a throwing request shape never breaks',()=>{
 vi.spyOn(console,'info').mockImplementation(()=>{});
 const bad=Object.defineProperty({},'url',{get(){throw new Error('PRIVATE');}});
 expect(()=>recordRequestArrival(undefined,{},bad)).not.toThrow();
});
it('unmapped_request: through the real server an unknown /v1 path and the health route are labelled, status and body unchanged',async()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});const app=buildServer();
 const miss=await app.inject({method:'GET',url:'/v1/PRIVATE-unknown?token=PRIVATE_TOKEN'});
 expect(miss.statusCode).toBe(404);expect(miss.body).not.toContain('unmapped');
 const u=lines(log).filter((l:any)=>l.event==='unmapped_request');
 expect(u).toEqual([{event:'unmapped_request',method_class:'get',route_shape:'v1_prefix_unknown'}]);
 expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
 await app.close();
});

// A served chain must never log as "other": gas serves fourteen chains and this label set had ten, so linea, scroll,
// zksync-era and mantle were indistinguishable in the logs from a chain we declined.
describe("gas chain labels name what the handler actually serves", () => {
  const chainOf = (asked: string) => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    recordRequestArrival('/v1/gas-price', { chain: asked });
    return JSON.parse(log.mock.calls[log.mock.calls.length - 1][0] as string);
  };
  it.each([
    ["linea", "linea"], ["scroll", "scroll"], ["zksync-era", "zksync-era"], ["mantle", "mantle"],
    ["Linea", "linea"], ["  ZKsync-Era ", "zksync-era"],
  ])("a served chain %s logs as %s, never other", (asked, label) => {
    expect(chainOf(asked).input_enums).toEqual({ chain: label });
  });
  it.each(["solana", "tron", "celo", "blast", "sui"])("a chain we decline is named too: %s", (asked) => {
    expect(chainOf(asked).input_enums).toEqual({ chain: asked });
  });
  it("an unknown value still logs other and never the raw text", () => {
    const line = chainOf("PRIVATE-CHAIN-NAME");
    expect(line.input_enums).toEqual({ chain: "other" });
    expect(JSON.stringify(line)).not.toContain("PRIVATE-CHAIN-NAME");
  });
});
