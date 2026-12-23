import {afterAll,afterEach,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/travel-dated-verdict-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleTravelDisruption} from '../src/handlers/travelDisruption';import {getReceiptEvidence} from '../src/core/storage';import {resetFlightSourcesForTests} from '../src/handlers/flightStatus';
// A current snapshot cannot answer a question about another day. These cases pin that rule: a past or
// future date yields disrupted null and verdict unverified with its own reason code, whatever the FAA
// snapshot and today's METAR say, and only a dated provider record earns verified.
// Fixtures: route-AAL100.json is the real adsbdb capture for AA100 (JFK-LHR), AA100.json the real
// FlightStats capture (provider flight_date 2026-11-25), faa-nas-status-snapshot.xml the real NAS
// snapshot (no JFK entry). No live calls.
const route=readFileSync(join(__dirname,'fixtures/flight-status/route-AAL100.json'),'utf8');
const nas=readFileSync(join(__dirname,'fixtures/travel-disruption/faa-nas-status-snapshot.xml'),'utf8');
const aa100=readFileSync(join(__dirname,'fixtures/flight-status/AA100.json'),'utf8');
const html=(raw:string)=>'<script>__NEXT_DATA__ = '+raw+';__NEXT_LOADED_PAGES__=[];</script>';
const egll='METAR EGLL 050920Z AUTO 14006KT 7000 OVC020 09/09 Q1035 TEMPO BKN008';
const kjfkQuiet='METAR KJFK 050851Z 21004KT 10SM FEW030 12/08 A2997 RMK AO2 SLP160';
const metar=egll+'\n'+kjfkQuiet+'\n';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));afterEach(()=>{resetFlightSourcesForTests();vi.useRealTimers();vi.unstubAllGlobals();});
function run(clock:string,opts:{page?:string;adsbdb?:string}={}){vi.useFakeTimers();vi.setSystemTime(new Date(clock));vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);
  if(url.includes('flightstats'))return new Response(opts.page?html(opts.page):'no embedded record');
  if(url.includes('nasstatus'))return new Response(nas);
  if(url.includes('aviationweather'))return new Response(metar);
  if(url.includes('adsbdb'))return new Response(opts.adsbdb??route);
  return new Response('{}');});}

it('a past date with a route echoed: null, unverified, and the date relation stated with its own code',async()=>{
  run('2026-12-07T12:00:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-12-02'});
  expect(r.route_or_flight).toBe('AA100 JFK-LHR on 2026-12-02');
  expect(r).toMatchObject({flight_number:'AA100',flight_date:'2026-12-02',origin:'JFK',destination:'LHR',requested_flight:'AA100',requested_date:'2026-12-02',date_relation:'past',sector_written:'JFK-LHR',sector_from_callsign_db:'JFK-LHR',sector_agreement:'agrees',disrupted:null,verdict:'unverified',confidence:0,reason_code:'past_date_uncovered'});
  expect(r.answer).toContain('the date asked is 5 days before the snapshot this answer was read at (2026-12-07T12:00:00.000Z)');
  expect(r.answer).toContain('no disruption verdict is stated: disrupted is null, not false');
  expect(r.answer).toContain('none of them speaks to 2026-12-02');
  expect(r.delay_minutes).toBeNull();
});

it('a past date from a flight number alone: the resolved sector is disclosed and still no verdict',async()=>{
  run('2026-12-07T12:00:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(r).toMatchObject({flight_number:'AA100',flight_date:'2026-12-02',origin:'JFK',destination:'LHR',date_relation:'past',sector_written:null,sector_from_callsign_db:'JFK-LHR',sector_agreement:null,disrupted:null,verdict:'unverified',reason_code:'past_date_uncovered'});
  expect(r.answer).toContain('The route JFK-LHR was resolved from the public callsign database for AA100, not supplied by the caller');
  expect(r.answer).toContain('none of them speaks to 2026-12-02');
});

it('a sector written against the callsign record is stated as a disagreement, never silently resolved',async()=>{
  run('2026-12-07T12:00:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 LHR-JFK on 2026-12-02'});
  expect(r).toMatchObject({sector_written:'LHR-JFK',sector_from_callsign_db:'JFK-LHR',sector_agreement:'disagrees',disrupted:null,verdict:'unverified'});
  expect(r.answer).toContain('disagrees with the sector the public callsign database publishes for this flight (JFK-LHR)');
  expect(r.answer).toContain('neither is used to assert a verdict');
  // The date reason is the one that blocks a verdict; the disagreement has its own field and sentence.
  expect(r.reason_code).toBe('past_date_uncovered');
});

