// ROUTE_ETA_GENERAL — GET /v1/route-eta?origin=<lat,lon>&destination=<lat,lon>
//
// Zero-LLM. Driving ETA between two points from the public OSRM demo
// server, with a SHA-256 receipt over the exact upstream response body.
//
// Intent contract (read 2026-11-22): request origin/destination
// (strings, "Start point"/"End point"); response duration (scored,
// integer seconds 1..1000000). R1 (audit 2026-11-23): each endpoint may
// be "lat,lon" or a place name; names go through the same Open-Meteo
// city geocoder, selecting its first ranked match, with Photon street fallback
// only on an empty successful city result. Every answer discloses the selection,
// returned count and coordinates. This explicitly reverses ambiguity refusal.
//
// SOURCE: router.project-osrm.org demo server, keyless, probed live
// 2026-11-23. Fair use respected: exactly one lightweight request
// (overview=false, steps=false) per answer, identifying User-Agent.
//
// KNOWN LIMIT, recorded 2026-12-05 and deliberately not fixed yet: chooseClosestPair ranks the candidates of an
// ambiguous endpoint by great-circle distance alone. A nearby hotel, shop or parking lot whose name contains part of
// the query can therefore beat the venue's own row - "Seattle Convention Center" resolved to a hotel 0.4 km away
// while the venue's own row sat at rank 1 in the street geocoder's answer, and "JFK Airport" resolved to an employee
// parking lot. Any fix has to settle the ordering between an exact-name match, a whole-phrase match and the
// small-place prominence rule BEFORE it touches this chooser: each rule that fixes one of those three cases was
// measured to break another (a phrase match hands JFK to the parking lot; an exact-name match hands Central Park back
// to New Jersey at 178 km). Changing the chooser without that decision trades one documented behaviour for another.
//
// COORDINATE BASIS, added 2026-12-07: a place name is still resolved by the shared city geocoder, and the place it chose is
// still the place routed. What changes is the point inside that place: the route is measured between the centroids of the same
// places' OSM administrative areas, because a GeoNames populated-place node can sit at the edge of a built-up area (Fresno,
// California: the node is 1.4 km from the OSM administrative centroid, and the same pair of places then measures 1.9% shorter).
// The city geocoder's own point is routed as well and kept in the receipt with both coordinate sets and both durations, so the
// difference between the two bases is evidence in every answer rather than an assertion. The engine, the profile, the units and
// the answer shape are unchanged: the same OSRM driving request, made once per coordinate pair.
//
// HONEST SCOPE, stated in every answer: this is the OSRM routing
// MODEL's static estimate for the car profile — no live traffic, no
// closures — and the demo server carries no uptime guarantee. The
// answer names the road-snapped waypoints OSRM actually routed between
// and their snapping distance, which can be large near water or in
// sparse map coverage.
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { unmeasuredAnswer } from "../core/params";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import {resolveRoutePlace,ROUTE_GEOCODE_BUDGET_MS,ROUTE_GEOCODER_ATTRIBUTION,foldPlaceName,type RouteCandidate} from "./routeGeocoder";
import {airportByCode,isAirportCodeShape,AIRPORT_TABLE_SOURCE,type AirportCodeEntry} from "../data/airportCodes";
import {nominatimWaitMs,reserveNominatimStart,resetNominatimStartForTests} from "./nominatimPolicy";

const SOURCE_TIMEOUT_MS = 6000;
// Assumed response budget (the contract publishes none): geocoding may use up to ROUTE_GEOCODE_BUDGET_MS, the route read gets what is left (at least 1.5 s, because geocode reads end by 7.5 s), so the worst case is 9 s.
export const ROUTE_TOTAL_BUDGET_MS = 9000;
const UA = "VeriReceipt/2.0 route-eta observer (+https://verireceipt.vercel.app)";

export interface OsrmRoute {
  duration_s: number; distance_m: number;
  origin_snapped: [number, number]; destination_snapped: [number, number];
  origin_snap_m: number; destination_snap_m: number;
}

export function parseOsrm(raw: string): OsrmRoute {
  const d = JSON.parse(raw) as Record<string, unknown>;
  if (d.code !== "Ok" || !Array.isArray(d.routes) || !(d.routes as unknown[]).length) {
    throw unprocessable("NO_ROUTE", `OSRM answered code=${String(d.code ?? "missing")}; no route is guessed`);
  }
  const r = (d.routes as Record<string, unknown>[])[0];
  const wps = (d.waypoints ?? []) as Record<string, unknown>[];
  const duration = r.duration;
  const distance = r.distance;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 1 || duration > 1000000 || typeof distance !== "number" || !Number.isFinite(distance) || distance < 0) {
    throw unprocessable("NO_USABLE_ROUTE", "the OSRM answer carried no usable duration; never guessed");
  }
  const loc = (i: number): [number, number] => {
    const l = wps[i]?.location as unknown;
    if (!Array.isArray(l) || l.length !== 2 || typeof l[0] !== 'number' || typeof l[1] !== 'number' || !Number.isFinite(l[0]) || !Number.isFinite(l[1]) || Math.abs(l[0]) > 180 || Math.abs(l[1]) > 90)
      throw unprocessable('NO_USABLE_ROUTE', 'missing or invalid source-snapped waypoint');
    return [l[0], l[1]];
  };
  const snaps = [wps[0]?.distance, wps[1]?.distance];
  if (snaps.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0))
    throw unprocessable('NO_USABLE_ROUTE', 'missing or invalid source snapping distance');
  return {
    duration_s: Math.round(duration), distance_m: distance,
    origin_snapped: loc(0), destination_snapped: loc(1),
    origin_snap_m: snaps[0] as number, destination_snap_m: snaps[1] as number,
  };
}

/** Check source-reported snapping distances against endpoint coordinates. Small implementation
 * differences are tolerated; no maximum snap is invented or silently clamped. */
export function verifyRouteEndpoints(route:OsrmRoute,origin:{lat:number;lon:number},destination:{lat:number;lon:number}):void{
 const distance=(a:{lat:number;lon:number},b:[number,number])=>{const r=Math.PI/180,x=Math.sin((b[1]-a.lat)*r/2)**2+Math.cos(a.lat*r)*Math.cos(b[1]*r)*Math.sin((b[0]-a.lon)*r/2)**2;return 6371000*2*Math.atan2(Math.sqrt(x),Math.sqrt(Math.max(0,1-x)));};
 for(const [point,snapped,reported] of [[origin,route.origin_snapped,route.origin_snap_m],[destination,route.destination_snapped,route.destination_snap_m]] as const){
  const computed=distance(point,snapped),tolerance=Math.max(20,reported*.02);
  if(Math.abs(computed-reported)>tolerance)throw unprocessable('ROUTE_ENDPOINT_MISMATCH','source snapped waypoint does not match requested endpoint and reported snap distance; no duration asserted');
 }
}

export const INTENT = "ROUTE_ETA_GENERAL";

