import {observeFlight,resolveCallsignRoute,type CallsignRoute} from './flightStatus';
import {travelEndpoint,travelMetro} from '../data/travelMetros';
// TRAVEL_DISRUPTION_GENERAL — GET /v1/travel-disruption?route_or_flight=<IATA>
//
// Zero-LLM. US airport-level disruption status from the FAA's NAS
// status feed, with a SHA-256 receipt over the exact upstream body.
//
// Intent contract (read 2026-11-22): request route_or_flight (string);
// scored disrupted bool; off-chain route_or_flight, status,
// delay_minutes, reason.
//
// SOURCE: nasstatus.faa.gov airport-status-information, keyless,
// probed live 2026-11-23. The feed ignores its airport parameter and
// returns the full NAS snapshot, so filtering is local.
//
// HONEST SCOPE: this is AIRPORT-LEVEL FAA NAS status — ground delay
// programs, ground stops, general arrival/departure delays, closures —
// Airport observations never stand in for flight-level status. Bare flight
// numbers use the separately evidenced FlightStats path and route fallback.
// Every answer says so, and the receipt discloses the input narrowing
// (route_or_flight accepts a 3-letter FAA/IATA airport code or a name
// from the bundled US airport list, disclosed when resolved), or a
// two-endpoint route. A flight number alone does not establish its origin.
import {withAnswerClass} from '../core/answerClass';
import {unmeasuredAnswer} from '../core/params';
import { badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { resolveAirportName } from "../data/airportNames";
import { AIRPORT_CODES } from "../data/airportCodes";

const SOURCE_TIMEOUT_MS = 8000;
const UA = "VeriReceipt/2.0 travel-disruption observer (+https://verireceipt.vercel.app)";
const NAS_URL = "https://nasstatus.faa.gov/api/airport-status-information";

export const INTENT = "TRAVEL_DISRUPTION_GENERAL";

export interface AirportStatusEntry { kind: string; reason: string; avg: string; max: string; trend: string }
/** Where a requested date sits relative to the snapshot the sources were read at. */
export type DateRelation = "past" | "today" | "future";
export function dateRelation(requested: string, snapshotIso: string): DateRelation {
  const a = requested.trim().slice(0, 10), b = snapshotIso.slice(0, 10);
  return a < b ? "past" : a > b ? "future" : "today";
}

/** How many days ahead a dated flight record is published for; beyond this the date is outside the window. */
export const SCHEDULE_WINDOW_DAYS = 2;

/** The verdict for a date-bearing payload, from dated evidence only. A current snapshot - the FAA NAS feed, today's
 *  METAR - cannot answer a question about another day, so for any date but the snapshot's own the verdict is
 *  unverified with disrupted null, never false. */
export function datedSectorVerdict(input: { relation: DateRelation; airportBool: boolean | null; metarChecked: boolean; faaUnread?: boolean; date: string; snapshotAt: string; airportStatus?: string | null }):
  { disrupted: boolean | null; assessed: boolean; status: string; verdict: "verified" | "unverified"; confidence: number; reason_code: string | null; sentence: string } {
  const { relation, airportBool, metarChecked, date, snapshotAt } = input;
  // An unread snapshot is not evidence of no disruption: weather alone never turns it into false.
  const faaUnread = input.faaUnread ?? false;
  const airportStatus = input.airportStatus ?? null;
  const snapshotDay = snapshotAt.slice(0, 10);
  if (relation === "today") {
    const disrupted = airportBool !== null ? airportBool : (faaUnread ? null : metarChecked ? false : null);
    const assessed = disrupted !== null;
    return {
      disrupted, assessed,
      status: !assessed ? "unverified" : disrupted ? String(airportStatus ?? "disrupted") : "no disruption reported",
      verdict: assessed ? "verified" : "unverified", confidence: assessed ? 0.55 : 0, reason_code: null,
      sentence: !assessed
        ? `no airport-level status was read for this route on ${date}, so no disruption verdict is stated`
        : disrupted
          ? `a disruption is reported at the airport level for ${date}, the date the snapshot was read`
          : `no airport-level disruption is reported at the snapshot for ${date}, which is the date the sources were read`,
    };
  }
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${snapshotDay}T00:00:00Z`)) / 86_400_000);
  const beyond = relation === "future" && days > SCHEDULE_WINDOW_DAYS;
  const reason_code = relation === "past" ? "past_date_uncovered" : beyond ? "future_date_beyond_window" : "future_date_no_dated_record";
  const when = relation === "past"
    ? `${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} before`
    : `${days} day${days === 1 ? "" : "s"} after`;
  return {
    disrupted: null, assessed: false, status: "no dated record covers this date", verdict: "unverified", confidence: 0, reason_code,
    sentence: `the date asked is ${when} the snapshot this answer was read at (${snapshotAt}), and no dated record for that flight and date was read, so no disruption verdict is stated: disrupted is null, not false. Every source read here is a current snapshot - FAA NAS airport status and today's METAR at the sector's airports - and none of them speaks to ${date}`,
  };
}

const nameKey = (text: string): string => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** The city field without its parenthesised qualifier: CDG's "Paris (Roissy-en-France, Val-d'Oise)" is "paris". */
const cityKey = (city: string): string => nameKey(String(city ?? "").split("(")[0]);
/** A whole-word name match is only a comparison when it is specific. Past this many codes the word names a class
 *  of airports ("port"), not a place, and a set that large would rubber-stamp any published sector as agreeing. */
const NAME_MATCH_CAP = 2;

/** The airport codes one written sector endpoint stands for. The US metro table and the bundled airport-name
 *  list are tried first, because they carry the coverage the verdict is drawn from; a name neither knows is
 *  resolved against the bundled IATA table by city or airport name, so "London" and "New York" can be
 *  compared as codes instead of as text. Null when nothing resolves: an unresolvable name is stated as
 *  uncomparable, never as a disagreement. */
export function writtenSectorCodes(name: string): string[] | null {
  // A written code is already a code, whether or not it is inside the FAA feed's coverage.
  const token = String(name ?? "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(token) && AIRPORT_CODES[token]) return [token];
  const named = travelEndpoint(name).map((r) => r.airport);
  if (named.length) return [...new Set(named)].sort();
  const key = nameKey(name);
  if (!key) return null;
  const exact = new Set<string>(), word = new Set<string>();
  const whole = new RegExp(`(^| )${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);
  for (const [code, entry] of Object.entries(AIRPORT_CODES)) {
    if (cityKey(entry.city) === key) exact.add(code);
    else if (whole.test(nameKey(entry.name))) word.add(code);
  }
  // An exact city match is the comparison. A whole-word name match is only a fallback, and only while it stays
  // specific: beyond the cap the word names a class of airports, so nothing is claimed and the state is unknown.
  const out = exact.size ? exact : word.size <= NAME_MATCH_CAP ? word : new Set<string>();
  return out.size ? [...out].sort() : null;
}

/** The sector the question writes against the sector the callsign database publishes. Codes are compared to
 *  codes, and where the written side resolves to a set (a city or metro name) the test is membership. Neither
 *  is preferred: a disagreement is stated, never silently resolved, and an uncomparable name is its own state. */
export function sectorAgreementOf(writtenOrigin: string, writtenDestination: string, callsignSector: string | null): {
  state: "agrees" | "disagrees" | "unknown"; sentence: string; written_codes: { origin: string[] | null; destination: string[] | null };
} {
  const written = `${String(writtenOrigin).toUpperCase()}-${String(writtenDestination).toUpperCase()}`;
  const originCodes = writtenSectorCodes(writtenOrigin), destinationCodes = writtenSectorCodes(writtenDestination);
  const written_codes = { origin: originCodes, destination: destinationCodes };
  if (!callsignSector) return { state: "unknown", sentence: ` The sector written in the question (${written}) could not be checked against a public callsign record for this flight.`, written_codes };
  const [dbOrigin, dbDestination] = callsignSector.split("-");
  if (!originCodes || !destinationCodes) {
    const which = !originCodes && !destinationCodes ? "neither endpoint" : !originCodes ? `the origin (${String(writtenOrigin)})` : `the destination (${String(writtenDestination)})`;
    return { state: "unknown", sentence: ` The sector written in the question (${written}) could not be compared with the sector the public callsign database publishes for this flight (${callsignSector}): ${which} did not resolve to airport codes, so no agreement or disagreement is stated.`, written_codes };
  }
  const plainCodes = originCodes.length === 1 && destinationCodes.length === 1
    && originCodes[0] === String(writtenOrigin).toUpperCase() && destinationCodes[0] === String(writtenDestination).toUpperCase();
  if (originCodes.includes(dbOrigin) && destinationCodes.includes(dbDestination)) {
    return {
      state: "agrees",
      sentence: plainCodes
        ? ` The sector written in the question (${written}) agrees with the sector the public callsign database publishes for this flight.`
        : ` The sector written in the question (${written}) resolves to ${originCodes.join("/")} and ${destinationCodes.join("/")}, which contains the sector the public callsign database publishes for this flight (${callsignSector}).`,
      written_codes,
    };
  }
  // A disagreement is a claim about the question's own premise, so it is only made when the question wrote a
  // code pair. A written name that resolves to a set which does not contain the published sector is stated as
  // uncomparable: a name is not a code, and calling it a disagreement would be a claim the name cannot support.
  if (!plainCodes) {
    return {
      state: "unknown",
      sentence: ` The sector written in the question (${written}) resolves to ${originCodes.join("/")} and ${destinationCodes.join("/")}, which does not contain the sector the public callsign database publishes for this flight (${callsignSector}); a written name is not a code, so neither agreement nor disagreement is stated for it.`,
      written_codes,
    };
  }
  return {
    state: "disagrees",
    sentence: ` The sector written in the question (${written}) disagrees with the sector the public callsign database publishes for this flight (${callsignSector}); neither is used to assert a verdict, and the disagreement is stated rather than resolved.`,
    written_codes,
  };
}



function minutesOf(text: string): number | null {
  let total = 0;
  const h = /(\d+)\s*hours?/.exec(text);
  const m = /(\d+)\s*minutes?/.exec(text);
  if (h) total += Number(h[1]) * 60;
  if (m) total += Number(m[1]);
  return h || m ? total : null;
}

function notamTime(token: string): number | null {
  if (!/^\d{10}$/.test(token)) return null;
  const year=2000+Number(token.slice(0,2)),month=Number(token.slice(2,4)),day=Number(token.slice(4,6)),hour=Number(token.slice(6,8)),minute=Number(token.slice(8,10));
  const time=Date.UTC(year,month-1,day,hour,minute),d=new Date(time);
  return d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day&&d.getUTCHours()===hour&&d.getUTCMinutes()===minute ? time : null;
}
export function classifyNasClosure(reason:string,updateTime:string): {active:boolean; exclusion:string|null} {
  // NOTAMs contain explicit two-digit-year UTC ranges, unlike display dates.
  const match=/(?:^|\s)(\d{10})-(\d{10})(?:\s|$)/.exec(reason.trim());
  const start=match?notamTime(match[1]):null,end=match?notamTime(match[2]):null,asOf=Date.parse(updateTime);
  if(start===null||end===null||end<=start||!Number.isFinite(asOf))throw upstreamUnavailable('FAA_CLOSURE_WINDOW_UNRESOLVED','FAA closure has no valid explicit dated window; refusing an airport-wide verdict');
  if(asOf<start||asOf>=end)return {active:false,exclusion:'outside explicit NOTAM UTC window'};
  if(/\bCLSD\s+TO\s+NON[ -]SKED\s+TRANSIENT\s+GA\s+ACFT\b/i.test(reason))return {active:false,exclusion:'restriction applies only to non-scheduled transient general aviation, not an airport-wide closure'};
  return {active:true,exclusion:null};
}
export function parseNasStatus(raw: string, airport: string): { updateTime: string; entries: AirportStatusEntry[]; excluded_closures:{reason:string;exclusion:string}[] } {
  const updateTime = /<Update_Time>([^<]*)<\/Update_Time>/.exec(raw)?.[1] ?? "";
  const entries: AirportStatusEntry[] = [];
  const excluded_closures:{reason:string;exclusion:string}[]=[];
  const arptRe = new RegExp(`<ARPT>${airport}</ARPT>`);
  for (const block of raw.match(/<Ground_Delay>[\s\S]*?<\/Ground_Delay>/g) ?? []) {
    if (!arptRe.test(block)) continue;
    entries.push({ kind: "ground delay program",
      reason: /<Reason>([^<]*)<\/Reason>/.exec(block)?.[1] ?? "",
      avg: /<Avg>([^<]*)<\/Avg>/.exec(block)?.[1] ?? "",
      max: /<Max>([^<]*)<\/Max>/.exec(block)?.[1] ?? "", trend: "" });
  }
  for (const block of raw.match(/<Ground_Stop>[\s\S]*?<\/Ground_Stop>/g) ?? []) {
    if (!arptRe.test(block)) continue;
    entries.push({ kind: "ground stop",
      reason: /<Reason>([^<]*)<\/Reason>/.exec(block)?.[1] ?? "",
      avg: "", max: "", trend: "" });
  }
  for (const block of raw.match(/<Delay>[\s\S]*?<\/Delay>/g) ?? []) {
    if (!arptRe.test(block)) continue;
    entries.push({ kind: "arrival/departure delay",
      reason: /<Reason>([^<]*)<\/Reason>/.exec(block)?.[1] ?? "",
      avg: /<Min>([^<]*)<\/Min>/.exec(block)?.[1] ?? "",
      max: /<Max>([^<]*)<\/Max>/.exec(block)?.[1] ?? "",
      trend: /<Trend>([^<]*)<\/Trend>/.exec(block)?.[1] ?? "" });
  }
  for (const block of raw.match(/<Airport>[\s\S]*?<\/Airport>/g) ?? []) {
    if (!arptRe.test(block)) continue;
    const reason=/<Reason>([^<]*)<\/Reason>/.exec(block)?.[1] ?? "";
    const classification=classifyNasClosure(reason,updateTime);
    if(!classification.active){excluded_closures.push({reason,exclusion:classification.exclusion!});continue;}
    entries.push({ kind: "airport closure",
      reason: reason.slice(0, 200),
      avg: "", max: "", trend: "" });
  }
  return { updateTime, entries, excluded_closures };
}

/** Split a "<origin> to <destination>" or "AAA-BBB" route. The origin is the text after the last whole word "from", so leading words ("7:15 AM Southwest flight from BWI") are not part of the endpoint. Nothing else is inferred; text that still does not resolve stays coverage_unavailable. */
export function splitTravelRoute(rawInput:string):{origin:string;destination:string;date?:string}|null{
  // Optional trailing date clause ("... on 2026-12-02"): stripped before matching and returned as `date`.
  const dm=/\s+on\s+(\d{4}-\d{2}-\d{2})$/i.exec(rawInput);
  const input=dm?rawInput.slice(0,dm.index).trim():rawInput;
  const date=dm?{date:dm[1]}:{};
  const m=/^(.+?)\s+to\s+(.+)$/i.exec(input);
  if(m){
    let origin=m[1].trim().replace(/^from\s+/i,'');
    const words=[...m[1].matchAll(/\bfrom\s+/gi)];
    const last=words[words.length-1];
    if(last&&last.index!==undefined){const after=m[1].slice(last.index+last[0].length).trim();if(after)origin=after;}
    return {origin,destination:m[2].trim(),...date};
  }
  const c=/^([a-z]{3})\s*[-/]\s*([a-z]{3})$/i.exec(input);
  return c?{origin:c[1].trim(),destination:c[2].trim(),...date}:null;
}

async function travelUnknown(input:string,reason:'flight_status_unavailable'|'coverage_unavailable'){
 const now=new Date().toISOString();const notice=reason==='flight_status_unavailable'?'Flight status is not verifiable from keyless FAA NAS airport data. A flight number alone does not establish its airports or dated itinerary.':'FAA NAS coverage is limited to the bundled US airports in this slice. Non-US or unrecognized endpoints are not verified; no disruption status is inferred.';
 const evidence=JSON.stringify({route_or_flight:input,reason_code:reason,disrupted:null,notice,external_lookup:false,assessed_at:now});const receipt=makeReceipt(INTENT,'local:travel-coverage',evidence,'input/coverage assessment only; no flight or airport observation');receipt.fetched_at=now;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 return envelope(INTENT,{route_or_flight:input,disrupted:null,status:'unverified',delay_minutes:null,reason_code:reason},receipt,{answer:notice+' Disruption is unknown, not false; no FAA status was fetched for this input.',verdict:'unverified',confidence:0,source:'Input coverage only; no external status evidence'});
}

const METAR_URL = "https://aviationweather.gov/api/data/metar";
export interface SectorMetar { stations: { icao: string; observation: string; sha256: string }[]; significant: string[]; requested: string[]; missing: string[]; checked: boolean; url: string | null; body: string | null; bodySha256: string | null }
/** The latest METAR at the flight's airports, read once, bounded, and failing open to "not read".
 * The significance test is mechanical and disclosed: thunderstorms, freezing precipitation, snow,
 * squall, funnel cloud, or visibility under 1 km / 1 statute mile, judged on the stated tokens. */
async function readMetar(icaos: string[]): Promise<SectorMetar> {
  const ids = [...new Set(icaos.filter((c) => /^[A-Z]{4}$/.test(c)))];
  if (!ids.length) return { stations: [], significant: [], requested: [], missing: [], checked: false, url: null, body: null, bodySha256: null };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const url = `${METAR_URL}?ids=${ids.join(",")}&format=raw&hours=2`;
      const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": UA } });
      if (!res.ok) throw Error("metar unavailable");
      const body = await res.text();
      const stations: { icao: string; observation: string; sha256: string }[] = [];
      for (const id of ids) {
        const line = body.split("\n").map((l) => l.trim()).find((l) => new RegExp(`^METAR\\s+${id}\\s`).test(l));
        if (line) stations.push({ icao: id, observation: line, sha256: sha256Hex(line) });
      }
      const significant: string[] = [];
      for (const s of stations) {
        const obs = s.observation;
        if (/\bTS(?:RA|GR|SN)?\b|\bFZRA\b|\bFZDZ\b|\bFZFG\b|\bSN\b|\bBLSN\b|\bSQ\b|\bFC\b|\+RA|\+SN/.test(obs)) significant.push(`${s.icao}: ${obs}`);
        const sm = /\b(\d+(?:\/\d+)?)SM\b/.exec(obs);
        if (sm) { const v = sm[1].includes("/") ? Number(sm[1].split("/")[0]) / Number(sm[1].split("/")[1]) : Number(sm[1]); if (Number.isFinite(v) && v < 1) significant.push(`${s.icao}: visibility ${sm[1]} statute mile(s)`); }
        const metric = /\s(\d{4})\s/.exec(obs);
        if (metric && Number(metric[1]) > 0 && Number(metric[1]) < 1000) significant.push(`${s.icao}: visibility ${metric[1]} metres`);
      }
      // checked means a station was actually read, never that the request returned 200.
      const missing = ids.filter((id) => !stations.some((st) => st.icao === id));
      return { stations, significant, requested: ids, missing, checked: stations.length > 0, url, body, bodySha256: sha256Hex(body) };
    } finally { clearTimeout(timer); }
  } catch { return { stations: [], significant: [], requested: ids, missing: ids, checked: false, url: null, body: null, bodySha256: null }; }
}

