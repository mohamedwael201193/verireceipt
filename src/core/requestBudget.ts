// One ceiling per request, carried by every read that request makes.
//
// Why a shared wrapper instead of a constant per handler: a handler that has no ceiling is not unbounded in practice -
// it is bounded by whatever the platform does when the request runs too long, which is a 5xx the node counts as no
// answer at all. So every intent is budgeted by default, and the wrapper is where the number and its evidence live.

export interface RequestBudget {
  intent: string;
  /** The ceiling this request was started with, in ms. */
  ms: number;
  startedAt: number;
  deadline: number;
}

/** The backstop for an intent with no measured ceiling of its own. It sits above the slowest answer we have actually
 * produced in production (ONCHAIN_TX_LOOKUP, 13824.7 ms, measured on 2026-12-06), so it does not cut an answer that
 * works today; it exists so that a hung read cannot run to the platform's own timeout. It is a backstop, not a
 * target: an intent that needs to answer faster than this gets its own override below, taken from its own latencies. */
export const DEFAULT_BUDGET_MS = 15000;

/** THE LARGEST DEADLINE ANY HANDLER SETS FOR ITSELF, and the number the socket bound is derived from.
 *  Only reserveAttestation and transactionRisk consult the budget wrapper above; every other route's only
 *  bound is the constant its own handler sets, so the socket inactivity bound has to clear the largest of
 *  those rather than the default budget. Three handlers set 20,000 today and all three import this value:
 *  macroEconomic's request deadline, threatIntel's SOURCE_TIMEOUT_MS and txLookup's
 *  RECEIPT_EXTRA_POLL_DEADLINE_MS. A handler that needs longer must raise this constant, and the guard in
 *  tests/socket-timeout-budget.test.ts fails if a handler sets a larger literal of its own. */
export const MAX_HANDLER_DEADLINE_MS = 20000;

/** Per-intent ceilings. Each one is derived from that intent's own measured production latencies, and the comment
 * records which numbers it came from, so the next person can re-derive it instead of trusting it. */
export const INTENT_BUDGET_MS: Record<string, number> = {
  // TRANSACTION_RISK: eleven production calls measured 2026-12-06 ran 978.6 to 6579.6 ms, two of them above 4500, so
  // 8000 keeps every answer that works today inside the ceiling with headroom, and stays well under the 13824.7 ms
  // answer the node has accepted from us - the floor we cite when anyone asks why it is not lower.
  TRANSACTION_RISK_GENERAL: 8000,
  // ASSET_RESERVE: 9000 is this handler's own long-standing deadline. The 502 at 9004.9 ms on 2026-12-06 was that
  // deadline expiring, not a leg hanging past it, so naming it here changes no timing - it puts the number on the
  // shared wrapper where the next person can see it.
  ASSET_RESERVE_ATTESTATION_GENERAL: 9000,
};

export function budgetMsFor(intent: string): number {
  return INTENT_BUDGET_MS[intent] ?? DEFAULT_BUDGET_MS;
}

export function startBudget(intent: string): RequestBudget {
  const startedAt = Date.now();
  const ms = budgetMsFor(intent);
  return { intent, ms, startedAt, deadline: startedAt + ms };
}

/** What is left, never below `floorMs`: a read given zero milliseconds is a read that cannot even open a socket, and
 * the answer would then say "cut by the budget" about a read that never had a chance to answer. */
export function remainingMs(budget: RequestBudget, floorMs = 200): number {
  return Math.max(floorMs, budget.deadline - Date.now());
}

export function budgetExpired(budget: RequestBudget): boolean {
  return Date.now() >= budget.deadline;
}

export function elapsedMs(budget: RequestBudget): number {
  return Date.now() - budget.startedAt;
}
