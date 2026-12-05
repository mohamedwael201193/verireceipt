// Fetch-layer assertions for the SEC EDGAR read.
//
// The handler answers a failed read with a limitation envelope, so the refusal
// facts a caller needs are pinned one layer below the answer, where they are
// produced: the 429 keeps its bounded Retry-After hint (the honouring itself),
// and the source's own header value is never stored or echoed back.

import { describe, it, expect } from 'vitest';
import { ApiError } from '../src/core/errors';
import { fetchEdgarJsonText } from '../src/handlers/filings';

const UA = 'verireceipt tests contact@example.com';
const URL_SUBMISSIONS = 'https://data.sec.gov/submissions/CIK0000320193.json';
const timeouts = () => ({ perRequestMs: 5_000, deadline: Date.now() + 30_000 });

function stubFetch(status: number, body: string | null, headers: Record<string, string> = {}): typeof fetch {
  return (async () => new Response(body, { status, headers })) as unknown as typeof fetch;
}

function throwFetch(): typeof fetch {
  return (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
}

describe('SEC EDGAR fetch layer: a 429 keeps its Retry-After hint', () => {
  it('429 -> 502 SEC_UNAVAILABLE with retry_after_sec 60, and the source header value is not echoed', async () => {
    const err = await fetchEdgarJsonText(
      URL_SUBMISSIONS,
      UA,
      stubFetch(429, '{"error":"rate limited"}', { 'Retry-After': '37' }),
      'AAPL',
      true,
      timeouts(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).code).toBe('SEC_UNAVAILABLE');
    // The honouring itself: a bounded wait survives on the refusal.
    expect((err as ApiError).retryAfterSec).toBe(60);
    // The source's own value is reduced to that bucket, never carried through.
    expect(String((err as ApiError).message)).not.toContain('37');
    // The status class the answer names later comes from this message.
    expect(String((err as ApiError).message)).toContain('HTTP 429');
  });

  it('500 -> 502 SEC_UNAVAILABLE naming the status, with no Retry-After hint invented', async () => {
    const err = await fetchEdgarJsonText(URL_SUBMISSIONS, UA, stubFetch(500, 'oops'), 'AAPL', true, timeouts()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('SEC_UNAVAILABLE');
    expect(String((err as ApiError).message)).toContain('HTTP 500');
    expect((err as ApiError).retryAfterSec).toBeUndefined();
  });

  it('a transport failure -> 502 SEC_UNAVAILABLE saying the fetch failed, no status claimed', async () => {
    const err = await fetchEdgarJsonText(URL_SUBMISSIONS, UA, throwFetch(), 'AAPL', true, timeouts()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('SEC_UNAVAILABLE');
    expect(String((err as ApiError).message)).toContain('fetch failed');
    expect(String((err as ApiError).message)).not.toMatch(/HTTP \d{3}/);
  });

  it('404 on the submissions document is 422 ENTITY_NOT_FOUND, not a 502', async () => {
    const err = await fetchEdgarJsonText(URL_SUBMISSIONS, UA, stubFetch(404, ''), 'AAPL', true, timeouts()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(422);
    expect((err as ApiError).code).toBe('ENTITY_NOT_FOUND');
  });
});