const greatCircleKm=(a:{latitude:number;longitude:number},b:{latitude:number;longitude:number}):number=>{
 const r=Math.PI/180,x=Math.sin((b.latitude-a.latitude)*r/2)**2+Math.cos(a.latitude*r)*Math.cos(b.latitude*r)*Math.sin((b.longitude-a.longitude)*r/2)**2;
 return 6371*2*Math.atan2(Math.sqrt(x),Math.sqrt(Math.max(0,1-x)));
};
/** The names a person reads a location string as, using only what this answer already has: the whole string, the part
 * before the first comma, and the string with a trailing region or country token removed. The tokens it strips are the
 * ones these rows themselves use as a region or country, plus a trailing two-letter token (the US state-code shape), so
 * there is no table of place names here and no invented threshold. "Fresno", "Fresno CA", "Fresno, CA" and
 * "Fresno, California, United States" all yield Fresno. */
export function askedPlaceNames(query: string, candidates: { label: string }[]): string[] {
  const q = typeof query === "string" ? query.replace(/\s+/g, " ").trim() : "";
  if (!q) return [];
  const names = new Set<string>([q]);
  const comma = q.indexOf(",");
  if (comma > 0) names.add(q.slice(0, comma).trim());
  const qualifiers = new Set<string>();
  for (const c of candidates) for (const part of c.label.split(",").slice(1)) qualifiers.add(foldPlaceName(part));
  const tokens = q.split(" ");
  for (const n of [1, 2]) {
    if (tokens.length <= n) continue;
    const tail = tokens.slice(-n).join(" ");
    // A string like "Austin, PA" splits on spaces into "Austin," and "PA", so the name left after the region token
    // keeps its comma. A trailing comma is punctuation, not part of the name, and a name carrying it matches no row.
    const rest = tokens.slice(0, -n).join(" ").trim().replace(/,$/, "");
    if (!rest) continue;
    if (n === 1 && /^[A-Za-z]{2}$/.test(tail)) names.add(rest);
    if (qualifiers.has(foldPlaceName(tail))) names.add(rest);
  }
  return [...names];
}

/** The one candidate that is unambiguously the most populous of its side: the provider published a population for it,
 * and it is at least ten times the next largest - the same ratio this codebase already uses to accept a geocode match.
 * This is what keeps "Austin" from resolving to Austin, Pennsylvania: a town of 550 does not stand in for a city of
 * 974,447. When no candidate dominates, or the provider published no populations, there is nothing to prefer. */
export function dominantCandidate(cands: RouteCandidate[]): RouteCandidate | undefined {
  const withPop = cands.filter((c) => (c.population ?? 0) > 0);
  if (!withPop.length) return undefined;
  const sorted = [...withPop].sort((a, b) => (b.population as number) - (a.population as number));
  const top = sorted[0], next = sorted[1]?.population ?? 0;
  if (next === top.population) return undefined; // a tie is not dominance
  if (next > 0 && (top.population as number) < 10 * next) return undefined;
  const winners = cands.filter((c) => c.population === top.population);
  return winners.length === 1 ? winners[0] : undefined;
}

/** Pair choice from the candidates the geocoder already returned (top 5 per side, no extra call). A named side with 2+ candidates is
 * ambiguous. A coordinate endpoint or a named side with one candidate is fixed. When at least one side is ambiguous, the
 * origin/destination pair with the smallest great-circle distance is used (a fixed side contributes only itself). Ties go to the
 * better provider rank (rank sum, then origin rank). Two fixed sides stay exactly as today. The disclosure is added to the ambiguous side. */