/** The weather half of the opening sentence, so a stated weather fact is never left to the reason
 * while the opening says the sources reported nothing. */
function weatherClause(metar: SectorMetar): string {
  if (!metar.stations.length || !metar.significant.length) return "";
  return `; the latest METAR at ${metar.stations.map((s) => s.icao).join(" and ")} reports ${metar.significant.join("; ")}`;
}

/** The receipt that covers the weather the sentence quotes: the raw METAR body, each station
 * observation, and their sha256, beside the route body it was resolved from. */
async function weatherEvidenceReceipt(flightId: string, date: string | null, routeText: string, callsign: CallsignRoute | null, metar: SectorMetar, reason: string, airportUsed: boolean, airportReceiptId: string | null) {
  const fetchedAt = new Date().toISOString();
  const evidence = JSON.stringify({
    requested_flight: flightId, requested_date: date, resolved_route: routeText,
    route_source: callsign ? callsign.url : null, route_body_sha256: callsign ? sha256Hex(callsign.raw) : null,
    metar_url: metar.url, metar_body_sha256: metar.bodySha256,
    metar_stations: metar.stations.map((m) => ({ icao: m.icao, observation: m.observation, sha256: m.sha256 })),
    station_hash_rule: 'sha256 of the station line with leading and trailing whitespace trimmed',
    airport_receipt_id: airportReceiptId,
    metar_stations_missing: metar.missing, airport_result_used: airportUsed, sector_reason: reason, fetched_at: fetchedAt,
  });
  const receipt = makeReceipt(INTENT, metar.url ?? (callsign ? callsign.url : 'urn:verireceipt:travel-sector'), evidence,
    'callsign route + FAA NAS airport status + METAR station observations at stated sha256; sector-level evidence for this sentence, not flight-level status');
  receipt.fetched_at = fetchedAt;
  return { receipt, evidence };
}

