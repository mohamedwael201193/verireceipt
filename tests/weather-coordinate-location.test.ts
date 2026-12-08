// A caller who names a point by coordinates is naming a place. Until now the unbound archive path
// geocoded every location string, so "36.7236,-120.0599" failed as a place name and the intent
// refused with a 502, which scores nothing. These tests assert the served answer, not the path.
import { readFileSync } from 'node:fs';
import { it, expect, vi, afterEach } from 'vitest';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => { }) }));
import { saveReceipt } from '../src/core/storage';
import { createWiredWeatherHandlers } from '../src/handlers/weatherWired';
import { coordinatePoint } from '../src/handlers/openMeteoArchive';
import { resetArchiveCacheForTests } from '../src/handlers/nasaPowerArchive';
const raw = readFileSync('tests/fixtures/weather-archive/cairo-era5.json', 'utf8');
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetArchiveCacheForTests(); });
/** Archive-only stub at one point; the geocoder is never answered, so a geocode attempt fails loudly. */
function archiveAt(lat: number, lon: number, edit?: (d: any) => void) {
    const f = vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes('geocoding-api')) return new Response(JSON.stringify({ results: [] }));
        const d = JSON.parse(raw); d.latitude = lat; d.longitude = lon; d.daily.time[0] = '2026-12-04'; edit?.(d);
        return new Response(JSON.stringify(d));
    });
    vi.stubGlobal('fetch', f);
    return f;
}
it('a coordinate location is read at that point instead of refusing', async () => {
    const f = archiveAt(36.72, -120.06);
    const out: any = await createWiredWeatherHandlers().past({ location: '36.7236,-120.0599', date: '2026-12-04' });
    expect(out.verdict).toBe('verified');
    expect(out.source_method).toBe('open_meteo_archive_default');
    expect(out.temp_max_c).toBe(29.4);
    expect(out.grid_latitude).toBeCloseTo(36.72, 2);
    expect(out.grid_longitude).toBeCloseTo(-120.06, 2);
    expect(String(out.answer)).toContain('36.7236,-120.0599, 2026-12-04: high ');
    expect(String(out.answer)).toContain('Source: Open-Meteo archive best-match series');
    expect(String(out.answer)).toContain('a grid estimate at grid point 36.72,-120.06');
    expect(String(out.answer)).toContain('not a measured station record');
    expect(String(out.answer)).toContain('for the place-local calendar day');
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).not.toContain('geocoding-api');
    expect(String(f.mock.calls[0][0])).toContain('latitude=36.7236');
    expect(String(f.mock.calls[0][0])).toContain('longitude=-120.0599');
    expect(saveReceipt).toHaveBeenCalledTimes(1);
});
it('the evidence says the point was read directly, with no geocoder and no place-name match', async () => {
    archiveAt(36.72, -120.06);
    await createWiredWeatherHandlers().past({ location: '36.7236,-120.0599', date: '2026-12-04' });
    const evidence = JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1] as string);
    const body = JSON.parse(evidence.raw_body);
    expect(body.requested_coordinates).toEqual({ latitude: 36.7236, longitude: -120.0599 });
    expect(String(body.location_binding)).toBe('caller-supplied coordinates read directly; no geocoder, no place-name match, not rounded to a named place');
    expect(body.geocoder_url).toBeUndefined();
    expect(body.geocoder_pick).toBeUndefined();
});
it.each(['91,0', '36.7,200', '-90.5,-120', '36.7', 'abc,def', '36.7,-120.06,4'])('"%s" is not a point and is never silently clamped to one', async (location) => {
    const f = archiveAt(36.72, -120.06);
    // Not a point, so it is treated as a place name: no place matches it, and the answer says so rather than
    // clamping the numbers to a nearby point or measuring a grid cell nobody asked for.
    const out: any = await createWiredWeatherHandlers().past({ location, date: '2026-12-04' });
    expect(out).toMatchObject({ data_status: 'location_unresolved', reason_code: 'LOCATION_UNRESOLVED', temp_max_c: null, temp_min_c: null });
    expect(String(out.answer)).toContain('could not be bound to one place');
    expect(String(f.mock.calls[0][0])).toContain('geocoding-api');
    expect(f.mock.calls.map(c => String(c[0])).some(u => u.includes('archive-api'))).toBe(false);
    expect(saveReceipt).not.toHaveBeenCalled();
});
it('coordinatePoint accepts in-range pairs with optional spaces and rejects everything else', () => {
    expect(coordinatePoint('36.7236,-120.0599')).toEqual({ latitude: 36.7236, longitude: -120.0599 });
    expect(coordinatePoint(' -33.9 , 151.2 ')).toEqual({ latitude: -33.9, longitude: 151.2 });
    expect(coordinatePoint('0,0')).toEqual({ latitude: 0, longitude: 0 });
    for (const bad of ['91,0', '0,181', '36.7', 'a,b', '36.7,-120.06,4', '', '36.7;−120.06']) expect(coordinatePoint(bad)).toBeUndefined();
});
it('a coordinate with no archive record says which reading was taken', async () => {
    archiveAt(36.72, -120.06, d => { d.daily.temperature_2m_max = [null]; d.daily.temperature_2m_min = [null]; d.daily.precipitation_sum = [null]; });
    const out: any = await createWiredWeatherHandlers().past({ location: '36.7236,-120.0599', date: '2026-12-04' });
    expect(out.verdict).toBe('no_data');
    expect(out.temp_max_c).toBeNull();
    expect(String(out.answer)).toContain('the Open-Meteo archive returned no record for the grid point at the coordinates you sent');
    expect(String(out.answer)).not.toContain('geocoded');
});
it('a reviewed city binding still reads without a geocoder', async () => {
    const f = vi.fn(async (u: unknown) => String(u).includes('ncei') ? new Response('[]') : new Response(raw));
    vi.stubGlobal('fetch', f);
    const out: any = await createWiredWeatherHandlers().past({ location: 'Cairo', date: '2026-11-01' });
    expect(out.verdict).toBe('verified');
    expect(f.mock.calls.map(c => String(c[0])).some(u => u.includes('geocoding-api'))).toBe(false);
    const evidence = JSON.parse(vi.mocked(saveReceipt).mock.calls[0][1] as string);
    expect(String(JSON.parse(evidence.raw_body).location_binding)).toBe('reviewed station or city binding; no geocoding');
});
