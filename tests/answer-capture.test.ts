// What we said, recorded beside the receipt that proves it (2026-12-15).
//
// The receipt store proves the EVIDENCE - upstream URL, raw response sha256, the body - and holds neither the request
// parameters nor the served sentence. Twice on 2026-12-15 that gap cost us the ability to audit our own output, so one
// row per answered request is written here, and nothing about an answer may depend on it.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SQLITE_PATH = join(mkdtempSync('/tmp/answer-capture-'), 'receipts.sqlite');

import { buildAnswerCapture, captureAnswer } from '../src/core/answerCapture';
import { readAnswerCaptures } from '../src/core/storage';
import { buildServer } from '../src/server';

afterEach(() => { vi.unstubAllGlobals(); });

describe('the row', () => {
  it('records the question, the served sentence and which field carried it', () => {
    const row = buildAnswerCapture({
      intent: 'STORM_ALERT_GENERAL',
      query: { location: '27.345,-97.225', window_hours: '12' },
      payload: { answer: 'No active alerts for 27.345,-97.225 in the next 12 hours.', receipt: { receipt_id: 'rcpt_TEST' } },
      answerClass: { health_result: 'measured' },
      now: '2026-12-15T20:00:00.000Z',
      id: 'cap_test_1',
    });
    expect(row.intent).toBe('STORM_ALERT_GENERAL');
    expect(JSON.parse(row.params_json)).toEqual({ location: '27.345,-97.225', window_hours: '12' });
    expect(row.answer_field).toBe('answer');
    expect(row.answer_text).toContain('No active alerts');
    expect(row.receipt_id).toBe('rcpt_TEST');
    expect(row.receipt_state).toBe('written');
    expect(JSON.parse(row.answer_class_json!)).toEqual({ health_result: 'measured' });
    expect(row.served_at).toBe('2026-12-15T20:00:00.000Z');
  });

  it('falls back to answer_detail and records a null text when a body carries no sentence', () => {
    const route = buildAnswerCapture({ intent: 'ROUTE_ETA_GENERAL', query: {}, payload: { answer_detail: 'from A to B' } });
    expect(route.answer_field).toBe('answer_detail');
    expect(route.answer_text).toBe('from A to B');
    const none = buildAnswerCapture({ intent: 'SOMETHING', query: {}, payload: { value: 1 } });
    expect(none.answer_field).toBeNull();
    expect(none.answer_text).toBeNull();
  });

  it('separates a stored receipt, a receipt that failed to store, and no receipt at all', () => {
    // The reviewer's finding: unstoredReceipt() deletes receipt_id, so an answer whose receipt could not be stored and an
    // answer that measured nothing produced identical rows. The body distinguishes them and the body is not stored.
    const stored = buildAnswerCapture({ intent: 'X', query: {}, payload: { answer: 'a', receipt: { receipt_id: 'rcpt_A' } } });
    expect(stored.receipt_state).toBe('written');
    const unstored = buildAnswerCapture({ intent: 'X', query: {}, payload: { answer: 'a', receipt_stored: false, receipt: { upstream_url: 'local:no-probe' } } });
    expect(unstored.receipt_id).toBeNull();
    expect(unstored.receipt_state).toBe('unstored');
    const none = buildAnswerCapture({ intent: 'X', query: {}, payload: { answer: 'a' } });
    expect(none.receipt_state).toBe('none');
  });

  it('never cuts a multi-byte character in half, and never exceeds the cap it claims', () => {
    // A 4-byte emoji straddling the boundary is the case an ASCII-only test cannot see: subarray().toString() would leave
    // U+FFFD - three bytes of a character we never served - and the stored text would be longer than the cap.
    const sentence = 'x'.repeat(8189) + '\u{1F600}\u{1F600}';   // 8189 + 8 bytes = 8197, so the cut lands inside an emoji
    const row = buildAnswerCapture({ intent: 'X', query: {}, payload: { answer: sentence } });
    expect(row.answer_truncated).toBe(1);
    expect(Buffer.byteLength(row.answer_text!, 'utf8')).toBeLessThanOrEqual(8192);
    expect(row.answer_text!.includes('\uFFFD')).toBe(false);
    expect(sentence.startsWith(row.answer_text!)).toBe(true);   // the stored text is a PREFIX of what we served
  });

  it('keeps params_json parseable when it truncates it', () => {
    const row = buildAnswerCapture({ intent: 'X', query: { note: '\u00e9'.repeat(6000) }, payload: { answer: 'a' } });
    expect(row.params_truncated).toBe(1);
    const parsed = JSON.parse(row.params_json);            // must not throw
    expect(parsed.truncated).toBe(true);
    expect(typeof parsed.prefix).toBe('string');
    expect(Buffer.byteLength(row.params_json, 'utf8')).toBeLessThanOrEqual(4096);
  });

  it('reports no truncation on a row it did not cut', () => {
    // The reviewer set the flag to 1 unconditionally and no test failed, so the flag proved nothing.
    const row = buildAnswerCapture({ intent: 'X', query: { location: 'Cairo' }, payload: { answer: 'short' } });
    expect(row.params_truncated).toBe(0);
    expect(row.answer_truncated).toBe(0);
  });

  it('caps a long parameter and a long sentence, and says it capped them', () => {
    const row = buildAnswerCapture({ intent: 'X', query: { note: 'a'.repeat(9000) }, payload: { answer: 'b'.repeat(20000) } });
    expect(row.params_truncated).toBe(1);
    expect(Buffer.byteLength(row.params_json, 'utf8')).toBeLessThanOrEqual(4096);
    expect(row.answer_truncated).toBe(1);
    expect(Buffer.byteLength(row.answer_text!, 'utf8')).toBeLessThanOrEqual(8192);
  });
});