it('a future date beyond the schedule window is its own reason code',async()=>{
  run('2026-11-25T23:50:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-12-02'});
  expect(r).toMatchObject({date_relation:'future',disrupted:null,verdict:'unverified',reason_code:'future_date_beyond_window'});
  expect(r.answer).toContain('the date asked is 7 days after the snapshot');
});

it('a future date inside the window still names the sources read and says none of them speaks to that date',async()=>{
  run('2026-12-01T12:00:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-12-02'});
  expect(r).toMatchObject({date_relation:'future',disrupted:null,verdict:'unverified',reason_code:'future_date_no_dated_record'});
  expect(r.answer).toContain('the date asked is 1 day after the snapshot');
  expect(r.answer).toContain('Every source read here is a current snapshot');
  expect(r.answer).toContain('Requested date 2026-12-02 is not matched by a verified flight record for AA100');
  expect(r.answer).not.toContain('no airport-level disruption is reported at the snapshot');
});

it('a dated provider record is the only thing that earns verified',async()=>{
  run('2026-11-25T12:00:00Z',{page:aa100});const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-11-25'});
  expect(r.verdict).toBe('no disruption reported');expect(typeof r.disrupted).toBe('boolean');expect(r.disruption_scope).toBe('flight-level provider status');
  expect(r.date_relation).toBeUndefined();
});

it('the receipt covers the sources actually read for the dated question',async()=>{
  run('2026-12-07T12:00:00Z');const r:any=await handleTravelDisruption({route_or_flight:'AA100 JFK-LHR on 2026-12-02'});
  const ev=JSON.parse((await getReceiptEvidence(r.receipt.receipt_id)).evidence!.toString());
  expect(ev.requested_date).toBe('2026-12-02');
  expect(ev.requested_flight).toBe('AA100');
  expect(ev.resolved_route).toBe('JFK-LHR');
  expect(ev.metar_stations.map((s:any)=>s.icao)).toEqual(['KJFK','EGLL']);
  expect(ev.metar_stations_missing).toEqual([]);
  expect(ev.airport_result_used).toBe(true);
  expect(typeof ev.airport_receipt_id).toBe('string');
});

// SYNTHETIC EDIT of the recorded AA100 route: callsigns relabelled BA117 and origin/destination swapped, so
// the fixture publishes LHR-JFK, the sector BA117 actually flies. Labelled, and no live call.
const ba117Route=(()=>{const d=JSON.parse(route),r=d.response.flightroute;
  const lhr={...r.destination,iata_code:'LHR',icao_code:'EGLL',country_iso_name:'GB'};
  const jfk={...r.origin,iata_code:'JFK',icao_code:'KJFK',country_iso_name:'US'};
  d.response.flightroute={...r,callsign:'BAW117',callsign_icao:'BAW117',callsign_iata:'BA117',origin:lhr,destination:jfk};return JSON.stringify(d);})();

it('a written airport name is compared as codes, so a city pair agrees instead of falsely disagreeing',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:ba117Route});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 London to New York on 2026-12-02'});
  expect(r).toMatchObject({sector_written:'LONDON-NEW YORK',sector_from_callsign_db:'LHR-JFK',sector_agreement:'agrees',disrupted:null,verdict:'unverified'});
  expect(r.sector_written_codes.origin).toContain('LHR');
  expect(r.sector_written_codes.destination).toContain('JFK');
  expect(r.answer).toContain('resolves to');
  expect(r.answer).toContain('which contains the sector the public callsign database publishes for this flight (LHR-JFK)');
  expect(r.answer).not.toContain('disagrees');
});

it('a written name that resolves to codes the published sector is not inside is unknown, not a disagreement',async()=>{
  // Rewritten to the settled rule: only a written code pair may disagree, because a disagreement is a claim about
  // the question's own premise and a name cannot support it. The resolution is still shown on the wire.
  run('2026-12-07T12:00:00Z',{adsbdb:ba117Route});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 London to Madrid on 2026-12-02'});
  expect(r).toMatchObject({sector_written:'LONDON-MADRID',sector_agreement:'unknown'});
  expect(r.sector_written_codes.destination).toContain('MAD');
  expect(r.answer).toContain('which does not contain the sector the public callsign database publishes for this flight (LHR-JFK)');
  expect(r.answer).toContain('a written name is not a code, so neither agreement nor disagreement is stated for it');
});