export function chooseClosestPair(o:ResolvedPoint,d:ResolvedPoint):{o:ResolvedPoint;d:ResolvedPoint}{
 const oAmb=o.candidates.length>=2,dAmb=d.candidates.length>=2;
 if(!oAmb&&!dAmb)return {o,d};
 const fixed=(p:ResolvedPoint):RouteCandidate[]=>[{latitude:p.lat,longitude:p.lon,label:p.label,rank:1,provider:p.provider}];
 // A side whose city rows were all small places carries the street geocoder's own rank-1 row marked prominent:
 // prefer it over the smaller places that merely share the name. Distance still decides among equally prominent rows.
 const preferred=(cands:RouteCandidate[]):RouteCandidate[]=>{const prom=cands.filter(c=>c.prominent);return prom.length?prom:cands;};
 const ocAll=oAmb?o.candidates:fixed(o),dcAll=dAmb?d.candidates:fixed(d);
 const oc0=oAmb?preferred(o.candidates):ocAll,dc0=dAmb?preferred(d.candidates):dcAll;
 // What settles a side, in order: a candidate the provider's own population makes unambiguously the largest; then a
 // single candidate whose own name is a name this location string asks for; then distance. Proximity to the other
 // endpoint is the last resort, not the first rule: it is what routed Kerman to a park and Austin to Pennsylvania.
 const settle=(p:ResolvedPoint,cands:RouteCandidate[],amb:boolean,side:string):{cands:RouteCandidate[];note:string;settledBy:EndpointSettlement}=>{
  if(!amb||cands.length<2)return{cands,note:'',settledBy:p.settledBy??'single_name'};
  const dom=dominantCandidate(cands);
  if(dom)return{cands:[dom],settledBy:'dominant',note:`; the ${side} is the one candidate the provider's own population makes unambiguously the largest (${dom.population})`};
  // Only the city index names a place the way the string does. A street-geocoder row called "Zocalo" can be a lane in
  // Guerrero, so its own name is not evidence that it is the place the string asks for; those rows are left to the
  // prominence rule above and to distance.
  const head=(p.head??'').trim();
  const wanted=new Set(head?askedPlaceNames(head,cands).map(foldPlaceName):[]);
  const named=head?cands.filter(c=>c.provider==='Open-Meteo'&&wanted.has(foldPlaceName(c.label.split(",")[0]))):[];
  // Two or more rows carrying the name is the case this rule is for: the same name in several regions, decided by
  // distance among the rows that carry it. One row carrying it settles nothing on its own - a village can share a name
  // with a city square - so distance keeps deciding, and the answer says which case it was.
  if(named.length>1)return{cands:named,settledBy:'proximity',note:`; ${named.length} ${side} candidates carry a name read from "${head}", so distance decided among them`};
  if(named.length===1)return{cands,settledBy:'proximity',note:`; only one ${side} candidate carries a name read from "${head}", and that alone does not settle it, so distance decided among ${cands.length}`};
  return{cands,settledBy:'proximity',note:`; no ${side} candidate carries a name read from "${head}" and none is unambiguously the largest by the provider's own population, so distance decided among ${cands.length}`};
 };
 // A country and an administrative country are not places to route to: their population is not a city's population and
 // they are removed by feature class before anything else runs.
 const isCountryRow=(c:RouteCandidate)=>/^PCL/.test(c.feature??'');
 /** The rows that carry the name this location string asks for. */
 const namedOf=(p:ResolvedPoint,cands:RouteCandidate[]):RouteCandidate[]=>{
  const head=(p.head??'').trim();
  if(!head)return [];
  const wanted=new Set(askedPlaceNames(head,cands).map(foldPlaceName));
  return cands.filter(c=>!isCountryRow(c)&&wanted.has(foldPlaceName(c.label.split(",")[0])));
 };
 const oNamed=namedOf(o,oc0),dNamed=namedOf(d,dc0);
 // Crossing a border is ordinary, so the country is a preference and never a veto. The side whose string is more
 // distinctive - fewer rows carry its name - is resolved first and its country becomes the anchor; a tie goes to the
 // origin. The other side is then offered the rows in that country, and only when it has none does the ordinary rule
 // run over everything. Paris to London survives because there is no London in France; Washington to Alexandria never
 // lets Egypt into the comparison because Alexandria, Virginia is in the anchor country.
 // The anchor is the origin's own resolution. Choosing "the more distinctive side" instead was measured on the real
 // bodies and breaks the New Mexico case worse than the bug: "New Mexico" carries three rows (New South Wales 54, and
 // two with no population), so it would be the more distinctive side, today's rule answers it with the 54-person
 // locality, and the anchor country becomes Australia - which then pulls Denver to Denver, Victoria (149). Origin is
 // simple, non-circular, and leaves every case that already works exactly where it was.
 // The anchor is the side today's dominance rule can actually settle: the origin when it has a dominant candidate,
 // otherwise the destination when it has one, otherwise the origin. Non-circular - it asks today's rule a question it
 // already answers - and it keeps the landmark cases (an airport, a square) where they are, because a landmark side has
 // no city-index dominant of its own and the other side anchors instead.
 const originFirst=dominantCandidate(oc0)?true:dominantCandidate(dc0)?false:true;
 const anchorSide=originFirst?'origin':'destination';
 const anchorRows=originFirst?oNamed:dNamed;
 // The anchor side is resolved by today's ordinary dominance rule, unchanged - not by a better rule - so any change the
 // preference makes shows up on the other side only.
 const anchorCands=originFirst?oc0:dc0;
 const anchorDom=dominantCandidate(anchorCands);
 const anchorCountry=anchorDom?.country??anchorRows[0]?.country;
 const prefFor=(cands:RouteCandidate[]):RouteCandidate[]=>{
  if(!anchorCountry)return cands;
  // Only the city index carries a country, so only the city index is restricted. A street-geocoder row carries none and
  // is the prominence evidence for a name the city index does not hold; dropping it would lose the landmark.
  const inCountry=cands.filter(c=>c.provider==='Open-Meteo'&&!isCountryRow(c)&&c.country===anchorCountry);
  if(!inCountry.length)return cands;
  return [...inCountry,...cands.filter(c=>c.provider!=='Open-Meteo')];
 };
 // The preference applies to the other side only. The anchor side keeps exactly today's candidate set, so its answer is
 // byte-identical to the base build's.
 const oPref=originFirst?oc0:prefFor(oc0),dPref=originFirst?prefFor(dc0):dc0;
 const prefNote=(p:ResolvedPoint,pref:RouteCandidate[],all:RouteCandidate[],side:string):string=>{
  if(!anchorCountry||pref.length===all.length)return '';
  return `; the ${side} was offered the rows in ${anchorCountry}, the country of the ${anchorSide} (${pref.length} of ${all.length})`;
 };
 const oS=settle(o,oPref,oAmb,'origin'),dS=settle(d,dPref,dAmb,'destination');
 const oc=oS.cands,dc=dS.cands;
 const prominenceNote=oc0.length<ocAll.length||dc0.length<dcAll.length?'; the street geocoder\'s own rank-1 row was preferred because the city index held only small places for that name, and every other row is listed in the receipt':'';
 const settledNote=oS.note+dS.note+prefNote(o,oPref,oc0,'origin')+prefNote(d,dPref,dc0,'destination');
 let best:{a:RouteCandidate;b:RouteCandidate;km:number}|undefined;
 for(const a of oc)for(const b of dc){
  const km=greatCircleKm(a,b);
  if(!best||km<best.km||(km===best.km&&(a.rank+b.rank<best.a.rank+best.b.rank||(a.rank+b.rank===best.a.rank+best.b.rank&&a.rank<best.a.rank))))best={a,b,km};
 }
 const b=best!,lab=(c:RouteCandidate)=>c.label+' ('+c.latitude+', '+c.longitude+')';
 const pairLabel=(c:RouteCandidate,p:ResolvedPoint,amb:boolean)=>amb?lab(c):p.label;
 const pair='chose the closest pair among '+oc.length+' x '+dc.length+' candidates ('+pairLabel(b.a,o,oAmb)+' to '+pairLabel(b.b,d,dAmb)+', great-circle '+b.km.toFixed(1)+' km)'+prominenceNote+settledNote+'; not confirmed unique';
 const mk=(p:ResolvedPoint,c:RouteCandidate,settledBy:EndpointSettlement):ResolvedPoint=>({...p,lat:c.latitude,lon:c.longitude,label:lab(c),settledBy,
  selection:'chose '+lab(c)+' ('+c.provider+' rank '+c.rank+' of the first rows it returned); '+pair+(p.qualNote??'')});
 return {o:oAmb?mk(o,b.a,oS.settledBy):o,d:dAmb?mk(d,b.b,dS.settledBy):d};
}

// ---- Route-local administrative-centroid resolution (2026-12-07) ----
// The shared city geocoder resolves a name to a GeoNames populated-place node. This step asks the OSM geocoder for the
// administrative area of the SAME place (the city geocoder's own label, so the place identity never changes) and routes
// between those centroids. It is route-local on purpose: the shared geocoder, its providers and its ordering are untouched.
// A lookup that does not answer changes nothing, and the answer says so.
export const CENTROID_READ_TIMEOUT_MS = 2000;
/** The host's pacing, kept here as the value this reader used before the clock became process-wide: the
 * actual gap lives in nominatimPolicy.ts, shared with every other reader of the same host. */
export const CENTROID_MIN_GAP_MS = 1100;
const NOMINATIM_SEARCH = "https://nominatim.openstreetmap.org/search";
/** Settlement-level administrative areas only: a province, state, region or county is a different place from the city the
 * city geocoder named, and its centre would be an answer to a different question. An OSM municipality or borough is out
 * too: in many countries that is the county-sized unit that contains the settlement rather than the settlement itself,
 * and the row does not say which of the two it is - the real OSM row for Bergen, Norway is addresstype "municipality" at
 * place_rank 14, the same rank the Kerman city row carries, so rank cannot separate them either. Its centroid would be a
 * point in a place the city geocoder did not name, so it is refused rather than routed. */
const SETTLEMENT_TYPES = new Set(["city", "town", "village", "hamlet"]);
export function resetCentroidLookupForTests() { resetNominatimStartForTests(); }

export interface CentroidLookup {
  status: "resolved" | "skipped" | "unavailable" | "refused";
  note: string;
  query?: string; url?: string; body?: string; fetched_at?: string;
  lat?: number; lon?: number; name?: string; display_name?: string; addresstype?: string;
}

/** A resolved label carries its own coordinates in brackets ("Fresno, California, United States (36.74773, -119.77237)").
 * The place name is the part before them; the coordinates are not part of a name any geocoder should be asked for. */
export function placeNameFromLabel(label: string): string {
  const m = /^(.*?)\s*\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)$/.exec(label.trim());
  return (m ? m[1] : label).trim();
}

