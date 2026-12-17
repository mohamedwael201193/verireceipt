import {openMeteoArchive,openMeteoForecastDay} from './openMeteoArchive';
import {openMeteoArchiveWithFallback} from './nasaPowerArchive';
// WIRED measured-weather configuration (expansion slice, 2026-11-23).
//
// Enables the measured-weather handlers with reviewed station bindings
// and NOAA source terms. Current observations remain measured-station only.
// Past-day queries are read from the Open-Meteo archive best-match series. A location with no
// reviewed NOAA binding is geocoded by Open-Meteo (unique populated place only) and served from the Open-Meteo archive alone.
// No field-level blending or station-measurement claim for reanalysis; exact location
// spellings only, no fuzzy city/station resolution; a location with no
// reviewed binding fails closed.
//
// Station provenance (verified 2026-11-23 against
// https://www.ncei.noaa.gov/pub/data/ghcn/daily/ghcnd-stations.txt):
//   London      EGLL  <-> UKM00003772 HEATHROW     (WMO 03772, same site)
//   New York    KJFK  <-> USW00094789 NY JFK INTL AP (WMO 74486, same site)
//   Dubai       OMDB  <-> AEM00041194 DUBAI INTL   (WMO 41194, same site)
//   Frankfurt   EDDF  <-> GMW00035032 RHEIN MAIN   (WMO 10637, same site)
//   Cairo       HECA  <-> EGE00147727 CAIRO ABBASSIA
// GHCN has no Cairo International Airport station; the nearest listed
// Cairo city station is Abbassia (30.08, 31.29), roughly 12 km from the
// airport (30.12, 31.41). The current leg therefore observes at HECA and
// the past leg at Abbassia, and both the binding scope and the per-answer
// station disclosure say so. Nothing averages the two.
//
// Terms posture: both legs are US government (NOAA) public-domain
// observation services. The 2026-11-23 source ledger records lawful
// public-domain use with attribution/nonendorsement and third-party-data
// caveats, so commercialUse/redistribution are true here - unlike the
// finance sources, no owner terms-risk acceptance is needed or claimed.

import type { SourceApproval } from '../core/observedSources';
import { createWeatherObservationHandlers, type WeatherRefusalClass } from './weatherSources';
import { refusalParamClass } from '../core/refusalClass';
import { noaaWeatherSources, type WeatherStationBinding } from './noaaWeatherSources';
import { ghcnStationDay, ghcnStationList } from './ghcnDaily';
import { coordinatePoint } from './openMeteoArchive';

/** Built at call time in this module, so the refusal-class module never has to import this one back. */
const weatherHistoryClass: WeatherRefusalClass = query => refusalParamClass('/v1/weather-history', 'INVALID_DATE', query) ?? undefined;

export const NOAA_METAR_APPROVAL: SourceApproval = {
    termsUrl: 'https://www.weather.gov/disclaimer',
    checkedAt: '2026-11-23',
    commercialUse: true,
    redistribution: true,
};
export const NOAA_NCEI_APPROVAL: SourceApproval = {
    termsUrl: 'https://www.noaa.gov/disclaimer',
    checkedAt: '2026-11-23',
    commercialUse: true,
    redistribution: true,
};

const GHCN_STATIONS_METADATA = 'https://www.ncei.noaa.gov/pub/data/ghcn/daily/ghcnd-stations.txt';
/** Reviewed station bindings. `location` is the exact accepted spelling;
 * each answer discloses the actual observing station. */
export const WEATHER_STATION_BINDINGS: readonly WeatherStationBinding[] = [
    { location: 'Cairo', icao: 'HECA', ghcn: 'EGE00147727', metadataUrl: GHCN_STATIONS_METADATA, scope: 'Current: HECA Cairo International Airport METAR. Past: GHCN Cairo Abbassia station EGE00147727, about 12 km from the airport; no GHCN airport station exists for Cairo.' },
    { location: 'London', icao: 'EGLL', ghcn: 'UKM00003772', metadataUrl: GHCN_STATIONS_METADATA, scope: 'Heathrow airport station for both current (EGLL METAR) and past (GHCN UKM00003772, WMO 03772).' },
    { location: 'New York JFK', icao: 'KJFK', ghcn: 'USW00094789', metadataUrl: GHCN_STATIONS_METADATA, scope: 'JFK airport station for both current (KJFK METAR) and past (GHCN USW00094789, WMO 74486). Label is New York JFK, not the whole New York area.' },
    { location: 'Dubai', icao: 'OMDB', ghcn: 'AEM00041194', metadataUrl: GHCN_STATIONS_METADATA, scope: 'Dubai International airport station for both current (OMDB METAR) and past (GHCN AEM00041194, WMO 41194).' },
    { location: 'Frankfurt', icao: 'EDDF', ghcn: 'GMW00035032', metadataUrl: GHCN_STATIONS_METADATA, scope: 'Frankfurt Rhein-Main airport station for both current (EDDF METAR) and past (GHCN GMW00035032, WMO 10637).' },
];