describe('the measurement axis', () => {
  it('separates a measured answer whose write failed from an answer that measured nothing', () => {
    const now = '2026-12-15T20:00:00.000Z';
    const sentence = 'Gas price answer for ethereum.';
    // Shape 1: the handler measured a value and tried to store a receipt, and the store refused it. The body keeps a
    // receipt object with no id and sets receipt_stored false.
    const measuredUnstored = buildAnswerCapture({
      intent: 'GAS_PRICE_GENERAL', query: { chain: 'ethereum' },
      payload: { answer: sentence, verdict: 'verified', measured: true, receipt_stored: false, receipt: { intent: 'GAS_PRICE_GENERAL' } },
      now, id: 'cap_shape_same',
    });
    // Shape 2: nothing was measured. Its body also carries a receipt object and receipt_stored false, which is why
    // receipt_state reads identically for both and could never be the field that tells them apart.
    const unmeasured = buildAnswerCapture({
      intent: 'GAS_PRICE_GENERAL', query: { chain: 'ethereum' },
      payload: { answer: sentence, verdict: 'unverified', measured: false, receipt_stored: false, receipt: { intent: 'GAS_PRICE_GENERAL' } },
      now, id: 'cap_shape_same',
    });
    expect(measuredUnstored.receipt_state).toBe('unstored');
    expect(unmeasured.receipt_state).toBe('unstored');
    // The property the commit claimed and did not deliver: the two rows differ. Same sentence, same params, same
    // receipt state, same timestamp and id, so the only fields that can differ are the measurement ones.
    const differing = Object.keys(measuredUnstored)
      .filter((k) => JSON.stringify((measuredUnstored as unknown as Record<string, unknown>)[k]) !== JSON.stringify((unmeasured as unknown as Record<string, unknown>)[k]))
      .sort();
    expect(differing).toEqual(['measured', 'verdict']);
    expect(measuredUnstored.measured).toBe(1);
    expect(unmeasured.measured).toBe(0);
  });
  it('records the measurement fields as null when the body carries neither', () => {
    const row = buildAnswerCapture({ intent: 'X', query: {}, payload: { answer: 'a', receipt: { receipt_id: 'rcpt_X' } } });
    expect(row.verdict).toBeNull();
    expect(row.measured).toBeNull();
  });
});