async function readCentroidBody(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const io = (async () => {
    // Accept-Language: en is not cosmetic. The label this query came from is English ("Munich, Bavaria, Germany"),
    // and the row's name and display name are compared against it: without the header the OSM geocoder answers in the
    // place's own language ("München", "Norge"), and a correct place then fails a name comparison it should pass.
    const res = await fetch(url, { redirect: "error", signal: controller.signal, headers: { "User-Agent": UA, Accept: "application/json", "Accept-Language": "en" } });
    if (!res.ok || !res.body) throw Error("centroid source unavailable");
    const text = await res.text();
    if (text.length > 65536) throw Error("centroid body limit");
    return text;
  })();
  try {
    return await Promise.race([io, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(Error("centroid deadline")); }, timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** One read of the OSM geocoder for the administrative area of a place the city geocoder already chose. The host is paced at
 * one read per CENTROID_MIN_GAP_MS across every reader in this process, and a read whose slot would not fit the geocode
 * budget is skipped rather than waited for. */
export async function resolveAdminCentroid(label: string, deadlineAt: number): Promise<CentroidLookup> {
  const query = placeNameFromLabel(label);
  if (!query) return { status: "skipped", note: "the resolved place carried no name to look up" };
  const now = Date.now();
  const wait = nominatimWaitMs(now);
  const timeoutMs = Math.min(CENTROID_READ_TIMEOUT_MS, Math.max(400, deadlineAt - now));
  if (wait + timeoutMs > deadlineAt - now)
    return { status: "skipped", query, note: "the OSM geocoder's one-read-per-second slot would not fit the remaining geocode budget, so the city geocoder's own point was routed" };
  if (wait) await new Promise((r) => setTimeout(r, wait));
  // The slot is taken from the process-wide clock after the wait, so a read another handler started while this
  // one waited is respected instead of being overlapped.
  if (!reserveNominatimStart(0).reserved)
    return { status: "skipped", query, note: "the OSM geocoder's one-read-per-second slot was taken by another lookup in this process, so the city geocoder's own point was routed" };
  const url = `${NOMINATIM_SEARCH}?q=${encodeURIComponent(query)}&format=jsonv2&limit=1`;
  let body: string;
  try { body = await readCentroidBody(url, Math.min(timeoutMs, Math.max(400, deadlineAt - Date.now()))); }
  catch { return { status: "unavailable", query, url, note: "the administrative-area lookup did not answer inside its slot, so the city geocoder's own point was routed" }; }
  const at = new Date().toISOString();
  let rows: unknown;
  try { rows = JSON.parse(body); } catch { return { status: "unavailable", query, url, body, fetched_at: at, note: "the administrative-area lookup answered with a body that is not JSON, so the city geocoder's own point was routed" }; }
  if (!Array.isArray(rows) || rows.length === 0)
    return { status: "refused", query, url, body, fetched_at: at, note: "the OSM geocoder returned no administrative area for the resolved place, so the city geocoder's own point was routed" };
  const row = rows[0] as Record<string, unknown>;
  const lat = Number(row.lat), lon = Number(row.lon);
  const addresstype = typeof row.addresstype === "string" ? row.addresstype : "";
  const displayName = typeof row.display_name === "string" ? row.display_name : "";
  const name = typeof row.name === "string" ? row.name : "";
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    return { status: "refused", query, url, body, fetched_at: at, addresstype, display_name: displayName, note: "the OSM geocoder's first row carried no usable coordinates, so the city geocoder's own point was routed" };
  const head = query.split(",")[0].trim().toLowerCase();
  const components = displayName.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  // The row's own name, or the first component of its display name (which is the place's own name), has to BE the name
  // the city geocoder chose. A substring test is not enough: "Kermanshah" contains "kerman", and so does the display
  // name of every place named after it.
  const sameName = (name.trim().toLowerCase() !== "" && name.trim().toLowerCase() === head) || components[0] === head;
  // Region and country agreement. The city geocoder's label carries the place's own qualifiers ("Kerman, California,
  // United States"), and every one of them has to appear as a component of the OSM row's display name: a same-named
  // settlement in another state or another country must not supply the centroid for this one. A label with no qualifier
  // has nothing to agree on, and that is the only case where this check passes vacuously.
  const qualifiers = query.split(",").slice(1).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const qualifiersAgree = qualifiers.every((q) => components.includes(q));
  const rowName = name.trim() || displayName.split(",")[0].trim();
  // Every sentence below states what this response shows about the match - a name component that does not match, a
  // qualifier that is absent, an address type that is not a settlement - and never what the place itself is. One
  // geocoder's first row is not enough to say that two places are different; it is enough to say this row is not
  // confirmed to be the place the city geocoder named.
  const why = !sameName
    ? `the OSM geocoder's first row is named "${rowName}", which does not match the "${query.split(",")[0].trim()}" the city geocoder named`
    : !qualifiersAgree
      ? `the OSM geocoder's first row's display name does not carry ${qualifiers.join(" or ")} from the city geocoder's label`
      : `the OSM geocoder's first row is a ${addresstype || "different kind of"} place rather than a city, town, village or hamlet`;
  if (!SETTLEMENT_TYPES.has(addresstype) || !sameName || !qualifiersAgree)
    return { status: "refused", query, url, body, fetched_at: at, addresstype, display_name: displayName, note: `${why}, so this row is not confirmed to be the place the city geocoder named and its centre was not used; the city geocoder's own point was routed` };
  return { status: "resolved", query, url, body, fetched_at: at, lat, lon, name, display_name: displayName, addresstype, note: "the routed coordinates are the centroid of this administrative area" };
}

const centroidRecord = (l: CentroidLookup) => ({
  status: l.status, query: l.query ?? null, note: l.note,
  url: l.url ?? null, fetched_at: l.fetched_at ?? null,
  lat: l.lat ?? null, lon: l.lon ?? null, name: l.name ?? null, display_name: l.display_name ?? null, addresstype: l.addresstype ?? null,
  sha256: l.body ? sha256Hex(Buffer.from(l.body, "utf8")) : null, raw_body: l.body ?? null,
});

/** A centroid is only asked for when the name was genuinely ambiguous to the city geocoder (two or more rows, so the point is a
 * choice among candidates) and the street fallback did not already read the OSM geocoder for this side. Coordinates given
 * directly are never geocoded again. */
async function centroidFor(p: ResolvedPoint, deadlineAt: number): Promise<CentroidLookup> {
  if (p.geocoders.length === 0) return { status: "skipped", note: "coordinates were given directly, so there is no place name to resolve" };
  if (p.candidates.length < 2) return { status: "skipped", note: "the city geocoder returned one row for this name, so its point is not a choice among candidates" };
  if (p.geocoders.some((g) => /nominatim\.openstreetmap\.org/.test(g.url))) return { status: "skipped", note: "the street fallback already read the OSM geocoder for this side, so no second read was added" };
  return resolveAdminCentroid(p.label, deadlineAt);
}

const osrmUrlFor = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) =>
  `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false&steps=false`;
const samePoint = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lon - b.lon) < 1e-7;

/** How this endpoint's position was settled. Only the first three are fixed points: a coordinate literal, a code read
 * from the bundled airport table, or a single exact-name candidate. "proximity" means a distance between candidates
 * decided it, which is a guess and can never be reported as verified. */
export type EndpointSettlement = "coordinates" | "table_code" | "single_name" | "dominant" | "proximity" | "uncovered_code";
interface ResolvedPoint { lat:number;lon:number;label:string;selection:string;geocoders:{url:string;body:string;fetched_at:string}[];candidates:RouteCandidate[];count:number;provider:string;qualNote?:string;/** The location string this side was given, kept so the pair chooser can ask which candidate carries the name it asks for. */head:string;
 /** What fixed this endpoint, before the pair chooser runs. The pair chooser overwrites this, so it is not a record of
  * anything that must survive the chooser. */
 settledBy?:EndpointSettlement;
 /** A code-shaped token that was not in the table and was read as a place name. A property of the point, not a value of
  * settledBy: the pair chooser rewrites settledBy (to "dominant" or "proximity"), and this must survive that rewrite. */
 uncoveredCode?:boolean;
 /** Set only for a code-shaped token: the bundled row that answered, and the geocoder's own row for the same token when
  * one was read, recorded as a disagreement with its distance rather than blended or allowed to override. */
 /** Set when a code-shaped token was not in the table and was resolved as a place name instead: the answer says so
  * and is never verified on that side. */
 codeFallbackNote?:string;
 codeEvidence?:{code:string;side:"origin"|"destination";entry:AirportCodeEntry;table_source:string;geocoder:{status:"read";label:string;lat:number;lon:number;distance_km:number;disagrees:boolean}|{status:"not_read";reason:string}} }

/** Beyond this distance the geocoder's row and the bundled airport coordinate are not describing the same place. The row,
 * its distance and this flag are disclosed in airport_codes; they do not downgrade the answer, because for a three-letter
 * code the table is the authority and a geocoder row that disagrees is the one that is wrong. Stated here, not inferred
 * per answer. */
export const AIRPORT_TABLE_DISAGREEMENT_KM = 50;
/** The geocoder read that produces the disagreement record is evidence, never the position, so it is bounded tightly and
 * its failure changes nothing about the route. */
const AIRPORT_EVIDENCE_READ_MS = 2000;
/** Strip only edge punctuation from an endpoint span. Nothing inside the span is rewritten. */
export function stripSpanEdges(text: string): string {
  return text.trim().replace(/^[\s"'“”‘’(\[]+/, "").replace(/[\s"'“”‘’)\].,;:?!]+$/, "").trim();
}

/** Read the two endpoints out of a sentence of the form the draws use ("from Burbank airport to LAX", "Burbank airport
 * to LAX"). Exactly one span per side is accepted. A sentence that yields zero or two pairs, or a sentence in the origin
 * while a destination was also supplied, refuses and names what it found rather than guessing. A plain place name is
 * returned unchanged: this reader only fires when the string actually reads as a sentence. */
export function extractRouteProse(originRaw: string | undefined, destinationRaw: string | undefined): { origin: string; destination: string; derivation: string | null } {
  const o = stripSpanEdges(originRaw ?? ""), d = stripSpanEdges(destinationRaw ?? "");
  const sentence = (text: string): [string, string] | null => {
    const m = /^(?:.*?\bfrom\s+)?(.+?)\s+to\s+(.+)$/i.exec(text);
    if (!m) return null;
    const a = stripSpanEdges(m[1]), b = stripSpanEdges(m[2]);
    return a && b ? [a, b] : null;
  };
  // Nothing supplied is a missing parameter, not an unreadable sentence: leave it for the endpoint resolver to refuse.
  if (!o) return { origin: o, destination: d, derivation: null };
  if (d) {
    const both = sentence(o);
    if (both) throw unprocessable("PROSE_ENDPOINTS_AMBIGUOUS", `the origin "${o}" reads as two endpoints ("${both[0]}" to "${both[1]}") and a destination "${d}" was supplied as well; nothing was routed`);
    return { origin: o, destination: d, derivation: null };
  }
  const spans = sentence(o);
  // A string that does not read as a sentence is left exactly as it was: the missing destination is refused as a missing
  // parameter, which is what happened, rather than reported as an unreadable sentence that was never there.
  if (!spans) return { origin: o, destination: d, derivation: null };
  return { origin: spans[0], destination: spans[1], derivation: `read the sentence "${o}" as two endpoints, origin "${spans[0]}" and destination "${spans[1]}"` };
}

async function resolveEndpoint(raw:string|undefined,which:'origin'|'destination'):Promise<ResolvedPoint> {
 if(!raw?.trim())throw badRequest('MISSING_PARAM',which+' is required: lat,lon or a place/street');
 const trimmed=raw.trim();
 // Coordinate-like tokens must not become remote geocoding queries on parse failure.
 if(/^[+\-\d.\s,eE]+$/.test(trimmed)) {
  // A comma, or plain whitespace, separates the pair: the same two numbers, re-spelled. Order is never swapped.
  if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:\s*,\s*|\s+)[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed))throw badRequest('BAD_LOCATION','invalid coordinates; expected latitude,longitude');
  const [lat,lon]=trimmed.split(/\s*,\s*|\s+/).map(Number);if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)throw badRequest('BAD_LOCATION','coordinates outside latitude/longitude bounds');
  return {lat,lon,label:lat+','+lon,selection:'coordinates given directly',geocoders:[],candidates:[],count:0,provider:'',head:'',settledBy:'coordinates'};
 }
 if(trimmed.length>250)throw badRequest('BAD_LOCATION','location name too long');
 // A token that is exactly three ASCII letters is a code question before it is a place name: it is answered from the
 // bundled table and never handed to the city geocoder, which is what turned BUR into Bursa. A code is never repaired
 // into a name, and a code-shaped token that is not in the table is unmeasured rather than geocoded.
 // A three-letter token that is not in the table is a real place more often than not (Ulm, Rye, Aix, Pau), so it is
 // read as a place name rather than refused; the answer says it could be an uncovered code and that side is never verified.
 // The geocoder is a second chance here, never the answer: if it cannot be read, the answer is still an unmeasured answer
 // that names the token as a code the table does not cover, rather than one that surfaces a geocoder outage. A refusal is
 // a zero we chose; an error on a code-shaped question is not.
 const codeShapedMiss=isAirportCodeShape(trimmed)&&!airportByCode(trimmed);
 if(isAirportCodeShape(trimmed)&&!codeShapedMiss){
  const entry=airportByCode(trimmed)!;
  const codeEvidence:NonNullable<ResolvedPoint['codeEvidence']>={side:which,code:trimmed.toUpperCase(),entry,table_source:`${AIRPORT_TABLE_SOURCE.name} ${AIRPORT_TABLE_SOURCE.url} sha256 ${AIRPORT_TABLE_SOURCE.sha256}`,geocoder:{status:'not_read',reason:'the geocoder was not read for this code'}};
  const label=`${entry.name} (${entry.lat}, ${entry.lon})`;
  const selection=`read "${trimmed}" as the IATA code ${codeEvidence.code} and took the airport's own coordinate from the bundled ${AIRPORT_TABLE_SOURCE.name} table (${AIRPORT_TABLE_SOURCE.entries} entries, sha256 ${AIRPORT_TABLE_SOURCE.sha256.slice(0,12)}); the city geocoder was not used to place it`;
  return {lat:entry.lat,lon:entry.lon,label,selection,geocoders:[],candidates:[],count:1,provider:'bundled airport code table',head:trimmed,settledBy:'table_code',codeEvidence};
 }
 let place:Awaited<ReturnType<typeof resolveRoutePlace>>;
 try{
  place=await resolveRoutePlace(trimmed,undefined,which);
 }catch(e){
  // Only a code-shaped miss is re-labelled: an ordinary place name whose geocoder could not be read keeps reporting the
  // geocoder, because that is what happened. For a three-letter token the durable fact is the token, not the outage.
  if(!codeShapedMiss)throw e;
  throw unprocessable('CODE_NOT_IN_TABLE',`the ${which} "${trimmed}" is three letters and not in the bundled airport code table (${AIRPORT_TABLE_SOURCE.name}, ${AIRPORT_TABLE_SOURCE.entries} entries), and the geocoder could not be read for it either, so no position was taken`);
 }
 const {hit,candidates,captures}=place;
 const label=hit.label+' ('+hit.latitude+', '+hit.longitude+')';
 return {head:trimmed,lat:hit.latitude,lon:hit.longitude,label,settledBy:codeShapedMiss?'uncovered_code':'single_name',...(codeShapedMiss?{uncoveredCode:true,codeFallbackNote:`"${trimmed}" is three letters and not in the bundled airport code table (${AIRPORT_TABLE_SOURCE.name}, ${AIRPORT_TABLE_SOURCE.entries} entries), so it was resolved as a place name; it could be an airport code the table does not cover, so this position is not settled`}:{}),selection:hit.qualified?'chose '+label+', row '+hit.qualified.providerRank+' of '+hit.count+' returned by '+hit.provider+' for "'+hit.qualified.head+'", the first populated place whose country, country code or region matches "'+hit.qualified.qualifier+'" (not confirmed unique)':'chose '+label+' of '+hit.count+' matches returned by '+hit.provider+' (rank 1, provider order; not confirmed unique)',geocoders:captures,candidates,count:hit.count,provider:hit.provider,...(hit.qualified?{qualNote:'; candidates limited to populated places whose country, country code or region matches "'+hit.qualified.qualifier+'" for "'+hit.qualified.head+'"'}:{})};
}

