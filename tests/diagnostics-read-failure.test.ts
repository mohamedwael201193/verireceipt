// 04:36Z 21 Dec (parent): the route awaits the postgres read with no try/catch, so a read that THROWS rather than
// reporting gives an authenticated caller a 500 - and a 500 from a route whose whole design is to be invisible tells a
// scanner it exists. A thrown read must answer exactly what a path that does not exist answers.
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync('/tmp/diagnostics-fail-');
process.env.SQLITE_PATH = join(scratch, 'fail.sqlite');
delete process.env.DATABASE_URL;

vi.mock('../src/core/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/storage')>();
  return {
    ...actual,
    readAnswerCapturesForDiagnostics: async () => { throw new Error('pg read threw'); },
    listAnswerCaptureIntents: async () => { throw new Error('pg list threw'); },
  };
});

import { buildServer } from '../src/server';
import { closeStorage, initStorage } from '../src/core/storage';

const KEY = 'test-diagnostics-key-not-a-real-secret';
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { await closeStorage(); rmSync(scratch, { recursive: true, force: true }); });

it('a read that throws answers the SAME 404 body as a path that does not exist, not a 500', async () => {
  await initStorage();
  vi.stubEnv('VERIRECEIPT_DIAGNOSTICS_KEY', KEY);
  const app = buildServer();
  const thrown = await app.inject({ method: 'GET', url: '/diagnostics/answers?intent=TVL_LOOKUP_GENERAL', headers: { 'x-diagnostics-key': KEY } });
  const unknown = await app.inject({ method: 'GET', url: '/no-such-route-xyz' });
  expect(thrown.statusCode).toBe(404);
  expect(thrown.statusCode).toBe(unknown.statusCode);
  expect(thrown.body).toBe(unknown.body);
  // And the failure is not announced in the body.
  expect(thrown.body).not.toContain('threw');
  await app.close();
});
