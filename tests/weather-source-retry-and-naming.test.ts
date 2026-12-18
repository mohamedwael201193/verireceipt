// WEATHER_CHECK_TEMPERATURE: one retry before an unverified answer, and a completion line that names the source.
// Live evidence (2026-12-18): epoch 222's ask answered WEATHER_SOURCES_UNAVAILABLE in 693.6 ms with no receipt - an
// absence, not a wrong answer - and the reason code stood for four different causes with nothing in the line saying
// which source failed or how. These tests pin both halves.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerDiagnostics } from '../src/core/answerClass';
import { handleWeatherCheck, INTENT } from '../src/handlers/weatherCheck';

afterEach(() => { vi.unstubAllGlobals(); });

function statusStub(plan: number[]): { fetchImpl: ReturnType<typeof vi.fn>; urls: string[] } {
  const urls: string[] = [];
  let i = 0;
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    urls.push(String(url));
    const status = plan[Math.min(i, plan.length - 1)];
    i += 1;
    return new Response('source body', { status });
  });
  vi.stubGlobal('fetch', fetchImpl);
  return { fetchImpl, urls };
}

async function call(location: string): Promise<Record<string, unknown>> {
  return (await handleWeatherCheck({ location })) as Record<string, unknown>;
}

describe('one retry before an unverified answer', () => {
  it('a 5xx on the first read is retried once, and the line records that it was', async () => {
    // First read fails with a 5xx, everything after that is a 429 (not retryable), so exactly two reads happen.
    const { fetchImpl } = statusStub([503, 429]);
    const out = await call('Longreach, Queensland, Australia');
    expect(out.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
    const diag = answerDiagnostics(INTENT, out);
    expect(diag.answerClass?.weather_retry_used).toBe(true);
    // The first failure is the one recorded: a 5xx on the geocoder, not the 429 the retry met.
    expect(diag.answerClass?.weather_failure).toBe('http_5xx');
    expect(diag.answerClass?.weather_source).toBe('geocoder');
    expect(fetchImpl.mock.calls.length).toBe(2);
  });

  it('a 429 is not retried: a rate limit is a refusal, and a second immediate call makes it worse', async () => {
    const { fetchImpl } = statusStub([429]);
    const out = await call('Longreach, Queensland, Australia');
    expect(out.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
    const diag = answerDiagnostics(INTENT, out);
    expect(diag.answerClass?.weather_failure).toBe('http_429');
    expect(diag.answerClass?.weather_retry_used).toBeUndefined();
    expect(fetchImpl.mock.calls.length).toBe(1);
  });
});

describe('the unmeasured answer names the source that failed', () => {
  it('a METAR outage is named as metar, not as "the weather sources"', async () => {
    // Geocode and stationinfo answer plausibly enough to reach the feed; the feed itself is down.
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (/geocoding/i.test(u)) {
        return new Response(JSON.stringify({ results: [{ name: 'Longreach', latitude: -23.44, longitude: 144.25, country: 'Australia', admin1: 'Queensland' }] }), { status: 200 });
      }
      if (/stationinfo/i.test(u)) {
        return new Response(JSON.stringify([{ icaoId: 'YLRE', lat: -23.43, lon: 144.28, siteType: ['METAR'] }]), { status: 200 });
      }
      return new Response('down', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const out = await call('Longreach, Queensland, Australia');
    const diag = answerDiagnostics(INTENT, out);
    if (out.reason_code === 'WEATHER_SOURCES_UNAVAILABLE') {
      expect(diag.answerClass?.weather_source).toBe('metar');
      expect(diag.answerClass?.weather_failure).toBe('http_5xx');
    } else {
      // Any other honest answer still has to name a source when one failed, or name none at all.
      expect(diag.answerClass?.weather_source ?? 'none').toBe('none');
    }
  });

  it('an answer that measured nothing carries the class; a measured one is untouched by it', async () => {
    statusStub([503]);
    const out = await call('Longreach, Queensland, Australia');
    expect(out.verdict).toBe('unverified');
    const diag = answerDiagnostics(INTENT, out);
    expect(diag.answerClass).toBeDefined();
    expect(['metar', 'geocoder', 'stationinfo', 'upstream']).toContain(String(diag.answerClass?.weather_source));
    expect(out).not.toHaveProperty('weather_source');
    expect(out).not.toHaveProperty('weather_failure');
  });
});

describe('a body that answered and would not parse still names its source', () => {
  it('a truncated geocoder body is named as a geocoder parse failure, and is not retried', async () => {
    // A 200 whose body is not JSON: the fetch succeeded, the parse did not. 'parse' is deliberately NOT in the retry
    // list (the parse happens in the caller, outside the retry decision), so the read happens once and the class
    // carries the source that answered unusably.
    const fetchImpl = vi.fn(async () => new Response('{"results": [', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);
    const out = await call('Longreach, Queensland, Australia');
    expect(out.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
    const diag = answerDiagnostics(INTENT, out);
    expect(diag.answerClass?.weather_source).toBe('geocoder');
    expect(diag.answerClass?.weather_failure).toBe('parse');
    expect(fetchImpl.mock.calls.length).toBe(1);
  });
});

describe('weather_sources_tried counts sources, not reads', () => {
  it('one source read twice reports one source tried', async () => {
    statusStub([503, 429]);
    const out = await call('Longreach, Queensland, Australia');
    const diag = answerDiagnostics(INTENT, out);
    expect(diag.answerClass?.weather_retry_used).toBe(true);
    expect(diag.answerClass?.weather_sources_tried).toBe(1);
  });
});
