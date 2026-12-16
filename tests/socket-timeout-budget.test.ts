import {expect, it} from 'vitest';
import {mkdtempSync} from 'node:fs';
process.env.SQLITE_PATH = mkdtempSync('/tmp/socket-budget-') + '/db';
import {buildServer} from '../src/server';
import {MAX_HANDLER_DEADLINE_MS} from '../src/core/requestBudget';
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
  // The three handlers share the one constant, so a handler cannot quietly set a larger literal of its own.
  expect(SOURCE_TIMEOUT_MS).toBe(MAX_HANDLER_DEADLINE_MS);
  expect(RECEIPT_EXTRA_POLL_DEADLINE_MS).toBe(MAX_HANDLER_DEADLINE_MS);
});
