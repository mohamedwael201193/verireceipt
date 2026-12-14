import { afterEach, describe, expect, it, vi } from 'vitest';
import { dominantCondition, placeLabel, reversePlaceName, __resetReverseGeocoderForTests } from '../src/handlers/weatherForecast';

afterEach(() => { vi.unstubAllGlobals(); __resetReverseGeocoderForTests(); vi.useRealTimers(); });

describe('the window condition is the modal sky state with precipitation as a qualifier', () => {
  it('names the fog as a qualifier, not as the headline, on four clear hours and one fog hour', () => {
    const pick = dominantCondition([0, 0, 0, 0, 1, 45]);
    expect(pick.label).toBe('clear sky, with fog at times');
    expect(pick.code).toBe(0);
    expect(pick.hours).toBe(4);
    expect(pick.qualifier).toMatchObject({ code: 45, label: 'fog', hours: 1 });
    expect(pick.byCode).toEqual({ '0': 4, '1': 1, '45': 1 });
  });

  it('does not let one drizzle hour outvote twenty-one overcast hours', () => {
    const pick = dominantCondition([1, ...Array(21).fill(3), 51, 53]);
    expect(pick.label).toBe('overcast, with light drizzle at times');
    expect(pick.code).toBe(3);
    expect(pick.hours).toBe(21);
  });

  it('does not let one snow hour outvote twenty overcast hours', () => {
    const pick = dominantCondition([...Array(20).fill(3), 71]);
    expect(pick.label).toBe('overcast, with slight snow at times');
  });

  it('publishes the sky state alone when no precipitation hour appears', () => {
    const pick = dominantCondition([...Array(22).fill(0), 1, 3]);
    expect(pick.label).toBe('clear sky');
    expect(pick.qualifier).toBeNull();
  });

  it('names the most significant qualifier when several appear', () => {
    const pick = dominantCondition([...Array(6).fill(3), 51, 95]);
    expect(pick.label).toBe('overcast, with thunderstorm at times');
    expect(pick.qualifier).toMatchObject({ code: 95 });
  });

  it('falls back to the most significant class when every hour is precipitation', () => {
    const pick = dominantCondition([61, 61, 95]);
    expect(pick.code).toBe(61);
    expect(pick.qualifier).toBeNull();
  });
});

describe('a place name never repeats a component', () => {
  it('drops a region that repeats the city', () => {
    expect(placeLabel(['Istanbul', 'Istanbul', 'Türkiye'])).toBe('Istanbul, Türkiye');
  });

  it('drops a component contained in one already named', () => {
    expect(placeLabel(['New York', 'New York', 'United States'])).toBe('New York, United States');
  });

  it('keeps distinct components in order', () => {
    expect(placeLabel(['Kerman', 'California', 'United States'])).toBe('Kerman, California, United States');
  });

  it('returns null when nothing usable was given', () => {
    expect(placeLabel([null, '  ', undefined])).toBeNull();
  });
});

describe('reverse geocoding a coordinate input', () => {
  const nominatim = (body: unknown, status = 200) => vi.fn(async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('names the place from the provider and dedupes its own repeats', async () => {
    vi.stubGlobal('fetch', nominatim({ name: 'Kerman', address: { county: 'Kings County', state: 'California', country: 'United States' } }));
    await expect(reversePlaceName(36.7236, -120.0599)).resolves.toBe('Kings County, California, United States');
  });

  it('answers null rather than waiting when the one-per-second budget is spent', async () => {
    const f = nominatim({ address: { city: 'Kerman', state: 'California', country: 'United States' } });
    vi.stubGlobal('fetch', f);
    await expect(reversePlaceName(36.72, -120.06)).resolves.toBe('Kerman, California, United States');
    await expect(reversePlaceName(51.5074, -0.1278)).resolves.toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('answers null when the provider fails, and does not claim the place does not exist', async () => {
    vi.stubGlobal('fetch', nominatim({}, 500));
    await expect(reversePlaceName(-33.8688, 151.2093)).resolves.toBeNull();
  });

  it('answers null when the request throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    await expect(reversePlaceName(40.7128, -74.006)).resolves.toBeNull();
  });
});