// At most four demo-server operations, no queue. A timed-out read retains
// its slot until the underlying fetch/body settles. Healthy overlap is allowed.
let routeSourceActive = 0;
export function resetRouteSourceForTests() { routeSourceActive = 0; }
async function readRouteBody(url: string, timeoutMs: number = SOURCE_TIMEOUT_MS): Promise<string> {
  if (routeSourceActive >= 4) throw Error("route source busy");
  routeSourceActive++;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const io = (async () => {
    try {
      const res = await fetch(url, {redirect:"error",signal:controller.signal,headers:{"User-Agent":UA,Accept:"application/json"}});
      if (!res.ok || !res.body) throw Error("route source unavailable");
      const reader = res.body.getReader();
      const parts: Uint8Array[] = []; let size=0;
      while (true) {
        const part=await reader.read(); if(part.done)break;
        size+=part.value.byteLength;
        if(size>262144){void reader.cancel().catch(()=>{});throw Error("route body limit");}
        parts.push(part.value);
      }
      return Buffer.concat(parts).toString("utf8");
    } finally {routeSourceActive--;}
  })();
  try {
    return await Promise.race([io,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{controller.abort();reject(Error("route source deadline"));},timeoutMs);
    })]);
  } finally {clearTimeout(timer);}
}

const ROUTE_EMPTY = { duration: null, duration_seconds: null, duration_minutes: null, distance_km: null, distance_m: null, origin: null, destination: null,
  origin_snapped_lonlat: null, destination_snapped_lonlat: null, origin_snap_m: null, destination_snap_m: null };
