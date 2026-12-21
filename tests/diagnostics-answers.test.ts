// THE ANSWER-BODY READ (2026-12-19): the capture writer has recorded what we said since 15 Dec and nothing could read
// it, so a moving score could not be explained. This route returns one intent's captures - and it must be invisible
// unless the service was booted with its key, because it returns question text and answer text on a public host.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync('/tmp/diagnostics-answers-');
process.env.SQLITE_PATH = join(scratch, 'diag.sqlite');
delete process.env.DATABASE_URL;

import { buildServer } from '../src/server';
import { closeStorage, initStorage, saveAnswerCapture } from '../src/core/storage';

const KEY = 'test-diagnostics-key-not-a-real-secret';
const row = (intent: string, servedAt: string, answer: string) => ({
  capture_id: `cap-${intent}-${servedAt}`,
  intent,
  params_json: JSON.stringify({ protocol: 'aave-v3' }),
  params_truncated: 0,
  answer_field: 'answer',
  answer_text: answer,
  answer_truncated: 0,
  answer_class_json: JSON.stringify({ outcome: 'yes', source: 'defillama' }),
  receipt_id: 'rcpt_TEST',
  receipt_state: 'written',
  verdict: 'verified',
  measured: 1,
  served_at: servedAt,
});

beforeEach(async () => { await initStorage(); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { await closeStorage(); rmSync(scratch, { recursive: true, force: true }); });

describe('the route does not exist unless the service was booted with a key', () => {
  it('answers 404 when the key variable is unset - not 401, not 200 with nothing', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', '');
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('answers 404 to a wrong key and to no key at all, with the same body', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const app = buildServer();
    const wrong = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': 'nope' } });
    const none = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL' });
    expect(wrong.statusCode).toBe(404);
    expect(none.statusCode).toBe(404);
    expect(wrong.body).toBe(none.body);
    await app.close();
  });
});

describe('with the key, it returns one intent’s captures and the table facts beside them', () => {
  it('returns the rows newest first, the total row count and the oldest served_at', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    await saveAnswerCapture(row('TVL_LOOKUP_GENERAL', '2026-12-19T10:00:00.000Z', 'first answer'));
    await saveAnswerCapture(row('TVL_LOOKUP_GENERAL', '2026-12-19T11:00:00.000Z', 'second answer'));
    await saveAnswerCapture(row('WEATHER_CHECK_TEMPERATURE', '2026-12-19T09:00:00.000Z', 'other intent'));
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as any;
    expect(body.intent).toBe('TVL_LOOKUP_GENERAL');
    expect(body.rows.map((r: any) => r.answer_text)).toEqual(['second answer', 'first answer']);
    // The intent filter is real: the weather capture is not in the answer.
    expect(body.rows.some((r: any) => r.intent === 'WEATHER_CHECK_TEMPERATURE')).toBe(false);
    expect(body.total_rows).toBe(3);
    expect(body.oldest_served_at).toBe('2026-12-19T09:00:00.000Z');
    // served_by is read out of the capture's own answer_class, never added to the write path.
    expect(body.rows[0].served_by).toBe('defillama');
    await app.close();
  });

  it('requires the intent filter and caps the limit at 200', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const app = buildServer();
    const missing = await app.inject({ method: 'GET', url: '/diagnostics/answers', headers: { 'x-diagnostics-key': KEY } });
    expect(missing.statusCode).toBe(400);
    const big = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL&limit=5000', headers: { 'x-diagnostics-key': KEY } });
    expect(big.statusCode).toBe(200);
    expect((big.json() as any).limit).toBe(200);
    await app.close();
  });

  it('a total of zero is reported as zero, not as an error', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=NOT_AN_INTENT', headers: { 'x-diagnostics-key': KEY } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as any).count).toBe(0);
    await app.close();
  });
});

