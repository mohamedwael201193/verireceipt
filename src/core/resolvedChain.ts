// The chain a handler actually RESOLVED, carried on the response object so the completion line can log our own
// value instead of the caller's string.
//
// WHY (2026-12-15): /v1/gas-price logs input_enums.chain, which is the caller's value bucketed to "other" whenever it is
// not one of the canonical names - so the epoch-197 ask logged {"chain":"other"} while the receipt shows the answer was
// served from arbitrum. The field was present, looked populated, and could not answer the question it exists for. This
// map carries the canonical chain we resolved, which is our own value and not untrusted text, so logging it does not
// reopen the policy question the protocol field did. A refusal that never resolved a chain attaches nothing, so the
// completion line records the absence rather than a guess.
const resolved = new WeakMap<object, string>();

/** Attach the resolved chain to a response object. Never throws, and never changes the body. */
export function withResolvedChain<T extends object>(result: T, chain: string): T {
  try { resolved.set(result, chain); } catch { /* observability never changes a response */ }
  return result;
}

/** The resolved chain attached to this payload, or undefined when the handler never resolved one. */
export function resolvedChainOf(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  try { return resolved.get(payload as object); } catch { return undefined; }
}
