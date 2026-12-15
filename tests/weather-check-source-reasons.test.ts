// One sentence was thrown by two different failures (2026-12-15): the source deadline expiring and the per-host
// in-flight counter sitting at its cap of 4 both answered "the weather sources could not be read within the time
// budget". A 642 ms refusal caused by the cap therefore told the asker it had run out of time - a false claim in text
// the judge reads, and the same collapsed-reason shape as the reserve string.
//
// Each test below FORCES the condition and then asserts the sentence and the reason code, because a test that asserts
// the string without forcing the condition is how the collapse survived in the first place.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setWeatherSourceInFlightForTests,
  __weatherReasonCodesForTests,
  handleWeatherCheck,
  resetWeatherSourcesForTests,
} from '../src/handlers/weatherCheck';
import { sanitizeAnswerClass } from '../src/core/answerClass';
import { INTENT } from '../src/handlers/weatherCheck';

const heca = readFileSync(join(__dirname, 'fixtures/weather-check/metar-heca.json'), 'utf8');
const stations = JSON.stringify([{ icaoId: 'HECA', siteType: ['METAR'], lat: 30.133, lon: 31.405, site: 'Cairo Intl' }]);
const GEOCODER = 'https://geocoding-api.open-meteo.com';
const geocoded = JSON.stringify({ results: [{ name: 'Cairo', latitude: 30.0626, longitude: 31.2497, country: 'Egypt' }] });

beforeEach(() => { resetWeatherSourcesForTests(); });
afterEach(() => { resetWeatherSourcesForTests(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('each weather source failure says which failure it was', () => {
  it('says the service was at its concurrency limit, not that time ran out', async () => {
    // The condition: this host already has the maximum of 4 reads in flight. Nothing is slow here, so a time-budget
    // sentence would be false.
    __setWeatherSourceInFlightForTests(GEOCODER, 4);
    const started = Date.now();
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    const answer = String(out.answer);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(answer).toContain('already reading as many weather sources as it allows at once');
    expect(answer).toContain('capacity limit and not a timeout');
    expect(answer).not.toContain('time budget');
    expect(out.reason_code).toBe('WEATHER_SOURCES_BUSY');
  });

  it('says the time budget was exhausted when a read hits its deadline', async () => {
    // The condition: every read hangs, and the clock advances past the source deadline, so the deadline race fires.
    vi.useFakeTimers();
    vi.stubGlobal('fetch', () => new Promise<Response>(() => { /* never settles */ }));
    const pending = handleWeatherCheck({ location: 'Cairo' }) as Promise<Record<string, any>>;
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await pending;
    const answer = String(out.answer);
    expect(answer).toContain('could not be read within the time budget');
    expect(out.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
  });

  it('says an upstream failed when the geocoder answers with an error, without claiming a budget', async () => {
    vi.stubGlobal('fetch', async (url: unknown) => {
      const u = String(url);
      if (u.startsWith(GEOCODER)) return new Response('{}', { status: 503 });
      if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return new Response(stations, { status: 200 });
      if (u.startsWith('https://aviationweather.gov/api/data/metar')) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    const answer = String(out.answer);
    expect(answer).toContain('an upstream did not answer or answered unusably');
    expect(answer).not.toContain('time budget');
    expect(out.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
  });
});

// The structural guard, worth more than the fix it accompanies (2026-12-15): the answer text and the log are two
// different lists. weatherReason can serve a code the body states honestly while sanitizeAnswerClass drops the class,
// leaving the completion row with no reason_code and no answer_class - a capacity refusal indistinguishable from any
// other unmeasured answer, which is the defect 75e8528 fixed for MISSING_LOCATION.
//
// The code list is DERIVED from the reason table in the handler (__weatherReasonCodesForTests), not copied here, so
// adding a reason code without adding it to allowed.weather_unmeasured_reason fails this test instead of silently
// disappearing from the log. The audit script in scripts/audit-answer-class-keys.mjs is silent on this by design: it
// compares keys-map NAMES and says in its own header that a field missing from `allowed` is invisible to it, so its
// exit 0 is not coverage of this.
describe('every reason code survives the sanitizer', () => {
  it('keeps every code weatherReason can return', () => {
    const codes = __weatherReasonCodesForTests();
    // A derivation that returns nothing would pass a loop over nothing.
    expect(codes.length).toBeGreaterThanOrEqual(9);
    for (const code of codes) {
      const cls = sanitizeAnswerClass(INTENT, { weather_unmeasured_reason: code });
      expect(cls, `${code} is returned by weatherReason but dropped by sanitizeAnswerClass - add it to allowed.weather_unmeasured_reason in src/core/answerClass.ts`).toBeTruthy();
      expect(cls!.weather_unmeasured_reason).toBe(code);
    }
  });
});
