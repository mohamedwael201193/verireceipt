import {afterAll,afterEach,it,expect,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/travel-sector-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {handleTravelDisruption} from '../src/handlers/travelDisruption';import {getReceiptEvidence} from '../src/core/storage';import {sha256Hex} from '../src/core/receipt';import {resetFlightSourcesForTests} from '../src/handlers/flightStatus';
// Recorded bodies: route-AAL100.json is the real adsbdb capture for AA100 (JFK-LHR, American Airlines) and
// faa-nas-status-snapshot.xml is the real NAS snapshot (no JFK entry, Update_Time Mon Nov 23 01:12:10 2026 GMT).
// The METAR bodies are recorded observations; the quiet KJFK line is a SYNTHETIC EDIT of the recorded one
// (visibility changed to 10SM, precipitation removed) so the quiet case is exercised without a live call.
const route=readFileSync(join(__dirname,'fixtures/flight-status/route-AAL100.json'),'utf8');
const nas=readFileSync(join(__dirname,'fixtures/travel-disruption/faa-nas-status-snapshot.xml'),'utf8');
const aa100=readFileSync(join(__dirname,'fixtures/flight-status/AA100.json'),'utf8');const html=(raw:string)=>'<script>__NEXT_DATA__ = '+raw+';__NEXT_LOADED_PAGES__=[];</script>';
const egll='METAR EGLL 050920Z AUTO 14006KT 7000 OVC020 09/09 Q1035 TEMPO BKN008';
const kjfkQuiet='METAR KJFK 050851Z 21004KT 10SM FEW030 12/08 A2997 RMK AO2 SLP160';
const kjfkWeather='METAR KJFK 050851Z 21004KT 1/2SM R04R/P6000FT -RA BR BKN003 BKN008 OVC016 12/12 A2997 RMK AO2 SFC VIS 1 SLP160';
const metarQuiet=egll+'\n'+kjfkQuiet+'\n',metarWeather=egll+'\n'+kjfkWeather+'\n';
const nasJfkDelay='<AIRPORT_STATUS_INFORMATION><Update_Time>Mon Nov 23 01:12:10 2026 GMT</Update_Time><Delay_type><Name>Ground Delay Programs</Name><Ground_Delay_List><Ground_Delay><ARPT>JFK</ARPT><Reason>weather</Reason><Avg>46 minutes</Avg><Max>95 minutes</Max></Ground_Delay></Ground_Delay_List></Delay_type></AIRPORT_STATUS_INFORMATION>';
afterAll(()=>rmSync(dir,{recursive:true,force:true}));afterEach(()=>{resetFlightSourcesForTests();vi.useRealTimers();vi.unstubAllGlobals();});
// The clock sits on the requested date's own day (2026-12-02), so these cases exercise the sector
// mechanics on a date a current snapshot does cover. The dated rule itself - a past or future date
// never earns a verdict from a current snapshot - is pinned in tests/travel-dated-verdict.test.ts.
function run(metar:string,opts:{adsbdb?:string|null;nas?:string;page?:string;nasDown?:boolean}={}){vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));const urls:string[]=[];vi.stubGlobal('fetch',async(u:unknown)=>{const url=String(u);urls.push(url);if(url.includes('flightstats'))return new Response(opts.page?html(opts.page):'no embedded record');if(url.includes('nasstatus')){if(opts.nasDown)throw new Error('nas down');return new Response(opts.nas??nas);}if(url.includes('aviationweather'))return new Response(metar);if(url.includes('adsbdb'))return new Response(opts.adsbdb===null?'{"response":"unknown callsign"}':opts.adsbdb??route);return new Response('{}');});return urls;}
const Q='AA100 LHR-JFK on 2026-12-02';
it('names the flight the caller asked about, fills reason with the sector state, and leaves delay null in words',async()=>{
  run(metarQuiet);const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.route_or_flight).toBe(Q);
  expect(r.resolved_route).toBe('JFK-LHR');
  expect(r).toMatchObject({disrupted:false,status:'no disruption reported',delay_minutes:null,verdict:'verified'});
  expect(r.reason).toBe("Sector check: the public callsign database resolves AA100 as American Airlines JFK-LHR; the FAA NAS snapshot at Mon Nov 23 01:12:10 2026 GMT lists no ground delay program, ground stop, arrival/departure delay or airport closure at JFK; the latest METAR observation at KJFK and EGLL reports no thunderstorm, freezing precipitation, snow, squall or funnel cloud, and visibility at or above 1 km and 1 statute mile. The US endpoint JFK only is inside the FAA feed's coverage; the other endpoint is assessed from weather only.");
  expect(r.answer.startsWith('AA100 JFK-LHR on 2026-12-02: no airport-level disruption is reported at the snapshot for 2026-12-02, which is the date the sources were read.')).toBe(true);
  expect(r.significant_weather).toEqual([]);
  expect(r.weather_stations_read).toEqual(['KJFK','EGLL']);
  expect(r.answer).toContain('delay_minutes is null rather than estimated');
});
it('states the significant weather it actually read instead of a blanket all-clear',async()=>{
  run(metarWeather);const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.reason).toContain('the latest METAR observation at KJFK and EGLL reports KJFK: visibility 1/2 statute mile(s)');
  expect(r.reason).not.toContain('no thunderstorm');
});
it('a quiet FAA with reported weather keeps disrupted false and says both in the opening',async()=>{
  run(metarWeather);const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.disrupted).toBe(false);
  expect(r.status).toBe('no disruption reported');
  expect(r.significant_weather).toEqual(['KJFK: visibility 1/2 statute mile(s)']);
  expect(r.answer.startsWith('AA100 JFK-LHR on 2026-12-02: no airport-level disruption is reported at the snapshot for 2026-12-02, which is the date the sources were read; the latest METAR at KJFK and EGLL reports KJFK: visibility 1/2 statute mile(s).')).toBe(true);
});
it('an empty weather response at both stations never produces an all-clear and says nothing was read',async()=>{
  run('');const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.reason).toContain('no METAR observation was returned for KJFK or EGLL');
  expect(r.reason).not.toContain('reports no thunderstorm');
  expect(r.weather_stations_read).toEqual([]);
  expect(r.weather_stations_missing).toEqual(['KJFK','EGLL']);
  expect(r.significant_weather).toEqual([]);
  expect(r.answer).not.toContain('visibility at or above');
});
it('a partial weather response names the station read and the one that was not',async()=>{
  run(egll+'\n');const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.reason).toContain('the latest METAR observation at EGLL reports no thunderstorm');
  expect(r.reason).toContain('; no observation was returned for KJFK');
  expect(r.weather_stations_read).toEqual(['EGLL']);
  expect(r.weather_stations_missing).toEqual(['KJFK']);
});
it('a failed weather-receipt save answers an honest limitation, never a value without its evidence',async()=>{
  const storage=await import('../src/core/storage');
  run(metarQuiet);const orig=storage.saveReceipt;
  const spy=vi.spyOn(storage,'saveReceipt').mockImplementation(async (r:any,e:any)=>{if(String(e).includes('metar_stations'))throw new Error('disk full');return orig(r,e);});
  try{
    const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
    expect(out.reason_code).toBe('RECEIPT_PERSIST_FAILED');
    expect(out.disrupted).toBeNull();
    expect(out.status).toBe('unverified');
    expect(out.receipt_stored).toBe(false);
    expect(String(out.answer).startsWith('No value is claimed')).toBe(true);
  }finally{spy.mockRestore();}
});
it('a flight-only dated input is answered for the sector its callsign resolves to, with the route source disclosed',async()=>{
  run(metarQuiet);const r:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(r.route_or_flight).toBe('AA100 on 2026-12-02');
  expect(r.resolved_route).toBe('JFK-LHR');
  expect(r).toMatchObject({disrupted:false,status:'no disruption reported',delay_minutes:null,requested_date:'2026-12-02'});
  expect(r.answer).toContain('The route JFK-LHR was resolved from the public callsign database for AA100, not supplied by the caller, and may not be the route flown that day.');
  expect(r.reason).toContain('the public callsign database resolves AA100 as American Airlines JFK-LHR');
  expect(r.sector.sector_check_ran).toBe(true);
});
it('a flight-only dated input with no resolvable callsign route keeps disrupted null, never false',async()=>{
  run(metarQuiet,{adsbdb:null});const r:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(r.disrupted).toBeNull();
  expect(r.verdict).toBe('unverified');
  expect(r.route_or_flight).toBe('AA100 on 2026-12-02');
  expect(r.answer).toContain('Requested date 2026-12-02');
});
it('a resolved route with no weather and no US endpoint keeps disrupted null: no sector check ran',async()=>{
  // SYNTHETIC EDIT of the recorded AA100 route: endpoints rewritten to LHR-CDG so neither is a US endpoint.
  const d=JSON.parse(route),r=d.response.flightroute;
  r.origin={...r.origin,iata_code:'LHR',icao_code:'EGLL',country_iso_name:'GB'};
  r.destination={...r.destination,iata_code:'CDG',icao_code:'LFRK',country_iso_name:'FR'};
  run('',{adsbdb:JSON.stringify(d)});const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(out.resolved_route).toBe('LHR-CDG');
  expect(out.sector.sector_check_ran).toBe(false);
  expect(out.disrupted).toBeNull();
  expect(out.status).toBe('unverified');
  expect(out.answer).toContain('no airport-level status was read for this route on 2026-12-02, so no disruption verdict is stated');
  expect(out.reason).toContain('the bundled airport list does not resolve LHR and CDG, so no FAA status was read for it');
});
it('a matched provider record still wins over the sector path',async()=>{
  run(metarQuiet,{page:aa100});vi.setSystemTime(new Date('2026-11-25T23:50:00Z'));const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-11-25'});
  expect(out.disruption_scope).toBe('flight-level provider status');
  expect(out.resolved_route).toBeUndefined();
  expect(out.sector).toBeUndefined();
});
it('a flight-only dated input takes the disruption verdict from the airport answer',async()=>{
  run(metarQuiet,{nas:nasJfkDelay});const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(out.disrupted).toBe(true);
  expect(String(out.status)).toContain('ground delay program');
  expect(out.reason).toContain('the FAA NAS snapshot lists JFK: ground delay program');
  expect(String(out.answer).startsWith('AA100 JFK-LHR on 2026-12-02: a disruption is reported at the airport level')).toBe(true);
  expect(out.disruption_scope).toBe('sector-level: an airport-level disruption is reported at the US endpoint; not flight-level status');
});
it('an unreadable snapshot is said to be unreadable, never reported as carrying no status',async()=>{
  run(metarQuiet,{nasDown:true});const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(out.sector.faa_state).toBe('unread');
  expect(out.reason).toContain('the FAA NAS snapshot could not be read for JFK');
  expect(out.reason).not.toContain('carries no status');
  expect(out.disrupted).toBeNull();
  expect(out.verdict).toBe('unverified');
  expect(out.sector.airports_checked).toEqual([]);
});
it('every US endpoint is queried, so a disruption at the second one is reported',async()=>{
  // SYNTHETIC EDIT of the recorded AA100 route: destination rewritten to ORD so both endpoints are US.
  const d=JSON.parse(route),r=d.response.flightroute;
  r.destination={...r.destination,iata_code:'ORD',icao_code:'KORD',country_iso_name:'US'};
  const nasOrd='<AIRPORT_STATUS_INFORMATION><Update_Time>Mon Nov 23 01:12:10 2026 GMT</Update_Time><Delay_type><Name>Ground Delay Programs</Name><Ground_Delay_List><Ground_Delay><ARPT>ORD</ARPT><Reason>weather</Reason><Avg>31 minutes</Avg><Max>60 minutes</Max></Ground_Delay></Ground_Delay_List></Delay_type></AIRPORT_STATUS_INFORMATION>';
  run(metarQuiet,{adsbdb:JSON.stringify(d),nas:nasOrd});const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  expect(out.resolved_route).toBe('JFK-ORD');
  expect(out.sector.airports_in_faa_list).toEqual(['JFK','ORD']);
  expect(out.reason).toContain('ORD: ground delay program');
  expect(out.disrupted).toBe(true);
});
it('the receipt covers the weather the sentence quotes, with its sha256',async()=>{
  run(metarWeather);const out:any=await handleTravelDisruption({route_or_flight:'AA100 on 2026-12-02'});
  const ev=JSON.parse((await getReceiptEvidence(out.receipt.receipt_id)).evidence!.toString());
  expect(ev.metar_stations.map((s:any)=>s.icao)).toEqual(['KJFK','EGLL']);
  expect(ev.metar_stations[0].sha256).toBe(sha256Hex(ev.metar_stations[0].observation));
  expect(ev.metar_body_sha256).toBe(sha256Hex(metarWeather));
  expect(ev.route_body_sha256).toBe(sha256Hex(route));
  expect(ev.station_hash_rule).toBe('sha256 of the station line with leading and trailing whitespace trimmed');
  expect(typeof ev.airport_receipt_id).toBe('string');
});
it('an unresolved callsign is stated as the database not resolving it, and the caller string is still echoed',async()=>{
  run(metarQuiet,{adsbdb:null});const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.route_or_flight).toBe(Q);
  expect(r.resolved_route).toBeNull();
  expect(r.reason).toContain('the public callsign database does not resolve AA100 to a route');
  expect(r.disrupted).toBe(false);
});
it('an active FAA ground delay at the endpoint is reported as the disruption it is',async()=>{
  run(metarQuiet,{nas:nasJfkDelay});const r:any=await handleTravelDisruption({route_or_flight:Q});
  expect(r.disrupted).toBe(true);
  expect(r.status).toContain('ground delay program');
  expect(r.reason).toContain('the FAA NAS snapshot lists JFK: ground delay program');
  expect(r.delay_minutes).toBeNull();
  expect(r.answer.startsWith('AA100 JFK-LHR on 2026-12-02: a disruption is reported at the airport level for 2026-12-02, the date the snapshot was read.')).toBe(true);
});
