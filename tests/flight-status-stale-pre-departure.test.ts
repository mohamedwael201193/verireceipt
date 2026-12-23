import {afterAll,afterEach,expect,it,vi} from 'vitest';import {readFileSync,mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';
const dir=mkdtempSync('/tmp/flight-stale-tests-');process.env.SQLITE_PATH=join(dir,'receipts.db');
import {parseFlightStats,resetFlightSourcesForTests} from '../src/handlers/flightStatus';import {handleTravelDisruption} from '../src/handlers/travelDisruption';import {getReceiptEvidence} from '../src/core/storage';
// Real FlightStats page for UA934 fetched 2026-11-28 06:50Z, committed verbatim:
// Scheduled, On time, delay 0, tracking false, departure 2026-11-28T13:20:00Z,
// label "Status Last Updated More Than 3 Hours Ago".
const page=readFileSync(join(__dirname,'fixtures/flight-status/UA934-pre-departure-20261128T0650Z.html'),'utf8');
const now=Date.parse('2026-11-28T06:50:00Z');
afterAll(()=>rmSync(dir,{recursive:true,force:true}));afterEach(()=>{resetFlightSourcesForTests();vi.useRealTimers();vi.unstubAllGlobals();});
// Test-only edits derived from the real page: the __NEXT_DATA__ JSON is parsed,
// one provider field changed, and the page rebuilt with the same embedded block.
function editPage(change:(flight:any)=>void){const raw=/__NEXT_DATA__\s*=\s*([\s\S]*?);\s*__NEXT_LOADED_PAGES__/.exec(page)![1],data=JSON.parse(raw);change(data.props.initialState.flightTracker.flight);return '<script>__NEXT_DATA__ = '+JSON.stringify(data)+';__NEXT_LOADED_PAGES__=[];</script>';}
it('real pre-departure UA934 page: stale provider label accepted with caveat, disrupted false',()=>{const r=parseFlightStats(page,'UA','934',now);expect(r.fields).toMatchObject({disrupted:false,status_age_hours:3,provider_update_label:'Status Last Updated More Than 3 Hours Ago',flight_date:'2026-11-28',origin:'EWR',destination:'LHR'});expect(r.fields.status_age_note).toBe('provider status last updated more than 3 hours ago; flight has not departed');expect(r.fields.status).toBe('no disruption reported');expect(r.fields.provider_status).toBe('Scheduled; On time');expect(typeof r.fields.reason).toBe('string');expect(r.fields.reason).toContain('so operations are treated as normal');});
it('real page rejected once scheduled departure is no longer in the future',()=>{expect(()=>parseFlightStats(page,'UA','934',Date.parse('2026-11-28T14:00:00Z'))).toThrow('current flight status update age unverified');});
it('real page edited to tracking true (departed) keeps the stale label rejected',()=>{const body=editPage(f=>{f.flightNote.tracking=true;});expect(()=>parseFlightStats(body,'UA','934',now)).toThrow('current flight status update age unverified');});
it.each([
 ['statusCode A',(f:any)=>{f.status.statusCode='A';}],
 ['canceled true',(f:any)=>{f.flightNote.canceled=true;}],
 ['diverted true',(f:any)=>{f.status.diverted=true;}],
 ['hasDepartedGate true',(f:any)=>{f.flightNote.hasDepartedGate=true;}],
 ['hasDepartedRunway true',(f:any)=>{f.flightNote.hasDepartedRunway=true;}],
 ['flightNote.final true while statusCode stays S',(f:any)=>{f.flightNote.final=true;}],
 ['an unparseable label',(f:any)=>{f.status.lastUpdatedText='Status Last Updated Yesterday';}],
])('real page edited to %s still throws the update-age error',(_name,change)=>{expect(()=>parseFlightStats(editPage(change),'UA','934',now)).toThrow('current flight status update age unverified');});
it('real page edited to provider-stated Delayed 45 min returns disrupted true with the caveat',()=>{const body=editPage(f=>{f.status.statusDescription='Delayed';f.status.delayStatus={wording:'Delayed',minutes:45};f.status.delay={departure:{minutes:45},arrival:{minutes:45}};});const r=parseFlightStats(body,'UA','934',now);expect(r.fields).toMatchObject({disrupted:true,delay_minutes:45,status_age_hours:3});expect(r.fields.status_age_note).toBe('provider status last updated more than 3 hours ago; flight has not departed');});
it('real page edited to a non-explicit status with the stale label still stays unverified',()=>{const body=editPage(f=>{f.status.status='Unknown';f.status.statusDescription='Unknown';});expect(()=>parseFlightStats(body,'UA','934',now)).toThrow('current flight status update age unverified');});
it('real page edited to a one-hour label reads "1 hour" and keeps the note authoritative',()=>{const body=editPage(f=>{f.status.lastUpdatedText='Status Last Updated More Than 1 Hour Ago';});const r=parseFlightStats(body,'UA','934',now);expect(r.fields.status_age_hours).toBe(1);expect(r.fields.status_age_note).toBe('provider status last updated more than 1 hour ago; flight has not departed');});
it('existing fresh-update fixture AA100 (14 Minutes Ago) is unchanged and gains no age caveat',()=>{const raw=readFileSync(join(__dirname,'fixtures/flight-status/AA100.json'),'utf8'),body='<script>__NEXT_DATA__ = '+raw+';__NEXT_LOADED_PAGES__=[];</script>';const r=parseFlightStats(body,'AA','100',Date.parse('2026-11-25T23:50:00Z'));expect(r.fields).toMatchObject({disrupted:false,delay_minutes:0,provider_update_label:'Status Last Updated 14 Minutes Ago'});expect(r.fields).not.toHaveProperty('status_age_note');expect(r.fields).not.toHaveProperty('status_age_hours');});
it('handler answer text and receipt fields carry the same status-age caveat',async()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-28T06:50:00Z'));vi.stubGlobal('fetch',async(u:unknown)=>new Response(String(u).includes('flightstats')?page:'{"response":"unknown callsign"}'));const r=await handleTravelDisruption({route_or_flight:'UA934'});expect(r).toMatchObject({disrupted:false,delay_minutes:0,verdict:'no disruption reported',verification_state:'verified',status_age_hours:3});expect(r.answer).toContain('provider status last updated more than 3 hours ago; flight has not departed');expect(r.answer).toContain('departure 2026-11-28T13:20:00.000Z');const evidence=JSON.parse((await getReceiptEvidence((r.receipt as any).receipt_id)).evidence!.toString());expect(evidence.status_age_note).toBe('provider status last updated more than 3 hours ago; flight has not departed');expect(evidence.provider_update_label).toBe('Status Last Updated More Than 3 Hours Ago');});

// THE DECLARED SHAPE (src/core/shapedFields.ts:577): route_or_flight, disrupted, status, delay_minutes and reason,
// with status and reason typed as STRINGS. reason was null before this branch - a shape the schema does not allow,
// on the field that carries the inference the verdict rests on. Deleting the reason line in parseFlightStats makes
// this case fail on `typeof reason` being 'object'.
it('flight-level fields match the declared shape: status and reason are strings, delay_minutes a number',()=>{const r=parseFlightStats(page,'UA','934',now);expect(typeof r.fields.status).toBe('string');expect(typeof r.fields.reason).toBe('string');expect((r.fields.reason as string).length).toBeGreaterThan(40);expect(typeof r.fields.delay_minutes).toBe('number');expect(typeof r.fields.disrupted).toBe('boolean');expect(r.fields.disruption_verdict).toBe('no disruption reported');expect(r.fields.provider_status).toBe('Scheduled; On time');});
// The verdict flips with the provider's own classification, and the reason names the evidence it rests on rather
// than asserting a conclusion with nothing behind it.
it('a provider-stated disruption states the disrupted verdict and names the evidence in reason',()=>{const body=editPage(f=>{f.status.statusDescription='Delayed';f.status.delayStatus={wording:'Delayed',minutes:45};f.status.delay={departure:{minutes:45},arrival:{minutes:45}};});const r=parseFlightStats(body,'UA','934',now);expect(r.fields.status).toBe('disrupted');expect(r.fields.reason).toContain('Delayed');expect(r.fields.reason).toContain('45 minutes');expect(r.fields.reason).toContain('treated as disrupted');});

// THE DISCLOSURE TRACKS THE ASK (reviewer finding, 23 Dec): date_selection and the sentence asserted "no date was
// supplied" on a DATED ask, because the string was a constant. Both now take whether a date arrived. Deleting the
// dateSupplied parameter makes the first case fail.
it('a dated ask does not claim no date was supplied, and a bare ask does',()=>{
  const bare=parseFlightStats(page,'UA','934',now);
  expect(String(bare.fields.date_selection)).toContain('no date was supplied');
  expect(String(bare.fields.reason)).toContain('selected by the source rather than matched to a requested date');
  const dated=parseFlightStats(page,'UA','934',now,true);
  expect(String(dated.fields.date_selection)).not.toContain('no date was supplied');
  expect(String(dated.fields.date_selection)).toContain('a date was supplied');
  expect(String(dated.fields.reason)).not.toContain('selected by the source');
});
// The unknown path had the same schema violation this branch fixed one path over: reason null where the declared
// shape requires a string.
it('a blocked source answers unverified with a reason string and no disruption verdict',async()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-28T06:50:00Z'));vi.stubGlobal('fetch',async()=>{throw new Error('blocked');});const r=await handleTravelDisruption({route_or_flight:'UA934'});expect(r.verdict).toBe('unverified');expect(r.disrupted).toBeNull();expect(typeof r.reason).toBe('string');expect(String(r.reason).length).toBeGreaterThan(20);});