describe('the contract with the answer', () => {
  it('never throws when the write fails, and reports that it did not store', async () => {
    const stored = await captureAnswer({
      intent: 'X', query: {}, payload: { answer: 'a' },
      save: async () => { throw new Error('disk full'); },
    });
    expect(stored).toBe(false);
  });

  it('writes one row for a served answer, carrying the receipt id when the answer has one', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('upstream down'); });
    const app = buildServer();
    const r = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    // The capture is fire-and-forget: give the write a moment, then assert on what the store holds.
    let rows = await readAnswerCaptures(50);
    for (let i = 0; i < 50 && !rows.some((x) => x.intent === 'STORM_ALERT_GENERAL'); i += 1) {
      await new Promise((res) => setTimeout(res, 20));
      rows = await readAnswerCaptures(50);
    }
    const row = rows.find((x) => x.intent === 'STORM_ALERT_GENERAL');
    expect(row, 'a capture for the served answer').toBeTruthy();
    expect(JSON.parse(row!.params_json).location).toBe('27.345,-97.225');
    expect(row!.answer_text).toBe(String(body.answer));
    // This answer measured nothing, and its own body says so: "no receipt was written for this answer". The capture
    // records a null receipt id rather than the upstream_url of a receipt that does not exist, which is the honest row.
    expect(body.receipt_stored).toBe(false);
    expect(row!.receipt_id).toBeNull();
    // The body carries a receipt OBJECT with no id and says receipt_stored false, so this is `unstored`, not `none` - the
    // distinction the reviewer asked for.
    expect(row!.receipt_state).toBe('unstored');
    // The real body carries its own verdict and measured flag, and the row records them: this answer measured nothing.
    expect(row!.verdict).toBe('unverified');
    expect(row!.measured).toBe(0);
    await app.close();
  });

  it('starts the capture after the reply is produced, never inside the serialization hook', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('upstream down'); });
    const rows: unknown[] = [];
    // A writer that does its work SYNCHRONOUSLY, which is the case the deferral exists for: on the SQLite backend
    // saveAnswerCapture inserts synchronously before its first suspension, so a direct call would run the INSERT inside
    // preSerialization and hold the reply behind it.
    const app = buildServer({ captureSave: (row) => { rows.push(row); return Promise.resolve(); } });
    const r = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    expect(r.statusCode).toBe(200);
    // Mutation M27: replacing the setImmediate with a direct captureAnswer call makes the write run before the reply
    // exists, so this assertion - the reply was produced before the write started - is the one that fails.
    expect(rows, 'the reply was produced before the capture ran').toHaveLength(0);
    await new Promise((resolve) => setImmediate(resolve)); // let the deferred write run
    expect(rows).toHaveLength(1);
    await app.close();
  });
  it('a slow capture writer does not delay the reply', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('upstream down'); });
    let written: () => void = () => {};
    const wrote = new Promise<void>((resolve) => { written = resolve; });
    const app = buildServer({ captureSave: async () => { await new Promise((r) => setTimeout(r, 250)); written(); } });
    const started = Date.now();
    const r = await app.inject({ method: 'GET', url: '/v1/storm-alert?location=27.345,-97.225' });
    const elapsed = Date.now() - started;
    expect(r.statusCode).toBe(200);
    // This holds for an async writer whether or not it is deferred - the reply is never awaited on it. It is kept as a
    // property, not as the mutation-killer: the synchronous-writer test above is the one that bites.
    expect(elapsed).toBeLessThan(120);
    await wrote;
    await app.close();
  });

  it('keeps the capture table bounded and never touches the receipts', async () => {
    // Retention is the parent's ruling: answer_captures is an audit log and may be pruned; miner_receipts is a proof store
    // and nothing here may touch it. This asserts the bound exists and that an old row is the one that goes.
    const { saveAnswerCapture } = await import('../src/core/storage');
    await saveAnswerCapture({
      capture_id: 'cap_old_1', intent: 'OLD', params_json: '{}', params_truncated: 0, answer_field: 'answer',
      answer_text: 'old', answer_truncated: 0, answer_class_json: null, receipt_id: null, receipt_state: 'none',
      served_at: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    });
    await saveAnswerCapture({
      capture_id: 'cap_new_1', intent: 'NEW', params_json: '{}', params_truncated: 0, answer_field: 'answer',
      answer_text: 'new', answer_truncated: 0, answer_class_json: null, receipt_id: null, receipt_state: 'none',
      served_at: new Date().toISOString(),
    });
    const rows = await readAnswerCaptures(500);
    expect(rows.some((r) => r.capture_id === 'cap_old_1'), 'a row past the retention window is gone').toBe(false);
    expect(rows.some((r) => r.capture_id === 'cap_new_1'), 'a fresh row stays').toBe(true);
  });

  it('writes nothing for a request that never reached a 200', async () => {
    const app = buildServer();
    const before = (await readAnswerCaptures(200)).length;
    const r = await app.inject({ method: 'GET', url: '/v1/no-such-route' });
    expect(r.statusCode).toBe(404);
    await new Promise((res) => setTimeout(res, 50));
    const after = await readAnswerCaptures(200);
    expect(after.length).toBe(before);
    await app.close();
  });
});