/** What was actually read about the sector, in the order it was read, stated as the state of the
 * sector rather than as a limit of ours. */
export function sectorReason(flightId: string, callsign: CallsignRoute | null, out: Record<string, unknown>, metar: SectorMetar, covered: string[], nasState: "read" | "unread" | "not_in_list" = "read"): string {
  const parts: string[] = [];
  if (callsign) parts.push(`the public callsign database resolves ${flightId} as ${callsign.airline ?? "an airline"} ${callsign.origin.iata}-${callsign.destination.iata}`);
  else parts.push(`the public callsign database does not resolve ${flightId} to a route`);
  const statuses = (out.airport_statuses as { airport: string; entries: { kind: string }[]; update_time: string }[] | undefined) ?? [];
  const quiet = statuses.filter((s) => !s.entries.length).map((s) => s.airport);
  const busy = statuses.filter((s) => s.entries.length);
  const updateTime = statuses[0]?.update_time ?? "";
  if (quiet.length) parts.push(`the FAA NAS snapshot${updateTime ? ` at ${updateTime}` : ""} lists no ground delay program, ground stop, arrival/departure delay or airport closure at ${quiet.join(" and ")}`);
  if (busy.length) parts.push(`the FAA NAS snapshot lists ${busy.map((s) => s.airport + ": " + s.entries.map((e) => e.kind).join("; ")).join("; ")}`);
  // Absence is only attributed to the snapshot when the snapshot was actually queried.
  // Three distinct states, never merged: not in the bundled list, snapshot read with no
  // status, snapshot could not be read.
  const usNames = callsign ? [callsign.origin, callsign.destination].filter((a) => a.country === "US").map((a) => a.iata) : [];
  const names = usNames.length ? usNames.join(" and ") : callsign ? callsign.origin.iata + " and " + callsign.destination.iata : "these airports";
  if (!statuses.length) parts.push(nasState === "not_in_list"
    ? `the bundled airport list does not resolve ${names}, so no FAA status was read for it`
    : nasState === "unread"
      ? `the FAA NAS snapshot could not be read for ${names}`
      : `the FAA NAS snapshot carries no status for ${names}`);
  if (metar.stations.length) {
    const ids = metar.stations.map((s) => s.icao).join(" and ");
    const missing = metar.missing.length ? `; no observation was returned for ${metar.missing.join(" or ")}` : "";
    parts.push(metar.significant.length
      ? `the latest METAR observation at ${ids} reports ${metar.significant.join("; ")}${missing}`
      : `the latest METAR observation at ${ids} reports no thunderstorm, freezing precipitation, snow, squall or funnel cloud, and visibility at or above 1 km and 1 statute mile${missing}`);
  } else if (metar.requested.length) parts.push(`no METAR observation was returned for ${metar.requested.join(" or ")}`);
  else parts.push("no METAR observation was read for the flight's airports");
  const scope = covered.length === 1
    ? ` The US endpoint ${covered[0]} only is inside the FAA feed's coverage; the other endpoint is assessed from weather only.` : "";
  return `Sector check: ${parts.join("; ")}.${scope}`;
}