it('a written name that resolves to nothing is uncomparable, never a disagreement',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:ba117Route});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 London to Nowhereville on 2026-12-02'});
  expect(r).toMatchObject({sector_agreement:'unknown',sector_written_codes:{origin:r.sector_written_codes.origin,destination:null}});
  expect(r.sector_written_codes.origin).toContain('LHR');
  expect(r.answer).toContain('did not resolve to airport codes, so no agreement or disagreement is stated');
  expect(r.answer).not.toContain('disagrees');
});

// SYNTHETIC EDIT of the recorded AA100 route: callsigns relabelled BA117, origin CDG and destination LHR, so the
// fixture publishes CDG-LHR. Labelled, and no live call.
const cdgLhrRoute=(()=>{const d=JSON.parse(route),r=d.response.flightroute;
  const cdg={...r.origin,iata_code:'CDG',icao_code:'LFPG',country_iso_name:'FR'};
  d.response.flightroute={...r,callsign:'BAW117',callsign_icao:'BAW117',callsign_iata:'BA117',origin:cdg,destination:{...r.destination,iata_code:'LHR',icao_code:'EGLL',country_iso_name:'GB'}};return JSON.stringify(d);})();

it('a city whose table entry carries a parenthesised qualifier still agrees: Paris matches CDG',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:cdgLhrRoute});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 Paris to London on 2026-12-02'});
  expect(r).toMatchObject({sector_written:'PARIS-LONDON',sector_from_callsign_db:'CDG-LHR',sector_agreement:'agrees'});
  expect(r.sector_written_codes.origin).toContain('CDG');
  expect(r.answer).toContain('which contains the sector the public callsign database publishes for this flight (CDG-LHR)');
});

it('a word that names a class of airports is uncomparable, never a confirmation',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:cdgLhrRoute});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 International to London on 2026-12-02'});
  expect(r).toMatchObject({sector_agreement:'unknown'});
  expect(r.sector_written_codes.origin).toBeNull();
  expect(r.answer).toContain('did not resolve to airport codes, so no agreement or disagreement is stated');
  expect(r.answer).not.toContain('which contains the sector');
});

// SYNTHETIC EDITS of the recorded AA100 route: callsigns relabelled BA117 and the airports rewritten, so the
// fixture publishes MAF-LHR and FCO-LHR. Labelled, and no live call.
const routeWith=(o:[string,string,string],d:[string,string,string])=>{const x=JSON.parse(route),r=x.response.flightroute;
  x.response.flightroute={...r,callsign:'BAW117',callsign_icao:'BAW117',callsign_iata:'BA117',
    origin:{...r.origin,iata_code:o[0],icao_code:o[1],country_iso_name:o[2]},
    destination:{...r.destination,iata_code:d[0],icao_code:d[1],country_iso_name:d[2]}};return JSON.stringify(x);};
const mafLhrRoute=routeWith(['MAF','KMAF','US'],['LHR','EGLL','GB']);
const fcoLhrRoute=routeWith(['FCO','LIRF','IT'],['LHR','EGLL','GB']);

it('a written name is never a disagreement: Port to London against MAF-LHR is unknown',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:mafLhrRoute});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 Port to London on 2026-12-02'});
  expect(r.sector_agreement).toBe('unknown');
  expect(r.sector_written_codes.origin).toBeNull();
});

it('a written name outside the published sector carries no disagreement sentence',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:cdgLhrRoute});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 Port to London on 2026-12-02'});
  expect(r.sector_agreement).toBe('unknown');
  expect(r.answer).not.toContain('disagrees');
  expect(r.answer).not.toContain('disagreement is stated rather than resolved');
});

it('a real two-code city still agrees',async()=>{
  run('2026-12-07T12:00:00Z',{adsbdb:fcoLhrRoute});
  const r:any=await handleTravelDisruption({route_or_flight:'BA117 Rome to London on 2026-12-02'});
  expect(r.sector_agreement).toBe('agrees');
  expect(r.sector_written_codes.origin).toEqual(['CIA','FCO']);
  expect(r.answer).toContain('which contains the sector the public callsign database publishes for this flight (FCO-LHR)');
});
