import { unstoredReceipt } from '../core/receipt';
import { envelope, makeReceipt } from "./receipt";

// Query-parameter name aliasing.
//
// The graded spot check does not always send the field name the intent's own
// contract documents: the live feed shows TRANSACTION_RISK_GENERAL called with
// tx_hash while we read transaction, and a 400 for the name we happened to code
// to is indistinguishable to the node from being down. Unresponsiveness across
// epochs is the disqualification rule, so a plausible name is accepted.
//
// An alias changes the NAME we answer to, never what we claim: the same input
// reaches the same code path and produces the same answer. When more than one
// accepted name is present with different values, the first name in the caller's
// list wins - the canonical name is always first, so the documented shape is
// unchanged - and nothing about the conflict is recorded, logged or echoed: the
// helper simply returns the canonical value.

/** The first non-empty value among the accepted names, in preference order. */
export function param(query: Record<string, string | undefined>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = query[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/**
 * The name that actually supplied the value. Kept for callers that want to know
 * which alias carried the input; no receipt or answer currently records it, and
 * this module never logs it.
 */
export function paramName(query: Record<string, string | undefined>, ...names: string[]): string | null {
  for (const name of names) {
    const value = query[name];
    if (typeof value === "string" && value.trim() !== "") return name;
  }
  return null;
}

/**
 * True when more than one accepted name is present and their trimmed values are
 * not all identical. The caller may use it to notice a conflict; nothing here
 * records, logs or echoes the values themselves.
 */
export function paramAliasConflict(query: Record<string, string | undefined>, ...names: string[]): boolean {
  const present = names
    .map((name) => query[name])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .map((value) => value.trim());
  if (present.length < 2) return false;
  return new Set(present).size > 1;
}

/**
 * A missing required field is answered, not refused: a 400 counts to the node
 * as an empty answer, and unresponsiveness across epochs is the disqualification
 * rule. The answer says which field was missing, which names we accept for it,
 * and that nothing was measured - so a caller that sent the wrong name can fix
 * it from the response alone.
 *
 * Nothing here claims a measurement: the fields a caller reads for a result stay
 * present and null, the verdict is unverified and confidence is 0.
 */
export async function missingParamAnswer(
  intent: string,
  field: string,
  acceptedNames: string[],
  guidance: string,
  emptyFields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // A missing-field answer never writes a receipt row: the row would record
  // nothing the answer does not already say, and any rule that lets some request
  // shapes write is a rule a stranger can reach. One junk parameter, or ?url=
  // with an empty value, is free to send. There is no option and no branch here,
  // so the write cannot be reopened by passing an argument.
  const reason = `the required field "${field}" was not supplied${acceptedNames.length > 1 ? ` (accepted names: ${acceptedNames.join(", ")})` : ""}; ${guidance}`;
  const evidence = JSON.stringify({
    reason_code: "MISSING_PARAM",
    missing_field: field,
    accepted_names: acceptedNames,
    reason,
    checked_at: new Date().toISOString(),
    scope: "nothing was measured: the request did not carry the field this intent grades",
  });
  const receipt = makeReceipt(intent, "local:missing-param", evidence, reason);
  const stored = false;
  // The receipt is never stored, so it carries no audit_url, and the key is
  // removed rather than set to undefined so it is absent in-process too: a served
  // link that cannot resolve is worse than no link.
  const servedReceipt = unstoredReceipt(receipt);
  return envelope(
    intent,
    {
      ...emptyFields,
      measured: false,
      reason_code: "MISSING_PARAM",
      missing_field: field,
      accepted_names: acceptedNames,
      reason,
      receipt_stored: stored,
    },
    servedReceipt as unknown as typeof receipt,
    {
      answer: `No answer was measured: ${reason}. Nothing was checked and no result is claimed. No receipt was written for this answer.`,
      verdict: "unverified",
      confidence: 0,
      source: `request shape only; no upstream was contacted; stage MISSING_PARAM at ${new Date().toISOString()}`,
    },
  );
}

/**
 * A field that is present but cannot be read is answered, not refused, for the
 * same reason a missing one is: a 400 counts to the node as an empty answer.
 * The caller's own value is never echoed back - only the field name and the
 * values we accept for it.
 */
export async function unusableParamAnswer(
  intent: string,
  field: string,
  acceptedValues: string,
  guidance: string,
  emptyFields: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const reason = `the field "${field}" could not be read: accepted ${acceptedValues}; ${guidance}`;
  const out = await unmeasuredAnswer(intent, "UNUSABLE_PARAM", reason, emptyFields);
  return { ...out, unusable_field: field, accepted_values: acceptedValues };
}

/**
 * The shared measured-nothing envelope. Every field a caller reads for a result
 * stays present and null, the verdict is unverified, confidence is 0, and no
 * receipt row is written: a row would record nothing the answer does not say,
 * and a rule that lets some request shapes write is a rule a stranger reaches.
 */
export async function unmeasuredAnswer(
  intent: string,
  reasonCode: string,
  reason: string,
  emptyFields: Record<string, unknown>,
  // A caller whose value was read and then withheld cannot say nothing was measured: that sentence
  // contradicts the reason it is prefixed to. It passes its own prefix and scope instead.
  phrasing?: { answerPrefix?: string; scope?: string },
): Promise<Record<string, unknown>> {
  const answerPrefix = phrasing?.answerPrefix ?? "No value was measured";
  const evidence = JSON.stringify({
    reason_code: reasonCode,
    reason,
    checked_at: new Date().toISOString(),
    scope: phrasing?.scope ?? "nothing was measured: the request could not be read as a question this intent answers",
  });
  const receipt = makeReceipt(intent, `local:${reasonCode.toLowerCase()}`, evidence, reason);
  const servedReceipt = unstoredReceipt(receipt);
  const answered = envelope(
    intent,
    { ...emptyFields, measured: false, reason_code: reasonCode, reason, receipt_stored: false },
    servedReceipt as unknown as typeof receipt,
    {
      answer: `${answerPrefix}: ${reason}. No result is claimed, and no receipt was written for this answer.`,
      verdict: "unverified",
      confidence: 0,
      source: `no verified value; stage ${reasonCode} at ${new Date().toISOString()}`,
    },
  );
  // A failed write leaves nothing to cite. For that one code the receipt object is absent altogether,
  // not a placeholder upstream_url standing in for evidence that was never stored: a reader must not
  // see a citation, or an id, for an answer whose evidence does not exist.
  if (reasonCode === "RECEIPT_PERSIST_FAILED") delete answered.receipt;
  return answered;
}