async function handleTravelDisruptionInternal(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const rawInput = query.route_or_flight?.trim();
  if (!rawInput) throw badRequest("MISSING_PARAM", "route_or_flight is required as a 3-letter airport code, e.g. LGA, or a US airport name");
  if (rawInput.length > 200 || /[\x00-\x1f]/.test(rawInput)) throw badRequest('INVALID_ROUTE','route_or_flight must be at most 200 printable characters');
  if(/^[A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?$/.test(rawInput))return observeFlight(rawInput,airport=>handleTravelDisruptionInternal({route_or_flight:airport}));
  const flightDate=/^([A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?)\s+on\s+(\d{4}-\d{2}-\d{2})$/i.exec(rawInput);
  if(flightDate){
    const flightId=flightDate[1].replace(/\s/g,'').toUpperCase();
    const out=await observeFlight(flightDate[1],airport=>handleTravelDisruptionInternal({route_or_flight:airport}),undefined,flightDate[2]);
    // A matched provider record is flight-level status and wins outright.
    if(typeof out.disrupted==='boolean')return out;
    // No provider record for that date. The callsign database still gives the sector this
    // flight flies, so the sector is checked and the answer says where the route came from.
    const callsign=await resolveCallsignRoute(flightId);
    if(!callsign)return {...out,route_or_flight:rawInput};
    const metar=await readMetar([callsign.origin.icao,callsign.destination.icao]);
    // Every US endpoint is queried, not just the first, and the coverage claim is made only
    // about endpoints the FAA feed can actually resolve.
    const usEndpoints=[callsign.origin,callsign.destination].filter(a=>a.country==='US');
    const inList=usEndpoints.filter(a=>travelEndpoint(a.iata).length>0);
    let airportOut:Record<string,unknown>|null=null;
    let nasState:'read'|'unread'|'not_in_list'=inList.length?'unread':'not_in_list';
    if(inList.length){
      try{airportOut=await handleTravelDisruptionInternal({route_or_flight:inList.map(a=>a.iata).join(' to ')});if(airportOut&&Array.isArray(airportOut.airport_statuses))nasState='read';}catch{airportOut=null;nasState='unread';}
    }
    // The verdict comes from the airport answer whenever it holds one; the weather-only
    // reading is the fallback, never the override.
    const airportBool=airportOut&&typeof airportOut.disrupted==='boolean'?airportOut.disrupted as boolean:null;
    const covered=airportBool!==null?inList.map(a=>a.iata):[];
    const reason=sectorReason(flightId,callsign,airportOut??{},metar,covered,nasState);
    // A current snapshot answers only for its own date. For any other date the verdict is unverified and
    // disrupted is null: a failed read, a quiet snapshot and a date nothing covered are three different states.
    const snapshotAt=new Date().toISOString();
    const relation=dateRelation(flightDate[2],snapshotAt);
    const dated=datedSectorVerdict({relation,airportBool,metarChecked:metar.checked,faaUnread:nasState==='unread',date:flightDate[2],snapshotAt,airportStatus:airportOut?.status?String(airportOut.status):null});
    const disrupted=dated.disrupted;
    const assessed=dated.assessed;
    const sectorRan=nasState==='read'||metar.checked;
    const routeText=callsign.origin.iata+'-'+callsign.destination.iata;
    const status=dated.status;
    const disruptionScope=!assessed?'sector-level: no disruption verdict; not flight-level status'
      :disrupted?'sector-level: an airport-level disruption is reported at the US endpoint; not flight-level status'
      :'sector-level: no airport-level disruption reported by the sources read; not flight-level status';
    const disclosure=`The route ${routeText} was resolved from the public callsign database for ${flightId}, not supplied by the caller, and may not be the route flown that day.`;
    const head=dated.sentence+(relation==='today'?weatherClause(metar):'');
    const answer=`${flightId} ${routeText} on ${flightDate[2]}: ${head}. ${disclosure} ${reason} No delay figure is published for this flight on that date: the FAA numbers are airport averages, not a flight delay, so delay_minutes is null rather than estimated. Requested date ${flightDate[2]} is not matched by a verified flight record for ${flightId}.`;
    // The receipt must cover the weather the sentence quotes, not only the route read.
    const fetchedAt=new Date().toISOString();
    const weatherEvidence=JSON.stringify({requested_flight:flightId,requested_date:flightDate[2],resolved_route:routeText,route_source:callsign.url,route_body_sha256:sha256Hex(callsign.raw),metar_url:metar.url,metar_body_sha256:metar.bodySha256,metar_stations:metar.stations.map(m=>({icao:m.icao,observation:m.observation,sha256:m.sha256})),station_hash_rule:'sha256 of the station line with leading and trailing whitespace trimmed',metar_stations_missing:metar.missing,airport_receipt_id:(out.receipt as {receipt_id?:string}|undefined)?.receipt_id??null,faa_state:nasState,airport_result_used:airportBool!==null,sector_reason:reason,fetched_at:fetchedAt});
    const weatherReceipt=makeReceipt(INTENT,metar.url??callsign.url,weatherEvidence,'callsign route + FAA NAS airport status + METAR station observations at stated sha256; sector-level evidence for this sentence, not flight-level status');
    weatherReceipt.fetched_at=fetchedAt;
    try{await saveReceipt(weatherReceipt,weatherEvidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','the weather evidence behind this answer could not be stored');}
    const receipt=weatherReceipt;
    return {...out,receipt,airport_receipt:out.receipt,route_or_flight:rawInput,flight_number:flightId,flight_date:flightDate[2],origin:callsign.origin.iata,destination:callsign.destination.iata,requested_flight:flightId,requested_date:flightDate[2],date_relation:relation,snapshot_at:snapshotAt,sector_written:null,sector_from_callsign_db:routeText,sector_agreement:null,reason_code:dated.reason_code,verdict:dated.verdict,confidence:dated.confidence,date_scope:'sector-level current status; no flight-level record for the requested date',resolved_route:routeText,flight_route_source:callsign.url,flight_route_disclosure:'resolved from the public callsign database; may not be the route flown that day',flight_airline:callsign.airline,significant_weather:metar.significant,weather_stations_read:metar.stations.map(m=>m.icao),weather_stations_missing:metar.missing,sector:{metar_stations:metar.stations.map(m=>m.icao),metar_significant:metar.significant,metar_checked:metar.checked,callsign_route:{origin:callsign.origin.iata,destination:callsign.destination.iata,source:callsign.url},airports_checked:covered,airports_in_faa_list:inList.map(a=>a.iata),faa_state:nasState,sector_check_ran:sectorRan},disruption_scope:disruptionScope,status,reason,disrupted,delay_minutes:null,delay_note:'no delay figure is published for this flight; FAA figures are airport averages, not a flight delay',answer};
  }
  // A supplied airport route is context, never a dated flight-to-airport lookup.
  const suppliedFlight = /^([A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?)\s+(.+)$/i.exec(rawInput);
  const routeInput = suppliedFlight ? suppliedFlight[2].trim() : rawInput;
  const split = splitTravelRoute(routeInput);
  const route = split !== null;
  if(suppliedFlight&&!route)return travelUnknown(rawInput,'flight_status_unavailable');
  const names = split ? [split.origin,split.destination] : [routeInput.replace(/^from\s+/i,'')];
  if(suppliedFlight&&route){
    // Compare the supplied route with a verified flight record before anything else. Without one, the airport-route path below runs as before.
    const set=(n:string):string[]|null=>{const g=travelEndpoint(n);if(g.length)return g.map(x=>x.airport);return /^[A-Za-z]{3}$/.test(n)?[n.toUpperCase()]:null;};
    const o=set(names[0]),d=set(names[1]);
    const checked=await observeFlight(suppliedFlight[1],airport=>handleTravelDisruptionInternal({route_or_flight:airport}),{text:names[0]+' to '+names[1],originSet:o,destinationSet:d,airportRoute:o&&d?names[0]+' to '+names[1]:null,...(split?.date?{date:split.date}:{})});
    if(checked)return checked;
    if(split?.date){
      // No provider record for the requested date. Answer for the sector the flight flies, from the
      // sources actually read, and keep the airport-level FAA status as evidence rather than as the
      // headline. The caller's own string is echoed unchanged so the answer names its subject.
      const requested=names.filter(n=>travelEndpoint(n).length>0);
      let out:Record<string,unknown>;
      let nasState:'read'|'unread'|'not_in_list'=requested.length?'unread':'not_in_list';
      try{out=await handleTravelDisruptionInternal({route_or_flight:requested.length===2||requested.length===0?names[0]+' to '+names[1]:requested[0]});if(Array.isArray(out.airport_statuses))nasState='read';}
      catch(error){if((error as any)?.code==='RECEIPT_PERSIST_FAILED')throw error;out={disrupted:null,status:'unverified',reason_code:'faa_unread',airport_statuses:null};nasState='unread';}
      const flightId=suppliedFlight[1].replace(/\s/g,'').toUpperCase();
      const callsign=await resolveCallsignRoute(flightId);
      const metar=await readMetar(callsign?[callsign.origin.icao,callsign.destination.icao]:[]);
      const airportBool=typeof out.disrupted==='boolean'?out.disrupted as boolean:null;
      const covered=airportBool!==null?requested:[];
      const reason=sectorReason(flightId,callsign,out,metar,covered,nasState);
      const snapshotAt=new Date().toISOString();
      const relation=dateRelation(split.date,snapshotAt);
      const writtenSector=`${String(names[0]).toUpperCase()}-${String(names[1]).toUpperCase()}`;
      const callsignSector=callsign?`${callsign.origin.iata}-${callsign.destination.iata}`:null;
      const agreement=sectorAgreementOf(String(names[0]),String(names[1]),callsignSector);
      const dated=datedSectorVerdict({relation,airportBool,metarChecked:metar.checked,faaUnread:nasState==='unread',date:split.date,snapshotAt,airportStatus:out.status?String(out.status):null});
      const assessed=dated.assessed;
      const sectorRan=nasState==='read'||metar.checked;
      const disrupted=dated.disrupted;
      const status=dated.status;
      // The date reason wins when the date is not the snapshot's own: it alone blocks a verdict, and a sector
      // disagreement still has its own field (sector_agreement) and its own sentence in the answer.
      const reasonCode=relation!=='today'?dated.reason_code:!callsign?'unknown_flight_number':agreement.state==='disagrees'?'sector_disagrees_with_flight':requested.length===0?'non_us_endpoint_outside_faa_coverage':null;
      const routeText=callsignSector??writtenSector;
      const answer=`${flightId} ${routeText} on ${split.date}: ${dated.sentence}${relation==='today'?weatherClause(metar):''}.${agreement.sentence} ${reason} No delay figure is published for this flight on that date: the FAA numbers are airport averages, not a flight delay, so delay_minutes is null rather than estimated. Requested date ${split.date} is not matched by a verified flight record for ${flightId}; this is the state of the sector on current evidence, not that flight's own status.`;
      const evidenceDoc=await weatherEvidenceReceipt(flightId,split.date,routeText,callsign,metar,reason,airportBool!==null,(out.receipt as {receipt_id?:string}|undefined)?.receipt_id??null);
      try{await saveReceipt(evidenceDoc.receipt,evidenceDoc.evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','the weather evidence behind this answer could not be stored');}
      const receipt=evidenceDoc.receipt;
      const [originCode,destinationCode]=routeText.split('-');
      return {...out,receipt,airport_receipt:out.receipt,route_or_flight:rawInput,flight_number:flightId,flight_date:split.date,origin:originCode??null,destination:destinationCode??null,requested_flight:flightId,requested_date:split.date,date_relation:relation,snapshot_at:snapshotAt,sector_written:writtenSector,sector_written_codes:agreement.written_codes,sector_from_callsign_db:callsignSector,sector_agreement:agreement.state,reason_code:reasonCode,verdict:dated.verdict,confidence:dated.confidence,date_scope:'airport-level current status; no flight-level record for the requested date',resolved_route:callsign?routeText:null,flight_route_source:callsign?callsign.url:null,flight_airline:callsign?callsign.airline:null,significant_weather:metar.significant,weather_stations_read:metar.stations.map(m=>m.icao),weather_stations_missing:metar.missing,sector:{metar_stations:metar.stations.map(m=>m.icao),metar_significant:metar.significant,metar_checked:metar.checked,callsign_route:callsign?{origin:callsign.origin.iata,destination:callsign.destination.iata,source:callsign.url}:null,airports_checked:covered,airports_in_faa_list:requested,faa_state:nasState,sector_check_ran:sectorRan},disruption_scope:!assessed?'sector-level: no disruption verdict; not flight-level status':disrupted?'sector-level: an airport-level disruption is reported at the US endpoint; not flight-level status':'sector-level: no airport-level disruption reported by the sources read; not flight-level status',status,reason,disrupted,delay_minutes:null,delay_note:'no delay figure is published for this flight; FAA figures are airport averages, not a flight delay',answer};
    }
  }
  const endpointGroups=names.map(travelEndpoint);
  if(endpointGroups.some(group=>!group.length))return travelUnknown(rawInput,'coverage_unavailable');
  const resolutions=[...new Map(endpointGroups.flat().map(r=>[r.airport,r])).values()];
  const airport = resolutions[0].airport;
  const resolvedFrom = resolutions[0].resolvedFrom;
  const fetchedAt = new Date().toISOString();
  let body: string;
  try {
    const controller = new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    try {
      const io=(async()=>{const res = await fetch(`${NAS_URL}?airport=${airport}`, { signal: controller.signal, headers: { "User-Agent": UA } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();})();
      body=await Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error("FAA deadline"));},SOURCE_TIMEOUT_MS);})]);
    } finally {
      clearTimeout(timer!);
    }
  } catch {
    throw upstreamUnavailable("FAA_UNREACHABLE", "the FAA NAS status feed could not be reached");
  }
  if (!body.includes("AIRPORT_STATUS_INFORMATION")) {
    throw unprocessable("NO_USABLE_STATUS", "the FAA answer was not a NAS status document; nothing is guessed");
  }
  const airportStatuses=resolutions.map(({airport})=>{
    const {updateTime,entries,excluded_closures}=parseNasStatus(body,airport);
    const delays=entries.map(e=>minutesOf(e.avg)).filter((v):v is number=>v!==null);
    return {airport,update_time:updateTime,entries,excluded_closures,disrupted:entries.length>0,delay_minutes:delays.length?Math.max(...delays):null};
  });
  const updateTime=airportStatuses[0].update_time;
  const entries=airportStatuses.flatMap(s=>s.entries);
  const disrupted=airportStatuses.some(s=>s.disrupted);
  const delayMinutes=airportStatuses.map(s=>s.delay_minutes).filter((v):v is number=>v!==null);
  // These airport-level averages are not a sum or estimate of route/flight delay.
  const maxDelay=delayMinutes.length?Math.max(...delayMinutes):null;
  const status=disrupted?airportStatuses.filter(s=>s.disrupted).map(s=>s.airport+': '+s.entries.map(e=>e.kind).join('; ')).join('; '):'no active FAA-listed disruption';
  const reason=entries.map(e=>e.reason).filter(Boolean).join('; ');
  const resolvedRoute=(route||resolutions.length>1)?resolutions.map(r=>r.airport).join('-'):airport;
  const asOf = new Date().toISOString();
  const flightContext = suppliedFlight ? {flight_number:suppliedFlight[1].replace(/\s/g," ").trim().toUpperCase(),route_binding:"caller-supplied, not independently verified",flight_level_status:null,flight_level_data_available:false} : null;
  const evidence = JSON.stringify({ route_or_flight: resolvedRoute, flight_context:flightContext, airport_statuses:airportStatuses, route_name_resolutions:resolutions, as_of: asOf, feed_update_time: updateTime, entries,
    name_resolution: resolvedFrom ? { input: resolvedFrom.name, resolved_to: airport, label: resolvedFrom.label, source: "bundled static US airport list (in-repo table, not a live directory)" } : "not used (3-letter code given directly)",
    input_narrowing: "route_or_flight resolved to one or two airport codes: FAA airport-level NAS status only, never flight-level tracking; the feed ignores its airport parameter so filtering is local",
    source_policy: "FAA NAS status snapshot (ground delay programs, ground stops, arrival/departure delays, closures); airport-level only",
    raw_bodies: { nas_status: body }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, NAS_URL, evidence, "FAA NAS status single source; airport-level only, input narrowing disclosed");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const namePrefix = names.some(name=>travelMetro(name)) ? `Metro expansion: ${resolutions.map(r=>r.airport).join(", ")} from the bundled static metro list; all checked, no single airport chosen. ` : resolvedFrom ? `"${resolvedFrom.name}" resolved to ${airport} (${resolvedFrom.label}) via the bundled airport list. ` : "";
  const excludedCount=airportStatuses.reduce((n,s)=>n+s.excluded_closures.length,0);
  const answer = (route||resolutions.length>1)
    ? `${namePrefix}${resolvedRoute}: ${airportStatuses.map(s=>s.airport+(s.disrupted?' has '+s.entries.map(e=>e.kind+(e.reason?' ('+e.reason+')':'')).join('; '):' has no active FAA-listed disruption')).join('; ')}. FAA NAS status as of ${updateTime}. All airports in the supplied endpoints or metro groups checked against one snapshot. Airport-level status only, not flight tracking or route delay; an unlisted condition is not claimed normal.`
    : disrupted
    ? `${namePrefix}${airport} is DISRUPTED at the airport level: ${status}${reason ? ` (${reason})` : ""}` +
      `${maxDelay !== null ? `, average delay up to ${maxDelay} minutes` : ""}. FAA NAS status as of ${updateTime}. ` +
      `This is airport-level FAA status, not flight-level tracking.`
    : `${namePrefix}${airport}: no active FAA-listed disruption (no ground delay program, ground stop, arrival/departure delay or closure) in the NAS status as of ${updateTime}. ` +
      `This is airport-level FAA status, not flight-level tracking; an unlisted airport or unlisted condition is not claimed normal.`;
  return envelope(INTENT, {
    disrupted:flightContext?null:disrupted,
    ...(flightContext?{airport_disrupted:disrupted,airport_delay_minutes:maxDelay,airport_reason:reason||null}:{}),
    route_or_flight: resolvedRoute,
    flight_context: flightContext,
    disruption_scope: "FAA airport-level only, not the flight",
    airport_statuses: airportStatuses,
    status,
    delay_minutes: flightContext?null:maxDelay,
    delay_semantics: "maximum reported airport average, not route or flight delay",
    reason: flightContext?null:reason || null,
    closure_policy: "Only active dated airport-wide closures count; restricted non-scheduled transient GA notices are disclosed separately and are not flight status",
  }, receipt, { answer:answer+(flightContext ? " Flight-level data not available. The caller supplied this airport route; it is not a verified route for the flight number. airport_disrupted describes only the supplied airports; flight-level disrupted is null." : "")+(excludedCount ? ` ${excludedCount} restricted or out-of-window closure notice(s) excluded from airport-wide disruption; full details retained per airport.` : ""), verdict: flightContext?"unverified":"verified", confidence: flightContext?0:0.9,
    source: `${NAS_URL}; FAA NAS status snapshot, airport-level only; feed updated ${updateTime}; fetched ${fetchedAt}` });
}

function travelInputClass(q:Record<string,string|undefined>):string {
 const raw=q.route_or_flight?.trim();
 if(!raw)return 'missing';
 if(raw.length>200||/[\x00-\x1f]/.test(raw))return 'invalid';
 if(/^[A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?(?:\s.*)?$/.test(raw))return 'flight_number';
 const split=splitTravelRoute(raw);const route=split!==null;
 const names=split?[split.origin,split.destination]:[raw];
 const kinds=names.map(n=>/^[a-z]{3}$/i.test(n)?'code':resolveAirportName(n).length===1?'name':resolveAirportName(n).length>1?'ambiguous':'unsupported');
 if(names.some(n=>travelMetro(n)))return 'metro';
 if(names.some(n=>!travelEndpoint(n).length))return 'coverage_unavailable';
 if(kinds.includes('ambiguous'))return 'ambiguous_airport';
 if(kinds.includes('unsupported'))return 'unsupported';
 return route?'airport_route':kinds[0]==='code'?'airport_code':'airport_name';
}
export async function handleTravelDisruption(q:Record<string,string|undefined>):Promise<Record<string,unknown>> {
 const cls={travel_input_class:travelInputClass(q)};
 try{return withAnswerClass(await handleTravelDisruptionInternal(q),INTENT,cls);}
 catch(error){
   // Our own failed write is answered here, at the boundary the caller sees. The FAA read happened and
   // gave us a status we could not evidence, so the answer claims nothing and names no source: a 5xx
   // body carries no answer at all, and "unavailable" would blame a feed that answered.
   if(error!==null&&typeof error==='object'&&(error as {code?:unknown}).code==='RECEIPT_PERSIST_FAILED'){
     return withAnswerClass(await unmeasuredAnswer(INTENT,'RECEIPT_PERSIST_FAILED',
       'the disruption read completed but its evidence could not be stored, so no disruption status is claimed; disrupted is null, not false',
       {disrupted:null,route_or_flight:null,flight_context:null,airport_statuses:null,status:'unverified',delay_minutes:null,reason:null},
       {answerPrefix:'No value is claimed',scope:'a value was read and is withheld: nothing is claimed about it'}),INTENT,cls);
   }
   if(error!==null&&typeof error==='object')withAnswerClass(error,INTENT,cls);
   throw error;
 }
}
