import {expect, it} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/socket-budget-') + '/db';
import {buildServer} from '../src/server';
import {MAX_HANDLER_DEADLINE_MS, SOCKET_HEADROOM_MS} from '../src/core/requestBudget';
import {SOURCE_TIMEOUT_MS} from '../src/handlers/threatIntel';
import {RECEIPT_EXTRA_POLL_DEADLINE_MS} from '../src/handlers/txLookup';

// The defect this pins, measured on live 4a280d9 on 2026-12-16: connectionTimeout was 10,000 ms while three
// handlers set a 20,000 ms deadline of their own, so each of them raced the socket destroy and lost - the socket
// died and the fronting proxy answered an HTML 502 instead of our JSON. A macro ask answered 200 at 10.06 s;
// two died at 10.20 s and 10.22 s. The bound must clear the largest HANDLER deadline, not the default budget:
// only reserveAttestation and transactionRisk consult the budget wrapper, and every other route's only bound is
// the constant its own handler sets.
// NOTE ON SHAPE: the assertions run OUTSIDE any try/finally that returns. A `return` inside `finally` discards a
// pending throw, so a guard written that way cannot fire - proven by mutation on the macro leg test, same pattern.
it('the socket inactivity bound clears the largest handler deadline, with margin', async () => {
  const app = buildServer();
  let socketBound = 0;
  try {
    socketBound = app.server.timeout; // Fastify connectionTimeout -> Node server.timeout
  } finally {
    await app.close();
  }
  // An EQUAL deadline races the destroy, which is the bug this change exists for.
  expect(socketBound).toBeGreaterThan(MAX_HANDLER_DEADLINE_MS);
  expect(socketBound).toBeGreaterThanOrEqual(MAX_HANDLER_DEADLINE_MS + 1000);
  // THE MARGIN ITSELF, parent ruling 05:07Z 2026-12-17: at least 5,000 ms of headroom over the longest handler
  // deadline, because a single event-loop block of 1,092 ms was measured on this build and a 2,000 ms margin is
  // half of one of those. The constant is asserted by name so the margin cannot be quietly tightened again.
  expect(SOCKET_HEADROOM_MS).toBeGreaterThanOrEqual(5000);
  expect(socketBound).toBe(MAX_HANDLER_DEADLINE_MS + SOCKET_HEADROOM_MS);
  // The three handlers share the one constant, so a handler cannot quietly set a larger literal of its own.
  expect(SOURCE_TIMEOUT_MS).toBe(MAX_HANDLER_DEADLINE_MS);
  expect(RECEIPT_EXTRA_POLL_DEADLINE_MS).toBe(MAX_HANDLER_DEADLINE_MS);
});

// THE MECHANISM TEST. Everything above reads a property (app.server.timeout) and trusts the documentation that it maps
// to Node's socket inactivity timer and that the timer destroys a socket mid-response. Nothing in the tree observes a
// request that outlives ten seconds, so the whole change would rest on that assumption - the guard would pass unchanged
// if the mapping were not what the docs say. This opens a real socket on the built app, holds the response for eleven
// seconds, and asserts our JSON arrives. ELEVEN, not eight and a half: eleven is the direction that matters, because
// eleven is what died on live 4a280d9 (Vanuatu answered 200 at 10.06 s; Lesotho died at 10.20 s).
// It registers a route on the real app rather than driving a product handler, so the test does not depend on which
// handler owns which internal deadline - the thing under test is the server's socket bound, and this is the smallest
// arrangement that observes it.
it('a response that takes eleven seconds arrives as JSON, not a dead socket', {timeout: 40_000}, async () => {
  const app = buildServer();
  app.get('/__slow_probe', async () => {
    await new Promise(r => setTimeout(r, 11_000));
    return {ok: true};
  });
  await app.listen({port: 0, host: '127.0.0.1'});
  const address = app.server.address() as {port: number};
  const started = Date.now();
  let status = 0;
  let body: unknown = null;
  let failure = '';
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/__slow_probe`);
    status = res.status;
    body = await res.json();
  } catch (err) {
    failure = String(err);
  }
  const elapsed = Date.now() - started;
  await app.close();
  // A dead socket surfaces as a thrown fetch (ECONNRESET / socket hang up), never as our JSON.
  expect(failure).toBe('');
  expect(status).toBe(200);
  expect(body).toEqual({ok: true});
  expect(elapsed).toBeGreaterThanOrEqual(10_500);
});
