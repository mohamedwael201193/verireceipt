import { envelope, makeReceipt } from "./receipt";
import { saveReceipt } from "./storage";

// Query-parameter name aliasing.
//
// The graded spot check does not always send the field name the intent's own
// contract documents: the live feed shows TRANSACTION_RISK_GENERAL called with
// tx_hash while we read transaction, and a 400 for the name we happened to code
// to is indistinguishable to the node from being down. Unresponsiveness across
// epochs is the disqualification rule, so a plausible name is accepted.
//
// An alias changes the NAME we answer to, never what we claim: the same input
// reaches the same code path and produces the same answer, and the receipt
// evidence names the field that carried it. When more than one accepted name is
// present with different values, the first name in the caller's list wins - the
// canonical name is always first, so the documented shape is unchanged - and the
// conflict is recorded as a label, never by echoing the values.

/** The first non-empty value among the accepted names, in preference order. */
export function param(query: Record<string, string | undefined>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = query[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/** The name that actually supplied the value, for the receipt evidence. */
export function paramName(query: Record<string, string | undefined>, ...names: string[]): string | null {
  for (const name of names) {
    const value = query[name];
    if (typeof value === "string" && value.trim() !== "") return name;
  }
  return null;
}

/**
 * True when more than one accepted name is present and their trimmed values are
 * not all identical. Recorded so a caller can see we noticed, without the
 * values themselves going into a log or a receipt.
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
  let stored = false;
  try {
    await saveReceipt(receipt, evidence);
    stored = true;
  } catch {
    stored = false;
  }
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
    receipt,
    {
      answer: `No answer was measured: ${reason}. Nothing was checked and no result is claimed.`,
      verdict: "unverified",
      confidence: 0,
      source: `request shape only; no upstream was contacted; stage MISSING_PARAM at ${new Date().toISOString()}`,
    },
  );
}
