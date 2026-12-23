import {afterAll,afterEach,describe,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/travel-date-clause-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleTravelDisruption,splitTravelRoute} from '../src/handlers/travelDisruption';import {getReceiptEvidence} from '../src/core/storage';import {resetFlightSourcesForTests} from '../src/handlers/flightStatus';
// Brief 16a. AA100 is a real FlightStats capture (JFK-LHR, provider flight_date 2026-11-25). Any other flight is that capture with
// carrier, number and airports rewritten: SYNTHETIC EDIT, labelled. The FAA body is the real recorded NAS snapshot. No live calls.
const aa100=readFileSync(join(__dirname,'fixtures/flight-status/AA100.json'),'utf8'),nas=readFileSync(join(__dirname,'fixtures/travel-disruption/faa-nas-status-snapshot.xml'),'utf8');
const html=(raw:string)=>'<script>__NEXT_DATA__ = '+raw+';__NEXT_LOADED_PAGES__=[];</script>';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));afterEach(()=>{resetFlightSourcesForTests();vi.useRealTimers();vi.unstubAllGlobals();});
function synth(carrier:string,num:string,from:string,to:string){const d=JSON.parse(aa100);const f=d.props.initialState.flightTracker.flight;d.query={carrierCode:carrier,flightNumber:num};f.ticketHeader.carrier.fs=carrier;f.ticketHeader.flightNumber=num;f.resultHeader.carrier.fs=carrier;f.resultHeader.flightNumber=num;f.departureAirport.iata=from;f.departureAirport.fs=from;f.arrivalAirport.iata=to;f.arrivalAirport.fs=to;f.resultHeader.departureAirportFS=from;f.resultHeader.arrivalAirportFS=to;return JSON.stringify(d);}
function run(body:string,flightstats:'page'|'missing'='page'){vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-25T23:50:00Z'));const urls:string[]=[];vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);urls.push(url);if(url.includes('flightstats'))return flightstats==='page'?new Response(html(body)):new Response('no embedded record');if(url.includes('nasstatus'))return new Response(nas);return new Response('{"response":"unknown callsign"}');});return urls;}

describe('splitTravelRoute date clause',()=>{
  it('strips a trailing date after AAA-BBB and "A to B" and returns it',()=>{
    expect(splitTravelRoute('LHR-JFK on 2026-12-02')).toEqual({origin:'LHR',destination:'JFK',date:'2026-12-02'});
    expect(splitTravelRoute('FRA-JFK ON 2026-12-02')).toEqual({origin:'FRA',destination:'JFK',date:'2026-12-02'});
    expect(splitTravelRoute('Chicago to Denver on 2026-12-02')).toEqual({origin:'Chicago',destination:'Denver',date:'2026-12-02'});
  });
  it('no date clause leaves results unchanged (no date key)',()=>{
    expect(splitTravelRoute('LHR-JFK')).toEqual({origin:'LHR',destination:'JFK'});
    expect(splitTravelRoute('BWI to MCO')).toEqual({origin:'BWI',destination:'MCO'});
  });
  it('only a well-formed ISO date is a date clause',()=>{
    expect(splitTravelRoute('LHR-JFK on tomorrow')).toBeNull();
    expect(splitTravelRoute('LHR-JFK on 2026-12-2')).toBeNull();
  });
});
describe('travel disruption with a date clause',()=>{
  it('matching date + matching route returns the flight-level result (real AA100 capture, 2026-11-25)',async()=>{
    run(aa100);const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-11-25'});
    expect(r).toMatchObject({verdict:'no disruption reported',disruption_scope:'flight-level provider status',flight_date:'2026-11-25',route_match:true});expect(typeof r.disrupted).toBe('boolean');
  });
  it('flight-only with matching date returns the flight-level result',async()=>{
    run(aa100);const r:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-11-25'});
    expect(r).toMatchObject({verdict:'no disruption reported',disruption_scope:'flight-level provider status',flight_date:'2026-11-25'});
    expect(r.resolved_route).toBeUndefined();expect(r.sector).toBeUndefined();
  });
  it('different date + route: airport-level FAA answer with the scope stated, never a refusal',async()=>{
    const urls=run(aa100);const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-12-02'});
    expect(r.requested_date).toBe('2026-12-02');expect(r.date_scope).toMatch(/airport-level/);expect(r.answer).toContain('Requested date 2026-12-02');
    // Rewritten to the dated rule: the requested date is 7 days after the snapshot (outside the schedule
    // window), so the airport status is still read and its provenance stated, but no verdict is claimed.
    expect(r.airport_statuses.map((s:any)=>s.airport)).toEqual(['JFK']);expect(r.disrupted).toBeNull();expect(r.verdict).toBe('unverified');expect(r.reason_code).toBe('future_date_beyond_window');expect(r.answer).toContain('US endpoint JFK only');
    expect(r.reason_code).not.toBe('coverage_unavailable');expect(urls.some(u=>u.includes('nasstatus'))).toBe(true);
  });
  it('different date, flight-only: keeps the fallback and states the date scope',async()=>{
    run(aa100);const r:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
    expect(r.requested_date).toBe('2026-12-02');expect(r.disrupted).toBeNull();expect(r.answer).toContain('Requested date 2026-12-02');
    const ev=JSON.parse((await getReceiptEvidence(r.receipt.receipt_id)).evidence!.toString());expect(ev.flight_source_status).toBe('flight_date_not_matched');
  });
  it('date outside the provider coverage window behaves like a mismatch (flight record is 2026-11-25; clock moved 10 days)',async()=>{
    run(aa100);vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-11-25'});
    expect(r.requested_date).toBe('2026-11-25');expect(r.date_scope).toMatch(/airport-level/);
  });
  it.each(['BA117 LHR-JFK on 2026-12-02','LH400 FRA-JFK on 2026-12-02'])('graded shape %s keeps the US endpoint FAA status and states the date scope',async(q)=>{
    run('', 'missing' as any);const r:any=await handleTravelDisruption({route_or_flight:q});
    expect(r.requested_date).toBe('2026-12-02');expect(r.answer).toContain('Requested date 2026-12-02');expect(r.reason_code).not.toBe('coverage_unavailable');
    expect(r.airport_statuses.map((s:any)=>s.airport)).toEqual(['JFK']);expect(r.disrupted).toBeNull();expect(r.verdict).toBe('unverified');
    expect(r.reason_code).toBe('future_date_beyond_window');expect(r.date_relation).toBe('future');
  });
  it.each(['KL641 on 2026-12-02','AF6 on 2026-12-02','AF006 on 2026-12-02'])('graded shape %s (no route supplied, no provider record) is not refused: disrupted null, date scope stated',async(q)=>{
    run('', 'missing' as any);const r:any=await handleTravelDisruption({route_or_flight:q});
    expect(r.requested_date).toBe('2026-12-02');expect(r.answer).toContain('Requested date 2026-12-02');expect(r.disrupted).toBeNull();expect(r.verdict).toBe('unverified');
  });
  it('undated inputs are unchanged (no requested_date field)',async()=>{
    run(aa100);const r:any=await handleTravelDisruption({route_or_flight:'AA100'});expect(r.requested_date).toBeUndefined();
  });
});