// Archive-only bindings: current /v1/weather coverage is deliberately unchanged.
// IDs/names/coordinates verified against NOAA GHCN station metadata and matching
// AviationWeather station records; actual complete daily observations captured.
export const PAST_WEATHER_BINDINGS: readonly WeatherStationBinding[] = [
    ...WEATHER_STATION_BINDINGS,
    {location:'New York',icao:'KNYC',ghcn:'USW00094728',metadataUrl:GHCN_STATIONS_METADATA,scope:'New York Central Park station, not JFK or every point in the New York area.'},
    {location:'New York City',icao:'KNYC',ghcn:'USW00094728',metadataUrl:GHCN_STATIONS_METADATA,scope:'New York Central Park station, not JFK or every point in the New York area.'},
    {location:'Los Angeles',icao:'KLAX',ghcn:'USW00023174',metadataUrl:GHCN_STATIONS_METADATA,scope:'Los Angeles International Airport station, not every point in Los Angeles.'},
    {location:'Chicago',icao:'KORD',ghcn:'USW00094846',metadataUrl:GHCN_STATIONS_METADATA,scope:"Chicago O'Hare International Airport station, not every point in Chicago."},
    {location:'Sydney',icao:'YSSY',ghcn:'ASN00066037',metadataUrl:GHCN_STATIONS_METADATA,scope:'Sydney Airport station, not every point in Sydney.'},
];

export interface WiredWeatherHandlers {
    current: (q: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
    past: (q: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
    currentSourceNames: readonly string[];
    pastSourceNames: readonly string[];
}

/** Current NOAA METAR; past NOAA daily archive with the Open-Meteo archive as the single past source. */
export function createWiredWeatherHandlers(options:{archiveFallback?:boolean,boundNoaaFirst?:boolean,stationRung?:boolean}={}): WiredWeatherHandlers {
    const noaa = noaaWeatherSources(WEATHER_STATION_BINDINGS, { current: NOAA_METAR_APPROVAL, past: NOAA_NCEI_APPROVAL });
    const archive = noaaWeatherSources(PAST_WEATHER_BINDINGS, { current: NOAA_METAR_APPROVAL, past: NOAA_NCEI_APPROVAL });
    // The station rung leads both past lists: a measured station record for the day is what the ask is about, and the
    // grid rung follows as the disclosed fallback. stationRung:false is the rollback that restores the grid-only order.
    const station = options.stationRung===false ? [] : [ghcnStationDay];
    // What the answer builder needs to describe the rung honestly: whether the index is loaded (an unloaded index may not
    // be reported as a radius search that found nothing), and whether this input is a coordinate point (a coordinate ask
    // is answered by the grid at that point, not by a station some kilometres away).
    const stationContext = {
        ...(station.length ? { station: { source: ghcnStationDay, indexLoaded: () => ghcnStationList() !== null } } : {}),
        isCoordinatePoint: (l: string) => coordinatePoint(l) !== undefined,
    };
    const handlers = createWeatherObservationHandlers({ current: [noaa.current], past: options.archiveFallback===false?[...station,archive.past]:[...station,archive.past,openMeteoArchiveWithFallback], forecastDay: [openMeteoForecastDay], ...stationContext }, weatherHistoryClass);
    // Locations without a reviewed NOAA binding: a single source, Open-Meteo archive at a geocoded point, never blended.
    const bound = new Set(PAST_WEATHER_BINDINGS.map(b => b.location.toLowerCase()));
    const unbound = createWeatherObservationHandlers({ current: [], past: [...station,openMeteoArchiveWithFallback], forecastDay: [openMeteoForecastDay], ...stationContext }, weatherHistoryClass);
    return {
        current: handlers.current,
        // WEATHER_FORECAST_VERIFY reads the Open-Meteo archive at the geocoded point for every place, including the
        // reviewed NOAA-bound names: the leading miners serve that series, and a station value for the same
        // day differs from it. The answer, source line and receipt name the Open-Meteo archive, never a NOAA station.
        // boundNoaaFirst restores the earlier NOAA-station-first order for the reviewed names (tests and rollback only).
        past: (q) => options.archiveFallback===false || (options.boundNoaaFirst===true && bound.has((q.location?.trim() ?? '').toLowerCase())) ? handlers.past(q) : unbound.past(q),
        currentSourceNames: [noaa.current.name],
        pastSourceNames: [...station.map(s=>s.name), ...(options.archiveFallback===false?[archive.past.name]:[archive.past.name,openMeteoArchive.name])],
    };
}