// THE STATE I EXPECT TO FIND (parent, 19 Dec 11:32Z). pgStore.ts comments that answer_captures "has never been
// deployed"; if that is true the captures have been failing silently since 15 Dec, because the writer swallows its own
// failures by design. "The table is empty" and "the table was never created" are different findings, so the route
// reports the second as a state - 200 with table_missing true - rather than collapsing both into a 500.
describe('a missing table is a reported state, not an error', () => {
  it('answers 200 with table_missing true and total_rows 0 when the table was never created', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const { getDb } = await import('../src/core/db');
    getDb().exec('DROP TABLE IF EXISTS answer_captures');
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as any;
    expect(body.table_missing).toBe(true);
    expect(body.total_rows).toBe(0);
    expect(body.rows).toEqual([]);
    await app.close();
  });

  it('reports table_missing false once the table exists, even when it is empty', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    // A fresh connection re-runs the schema, which is how a real boot recovers from the state the previous test created.
    await closeStorage();
    await initStorage();
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const body = res.json() as any;
    expect(res.statusCode).toBe(200);
    expect(body.table_missing).toBe(false);
    expect(body.total_rows).toBe(0);
    await app.close();
  });
});

// DEFECT 1 (reviewer, 19 Dec): the locked cases were byte-identical to EACH OTHER but not to a route that does not
// exist, so the body itself announced that the route was there and locked. One not-found handler now answers every
// unknown route, and this asserts against a REAL unknown path rather than against the route's own siblings.
describe('a locked route is indistinguishable from a route that does not exist', () => {
  it('answers the same bytes as an unknown path, in all three locked cases', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', '');
    const appUnset = buildServer();
    const unknown = await appUnset.inject({ method: 'GET', url: '/diagnostics/does-not-exist' });
    const unsetKey = await appUnset.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL' });
    expect(unsetKey.statusCode).toBe(404);
    expect(unsetKey.body).toBe(unknown.body);
    await appUnset.close();

    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const appSet = buildServer();
    const unknown2 = await appSet.inject({ method: 'GET', url: '/diagnostics/does-not-exist' });
    const wrongKey = await appSet.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': 'nope' } });
    const noKey = await appSet.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL' });
    expect(wrongKey.body).toBe(unknown2.body);
    expect(noKey.body).toBe(unknown2.body);
    await appSet.close();
  });
});

// DEFECT 2 (reviewer, 19 Dec): params_json is whatever the caller sent, and a caller may put a credential in it. It is
// masked on read - and the mask is VISIBLE, because an empty api_key and a redacted api_key are different facts.
describe('a credential-shaped parameter is redacted on read, visibly', () => {
  it('masks key/token/secret/password/auth/sig/credential values and leaves everything else alone', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    await saveAnswerCapture({
      ...row('TVL_LOOKUP_GENERAL', '2026-12-19T12:00:00.000Z', 'answer'),
      params_json: JSON.stringify({ protocol: 'aave-v3', api_key: 'sk-live-should-never-appear', empty_secret: '', authorization: 'Bearer x', signature: 'abc' }),
    });
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const body = res.json() as any;
    const params = JSON.parse(body.rows[0].params_json);
    expect(params.protocol).toBe('aave-v3');
    expect(params.api_key).toBe('<redacted>');
    expect(params.authorization).toBe('<redacted>');
    expect(params.signature).toBe('<redacted>');
    // AN EMPTY PARAMETER STAYS EMPTY (parent, 19 Dec 11:47Z): masking by name regardless of value made "not supplied" and
    // "supplied and hidden" identical, which is worse than saying nothing because it looks informative.
    expect(params.empty_secret).toBe('');
    expect(res.body).not.toContain('sk-live-should-never-appear');
    await app.close();
  });
});