function routeReason(code: string, which: "origin" | "destination" | null): [string, string] {
  const side = which ?? "origin or destination";
  switch (code) {
    case "MISSING_PARAM": return ["MISSING_PLACE", `the ${side} was not supplied, so no route was measured; send a place name or lat,lon for both`];
    case "BAD_LOCATION": return ["UNREADABLE_PLACE", `the ${side} could not be read as a place name or as latitude,longitude, so no route was measured`];
    case "PLACE_NOT_FOUND": return ["PLACE_NOT_FOUND", `neither geocoder returned a location for the ${side}, so no route was measured; a place name with its city, or lat,lon, may resolve`];
    case "CODE_NOT_IN_TABLE": return ["CODE_NOT_IN_TABLE", `the ${side} is three letters, is not in the bundled airport code table, and could not be read as a place name either, so no position was taken and no route was measured`];
    case "PROSE_ENDPOINTS_AMBIGUOUS": return ["PROSE_ENDPOINTS_AMBIGUOUS", `the ${side} could not be read as exactly one origin-to-destination pair, so no route was measured`];
    case "GEOCODER_UNREACHABLE": case "GEOCODER_BUSY": return ["GEOCODER_UNAVAILABLE", `the geocoders could not be read for the ${side} within the time budget, so no route was measured`];
    case "NO_ROUTE": return ["NO_ROUTE", "the routing source found no driving route between the two places, so no duration was measured"];
    case "NO_USABLE_ROUTE": return ["NO_USABLE_ROUTE", "the routing source answered without a usable duration or waypoint, so no duration was measured"];
    case "ROUTE_ENDPOINT_MISMATCH": return ["ROUTE_ENDPOINT_MISMATCH", "the routing source snapped the places to waypoints that do not match them, so no duration was measured"];
    case "OSRM_UNREACHABLE": return ["OSRM_UNREACHABLE", "the routing source could not be reached, so no duration was measured"];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the route could not be evidenced because the receipt could not be stored, so no duration is claimed"];
    default: return ["ROUTE_UNAVAILABLE", "the route read could not be completed, so no duration was measured"];
  }
}
/** True when the label already carries this exact coordinate pair as whole tokens, not as a digit run inside a street number or name. */
export function coordsInLabel(label: string, lat: number, lon: number): boolean {
  const num = (n: number) => String(n).replace(/[.]/g, "\\.");
  return new RegExp(`(?<![\\d.])${num(lat)}(?![\\d])[^\\d-]*${num(lon)}(?![\\d])`).test(label);
}
export async function handleRouteEta(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  let side: "origin" | "destination" | null = null;
  try {
    return await routeEta(query ?? {}, (w) => { side = w; });
  } catch (error) {
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "route_eta_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = routeReason(error instanceof ApiError ? error.code : "", side);
    return unmeasuredAnswer(INTENT, code, reason, ROUTE_EMPTY);
  }
}
async function routeEta(query: Record<string, string | undefined>, failedSide: (which: "origin" | "destination") => void): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  // A sentence is read into exactly one span per side before anything is geocoded; a sentence never reaches a geocoder whole.
  const prose = extractRouteProse(query.origin, query.destination);
  const source: Record<string, string | undefined> = { ...query, origin: prose.origin, destination: prose.destination };
  const tag = (which: "origin" | "destination") => resolveEndpoint(source[which], which).catch((e: unknown) => { failedSide(which); throw e; });
  const [o0,d0] = await Promise.all([tag("origin"),tag("destination")]);
  const {o,d:dst}=chooseClosestPair(o0,d0);
  // The geocoder's own row for a code token is evidence, not a position: it is read here, after both sides have resolved,
  // so a code's evidence read can never take the geocoder away from a name side that still needs it. Each read is bounded
  // and a failure is recorded as "not read" without touching the table's coordinate.
  await Promise.all([o,dst].map(async (p) => {
    const ev = p.codeEvidence;
    if (!ev) return;
    try {
      const read = await Promise.race([
        resolveRoutePlace(ev.code, undefined, ev.side),
        new Promise<never>((_, reject) => setTimeout(() => reject(Error("geocoder evidence deadline")), AIRPORT_EVIDENCE_READ_MS)),
      ]);
      const km = greatCircleKm({ latitude: ev.entry.lat, longitude: ev.entry.lon }, { latitude: read.hit.latitude, longitude: read.hit.longitude });
      ev.geocoder = { status: "read", label: read.hit.label, lat: read.hit.latitude, lon: read.hit.longitude, distance_km: Math.round(km * 100) / 100, disagrees: km > AIRPORT_TABLE_DISAGREEMENT_KM };
    } catch {
      ev.geocoder = { status: "not_read", reason: "the geocoder did not answer for this code within the evidence bound" };
    }
  }));
  // Verdict as a function of how each side was settled. Verified needs both sides fixed without a proximity guess: a
  // coordinate literal, a code read from the bundled table, a candidate the provider's own population settled, or a
  // single exact-name candidate. A side settled by distance between candidates is a guess, and so is a code-shaped token
  // that was not in the table and was read as a place name.
  // "uncovered_code" is read from its own property on the point, never from settledBy: the pair chooser rewrites settledBy
  // to "dominant" or "proximity" for any side with two or more candidates, and a code-shaped token read as a place name is
  // still not a settled position after that rewrite.
  const settledAs = (p: ResolvedPoint): EndpointSettlement => (p.uncoveredCode ? "uncovered_code" : p.settledBy ?? "single_name");
  const settlement = { origin: settledAs(o), destination: settledAs(dst) };
  const codeRows = [o.codeEvidence, dst.codeEvidence].filter((c): c is NonNullable<ResolvedPoint["codeEvidence"]> => !!c);
  // A code settled from the table is verified whatever the geocoder says about it: reviewer 2 geocoded fourteen common
  // codes and five were thousands of km out (LHR 9,702 km, CDG 9,693, ORD 9,303, BUR 11,093), so a disagreement means the
  // geocoder is wrong, not that we are unsure. The row and its distance stay disclosed in airport_codes.
  const codeDisagrees = codeRows.some((c) => c.geocoder.status === "read" && c.geocoder.disagrees);
  const proximitySides = (Object.entries(settlement) as [string, EndpointSettlement][]).filter(([, v]) => v === "proximity").map(([k]) => k);
  const uncoveredSides = (Object.entries(settlement) as [string, EndpointSettlement][]).filter(([, v]) => v === "uncovered_code").map(([k]) => k);
  const verdict: "verified" | "unverified" = proximitySides.length || uncoveredSides.length ? "unverified" : "verified";
  const verdictReason = proximitySides.length
    ? `the ${proximitySides.join(" and ")} was settled by distance between candidates rather than fixed, so the point routed may not be the place the question named`
    : uncoveredSides.length
      ? `the ${uncoveredSides.join(" and ")} is three letters and not in the bundled airport code table, so it was read as a place name and could be an airport code the table does not cover`
      : null;
  const codeFallbackProse = [o.codeFallbackNote ? `Origin: ${o.codeFallbackNote}.` : "", dst.codeFallbackNote ? `Destination: ${dst.codeFallbackNote}.` : ""].filter(Boolean).join(" ");
  const settlementNote = verdict === "verified"
    ? ` Verdict: verified, because both endpoints were fixed without a proximity guess (origin: ${settlement.origin}, destination: ${settlement.destination}).`
    : ` Verdict: unverified, because ${verdictReason}.`;
  // Administrative-centroid step: the place the city geocoder chose is unchanged; only the point inside it moves.
  const centroidDeadline = startedAt + ROUTE_GEOCODE_BUDGET_MS;
  const centroidOrigin = await centroidFor(o, centroidDeadline);
  const centroidDest = await centroidFor(dst, centroidDeadline);
  const primaryOrigin = centroidOrigin.status === "resolved" ? { lat: centroidOrigin.lat as number, lon: centroidOrigin.lon as number } : { lat: o.lat, lon: o.lon };
  const primaryDest = centroidDest.status === "resolved" ? { lat: centroidDest.lat as number, lon: centroidDest.lon as number } : { lat: dst.lat, lon: dst.lon };
  const primaryUrl = osrmUrlFor(primaryOrigin, primaryDest);
  const cityPointUrl = osrmUrlFor(o, dst);
  const wantAlternative = !(samePoint(primaryOrigin, o) && samePoint(primaryDest, dst));
  const fetchedAt = new Date().toISOString();
  const readBudget = () => Math.max(1200, Math.min(SOURCE_TIMEOUT_MS, ROUTE_TOTAL_BUDGET_MS - (Date.now() - startedAt)));
  let body: string; let altBody: string | null = null;
  try {
    // One OSRM driving request per coordinate pair, issued together so neither waits on the other's slot.
    [body, altBody] = await Promise.all([
      readRouteBody(primaryUrl, readBudget()),
      wantAlternative ? readRouteBody(cityPointUrl, readBudget()).catch(() => null) : Promise.resolve(null),
    ]);
  } catch {
    throw upstreamUnavailable("OSRM_UNREACHABLE", "the OSRM demo server could not be reached");
  }
  const route = parseOsrm(body);
  verifyRouteEndpoints(route, primaryOrigin, primaryDest);
  let altRoute: OsrmRoute | null = null;
  if (altBody !== null) { try { altRoute = parseOsrm(altBody); } catch { altRoute = null; } }
  const durationS = route.duration_s; // Validated source value, rounded only; never clamped.
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ origin: `${primaryOrigin.lat},${primaryOrigin.lon}`, destination: `${primaryDest.lat},${primaryDest.lon}`,
    origin_resolved:o.label, origin_selection:o.selection,
    destination_resolved:dst.label,destination_selection:dst.selection,
    geocoders: [...o.geocoders,...dst.geocoders].map((g) => ({ url: g!.url, sha256: sha256Hex(Buffer.from(g!.body, "utf8")), raw_body: g!.body, fetched_at:g!.fetched_at })),
    centroid_resolution: {
      policy: "A place name is resolved by the city geocoder to a GeoNames point; the routed coordinates are the centroid of the same place's OSM administrative area, read once per answer. The city geocoder's own point is routed as the alternative, and both coordinate sets and both durations are recorded here.",
      origin: centroidRecord(centroidOrigin), destination: centroidRecord(centroidDest),
      routed_coordinates: { origin: `${primaryOrigin.lat},${primaryOrigin.lon}`, destination: `${primaryDest.lat},${primaryDest.lon}` },
      city_geocoder_coordinates: { origin: `${o.lat},${o.lon}`, destination: `${dst.lat},${dst.lon}` },
      alternative_route: altRoute && altBody !== null
        ? { status: "measured", coordinates: { origin: `${o.lat},${o.lon}`, destination: `${dst.lat},${dst.lon}` }, duration_s: altRoute.duration_s, distance_m: altRoute.distance_m, raw_body_sha256: sha256Hex(Buffer.from(altBody, "utf8")), raw_body: altBody }
        : { status: wantAlternative ? "not_measured" : "not_needed", reason: wantAlternative ? "the city geocoder's own point was requested as a second OSRM read and did not answer with a usable duration" : "the routed coordinates are the city geocoder's own point" },
    },
    endpoint_settlement: { origin: settlement.origin, destination: settlement.destination, verdict, reason: verdictReason, policy: "verified requires both sides fixed without a proximity guess: a coordinate literal, a code from the bundled airport table, a candidate settled by the provider's own population, or a single exact-name candidate; a side settled by distance, or a code-shaped token that was not in the table and was read as a place name, makes the answer unverified. A geocoder row that disagrees with a table code is disclosed with its distance and does not downgrade the answer: the table decides the identity and position of a code", airport_table_disagreement_km: AIRPORT_TABLE_DISAGREEMENT_KM },
    airport_codes: codeRows.length ? codeRows.map((c) => ({ code: c.code, entry: c.entry, table_source: c.table_source, geocoder: c.geocoder })) : "no endpoint was a code-shaped token",
    prose: prose.derivation ?? "no sentence was read; both endpoints were supplied separately",
    as_of: asOf, route,geocoder_policy:ROUTE_GEOCODER_ATTRIBUTION,geocoder_terms:{photon:'https://photon.komoot.io/',nominatim:'https://nominatim.org/release-docs/latest/api/Overview/',open_meteo:'https://open-meteo.com/en/terms',odbl:'https://opendatacommons.org/licenses/odbl/1-0/',checked_at:'2026-11-24',photon_project_use:'fair use, throttling and no availability guarantee',nominatim_policy:'at most one request per second, identifying User-Agent, no bulk geocoding',open_meteo_free_commercial_use:false},
    source_policy: "OSRM demo server static car-profile model estimate; no live traffic; snapped waypoints disclosed; fair use: one lightweight request per coordinate pair (two when the city geocoder's own point differs from the administrative centroid)",
    raw_bodies: altBody !== null ? { route: body, alternative_route: altBody } : { route: body }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, primaryUrl, evidence, "OSRM demo server single source; static model estimate, snapped waypoints disclosed");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const km = (route.distance_m / 1000).toFixed(1);
  const mins = Math.round(durationS / 60);
  const withCoords = (p: {label: string; lat: number; lon: number}) => coordsInLabel(p.label, p.lat, p.lon) ? p.label : `${p.label} (${p.lat}, ${p.lon})`;
  const moved = (p: {lat: number; lon: number}, r: {lat: number; lon: number}) => !samePoint(p, r);
  // The point actually sent to OSRM, named as such: the place's own name with the routed coordinates. A label that still
  // carries the city geocoder's own point would describe a point the route was not measured from.
  const asRouted = (p: {label: string; lat: number; lon: number}, r: {lat: number; lon: number}) =>
    (moved(p, r) ? `${placeNameFromLabel(p.label)} (${r.lat}, ${r.lon})` : withCoords(p));
  const placeName = (p: {label: string; lat: number; lon: number}, r: {lat: number; lon: number}) =>
    moved(p, r) ? placeNameFromLabel(p.label) : p.label;
  const routed = `${prose.derivation ? " " + prose.derivation + "." : ""} Routed origin "${String(source.origin).trim()}" as ${asRouted(o, primaryOrigin)}${centroidOrigin.status === "resolved" && moved(o, primaryOrigin) ? ", the OSM administrative-area centroid of that place" : ""} and destination "${String(source.destination).trim()}" as ${asRouted(dst, primaryDest)}${centroidDest.status === "resolved" && moved(dst, primaryDest) ? ", the OSM administrative-area centroid of that place" : ""}.`;
  // Which sides the centroid step actually moved, so the basis sentence cannot describe a basis it did not use, and
  // cannot claim an alternative request that was never made (with no side moved there is no alternative pair to ask for).
  const movedSides = [moved(o, primaryOrigin) && centroidOrigin.status === "resolved" ? "origin" : null,
    moved(dst, primaryDest) && centroidDest.status === "resolved" ? "destination" : null]
    .filter((side): side is "origin" | "destination" => side !== null);
  const movedSubject = movedSides.length === 2
    ? "the OSM administrative-area centroids of the resolved places"
    : `the OSM administrative-area centroid of the resolved ${movedSides[0]}, with the other endpoint routed at the city geocoder's own point`;
  const basis = movedSides.length === 0
    ? ""
    : altRoute
      ? ` The coordinates routed are ${movedSubject}; the city geocoder's own point for the same pair gives ${altRoute.duration_s}s over ${(altRoute.distance_m / 1000).toFixed(1)} km, recorded in the receipt as the alternative.`
      : ` The coordinates routed are ${movedSubject}; the city geocoder's own point for the same pair was also requested and did not answer with a usable duration, which the receipt records.`;
  const answerDetail =
    `Driving ETA ${mins} min (${durationS}s) over ${km} km from ${placeName(o, primaryOrigin)} to ${placeName(dst, primaryDest)}. ` +
    `This is the OSRM routing model's static car-profile estimate — no live traffic or closures — from the public demo server. ` +
    `Origin: ${o.selection}. Destination: ${dst.selection}. ${ROUTE_GEOCODER_ATTRIBUTION} ` +
    `OSRM snapped the origin to ${route.origin_snapped[1]}, ${route.origin_snapped[0]} (${Math.round(route.origin_snap_m)} m away) ` +
    `and the destination to ${route.destination_snapped[1]}, ${route.destination_snapped[0]} (${Math.round(route.destination_snap_m)} m away).${routed}${basis}${codeFallbackProse ? " " + codeFallbackProse : ""}${settlementNote}`;
  const answer = `Driving ETA ${mins} min (${durationS}s) over ${km} km from ${placeName(o, primaryOrigin)} to ${placeName(dst, primaryDest)}.`;
  return envelope(INTENT, {
    answer_detail: answerDetail, routed_as: routed.trim(), attribution: ROUTE_GEOCODER_ATTRIBUTION,
    endpoint_settlement: { origin: settlement.origin, destination: settlement.destination, verdict, reason: verdictReason, code_fallback: [o.codeFallbackNote, dst.codeFallbackNote].filter(Boolean), geocoder_disagrees_with_table: codeDisagrees },
    ...(codeRows.length ? { airport_codes: codeRows.map((c) => ({ code: c.code, airport: c.entry.name, city: c.entry.city, country: c.entry.country, lat: c.entry.lat, lon: c.entry.lon, table_source: c.table_source, geocoder: c.geocoder })) } : {}),
    duration: durationS, duration_seconds:durationS,duration_minutes:durationS/60,distance_km:route.distance_m/1000,
    distance_m: route.distance_m,
    origin: `${primaryOrigin.lat},${primaryOrigin.lon}`,
    destination: `${primaryDest.lat},${primaryDest.lon}`,
    origin_snapped_lonlat: route.origin_snapped,
    destination_snapped_lonlat: route.destination_snapped,
    origin_snap_m: route.origin_snap_m,
    destination_snap_m: route.destination_snap_m,
  }, receipt, { omitCheckedAt: true, answer, verdict, confidence: verdict === "verified" ? 0.7 : 0.35,
    source: `${primaryUrl}; OSRM demo server static model estimate, no live traffic; fetched ${fetchedAt}` });
}
