import {expect, it} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/socket-budget-') + '/db';
import {buildServer} from '../src/server';
import {DEFAULT_BUDGET_MS, INTENT_BUDGET_MS} from '../src/core/requestBudget';

// The defect this pins, measured on live 4a280d9 on 2026-12-16: connectionTimeout was 10,000 ms while
// DEFAULT_BUDGET_MS is 15,000 ms, so any intent on the default budget could be cut off at ten seconds of
// socket silence while its handler was still working - the socket was destroyed and the fronting proxy
// answered an HTML 502 instead of our JSON. Vanuatu answered 200 at 10.06 s; Lesotho and Aruba died at
// 10.20 s and 10.22 s.
it('the socket inactivity bound exceeds every per-intent budget and stays under requestTimeout', async () => {
  const app = buildServer();
  try {
    const socketBound = app.server.timeout;        // Fastify connectionTimeout -> Node server.timeout
    const requestBound = app.server.requestTimeout; // Fastify requestTimeout, the outer bound
    const largestBudget = Math.max(DEFAULT_BUDGET_MS, ...Object.values(INTENT_BUDGET_MS));
    expect(socketBound).toBeGreaterThan(largestBudget);
    expect(requestBound).toBeGreaterThan(socketBound);
    // The default is the largest budget today. If a per-intent budget ever exceeds it, this assertion fails and
    // the socket bound has to be re-derived rather than silently becoming the smaller of the two again.
    expect(largestBudget).toBe(DEFAULT_BUDGET_MS);
  } finally {
    await app.close();
  }
});