// THE TWO SHAPES THE PATTERN GETS WRONG IN OPPOSITE DIRECTIONS (reviewer, 19 Dec 11:47Z).
describe('the pattern is exempt where a name is an identifier, and the truncated prefix is never served', () => {
  it('leaves a token contract address and a validator pubkey intact, because they identify the ask', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    await saveAnswerCapture({
      ...row('TOKEN_HOLDER_COUNT_GENERAL', '2026-12-19T12:30:00.000Z', 'answer'),
      params_json: JSON.stringify({ token: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', validator_pubkey: '0x8f0d1a2b3c4d5e6f', api_token: 'secret-value' }),
    });
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TOKEN_HOLDER_COUNT_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const params = JSON.parse((res.json() as any).rows[0].params_json);
    expect(params.token).toBe('0x2260fac5e5542a773aa44fbcfedf7c193bc2c599');
    expect(params.validator_pubkey).toBe('0x8f0d1a2b3c4d5e6f');
    // A name that is NOT on the allowlist and looks like a credential is still masked.
    expect(params.api_token).toBe('<redacted>');
    await app.close();
  });

  it('masks the whole truncated prefix, because a raw prefix cannot be selectively redacted', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const secret = 'sk-live-inside-a-truncated-prefix';
    await saveAnswerCapture({
      ...row('TVL_LOOKUP_GENERAL', '2026-12-19T12:45:00.000Z', 'answer'),
      params_json: JSON.stringify({ truncated: true, prefix: `{"protocol":"aave-v3","api_key":"${secret}"` }),
      params_truncated: 1,
    });
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const params = JSON.parse((res.json() as any).rows[0].params_json);
    expect(params.truncated).toBe(true);
    expect(String(params.prefix)).toContain('redacted');
    expect(res.body).not.toContain(secret);
    await app.close();
  });

  it('is covered by the admission cap like every other route that serves bulk text', async () => {
    const { isCappedRoute, uncappedRegisteredRoutes } = await import('../src/core/admission');
    expect(isCappedRoute('/diagnostics/answers')).toBe(true);
    // The coverage invariant the admission test asserts: nothing registered escapes the cap.
    expect(uncappedRegisteredRoutes()).toEqual([]);
  });
});

// 04:36Z 21 Dec (parent): the capture table is keyed by the handler's INTENT constant, which for most handlers is the
// route-level "*_GENERAL" name while the scores use scored ids. An operator asking for CORPORATE_REGISTRY got an empty
// answer identical to "we never answered", and reached for the counters instead. An empty answer now names the
// vocabulary the table actually holds, and include_intents=1 asks for it beside rows.
describe('an empty answer names the vocabulary the table actually holds', () => {
  it('a scored id that matches nothing returns the real names with their counts', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    await saveAnswerCapture(row('CORPORATE_REGISTRY_LOOKUP_GENERAL', '2026-12-21T02:00:00.000Z', 'answer'));
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=CORPORATE_REGISTRY', headers: { 'x-diagnostics-key': KEY } });
    const body = res.json() as any;
    expect(res.statusCode).toBe(200);
    expect(body.count).toBe(0);
    const names = (body.intents_present as Array<{ intent: string; count: number }>).map((r) => r.intent);
    expect(names).toContain('CORPORATE_REGISTRY_LOOKUP_GENERAL');
    expect(String(body.intent_note)).toContain('INTENT constant');
    await app.close();
  });

  it('a matching intent returns its rows and no vocabulary list unless it is asked for', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    await saveAnswerCapture(row('TVL_LOOKUP_GENERAL', '2026-12-21T02:10:00.000Z', 'answer'));
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const body = res.json() as any;
    expect(body.count).toBeGreaterThan(0);
    expect(body.intents_present).toBeUndefined();
    const withList = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL&include_intents=1', headers: { 'x-diagnostics-key': KEY } });
    expect((withList.json() as any).intents_present.length).toBeGreaterThan(0);
    await app.close();
  });
});

// 04:39Z 21 Dec (reviewer's shape-agreement pass): the two readers agreed on all four fields but not on TIE ORDER.
// sqlite ordered served_at DESC, rowid DESC; postgres ordered served_at DESC with no second key, so two captures with
// the same served_at could come back in a different order depending on which backend answered - and a diagnostics route
// whose answers cannot be compared across deployments is the one thing it exists not to be. Both now break the tie on
// capture_id DESC, which is unique on both backends.
describe('the two readers break a served_at tie the same way', () => {
  it('returns same-served_at captures in capture_id DESC order, not in insertion order', async () => {
    vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
    const sameInstant = '2026-12-21T03:00:00.000Z';
    // Inserted in DESCENDING id order, so insertion order (rowid DESC = last inserted first) and capture_id DESC
    // disagree: a reader that falls back to rowid answers cap_aaa first and this test fails.
    for (const id of ['cap_zzz', 'cap_aaa']) {
      await saveAnswerCapture({ ...row('TIE_ORDER_GENERAL', sameInstant, `answer-${id}`), capture_id: id });
    }
    const app = buildServer();
    const res = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TIE_ORDER_GENERAL', headers: { 'x-diagnostics-key': KEY } });
    const ids = ((res.json() as any).rows as Array<{ capture_id: string }>).map((r) => r.capture_id);
    expect(ids).toEqual(['cap_zzz', 'cap_aaa']);
    await app.close();
  });
});
