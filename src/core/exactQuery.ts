import { badRequest } from "./errors";

/** Query names a caller sent that the route does not read, in the order sent, once each. */
export function ignoredQueryKeys(rawUrl: string, allowed: readonly string[]): string[] {
  const params = new URLSearchParams(rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "");
  const seen: string[] = [];
  for (const key of params.keys()) if (!allowed.includes(key) && !seen.includes(key)) seen.push(key);
  return seen;
}

/** A query name we are willing to repeat in an answer: at most 32 characters drawn from a fixed
 *  set. Anything else is reported as one unrecognised parameter and never echoed, so a caller
 *  cannot put script text, a newline or a long value into the answer through a key name. */
const DISCLOSABLE_NAME = /^[A-Za-z0-9_.-]{1,32}$/;
const MAX_NAMED_KEYS = 5;
const UNRECOGNISED = "an unrecognised parameter";

/** What the served answer says about names the route did not read, and the fields that carry it.
 *  At most five names are quoted, the remainder is counted, and any name outside the fixed set
 *  collapses to one unrecognised parameter. */
export function ignoredParameterDisclosure(keys: readonly string[]): { names: string[]; count: number; sentence: string } {
  if (keys.length === 0) return { names: [], count: 0, sentence: "" };
  const plain = keys.filter((key) => DISCLOSABLE_NAME.test(key));
  const hasUnrecognised = plain.length !== keys.length;
  const quoted = plain.slice(0, MAX_NAMED_KEYS);
  const remainder = plain.length - quoted.length;
  const names = [...quoted];
  if (hasUnrecognised) names.push(UNRECOGNISED);
  if (remainder > 0) names.push(`${remainder} more`);
  const items = quoted.map((key) => key);
  if (hasUnrecognised) items.push(UNRECOGNISED);
  if (remainder > 0) items.push(`${remainder} more`);
  const list = items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
  const noun = keys.length === 1 ? "Parameter" : "Parameters";
  return { names, count: keys.length, sentence: ` ${noun} not used by this intent: ${list}.` };
}

/** The sentence alone, for callers that only need the prose. */
export function ignoredKeysSentence(keys: readonly string[]): string {
  return ignoredParameterDisclosure(keys).sentence;
}

/** Append the disclosure to a served answer and carry it in the body fields. A handler that
 *  already discloses ignored parameters keeps its own wording and is left alone. */
export function withIgnoredKeys<T>(result: T, keys: readonly string[]): T {
  if (keys.length === 0 || result === null || typeof result !== "object") return result;
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.ignored_parameters) && r.ignored_parameters.length > 0) return result;
  const disclosure = ignoredParameterDisclosure(keys);
  const out: Record<string, unknown> = { ...r, ignored_parameters: disclosure.names, ignored_parameter_count: disclosure.count };
  if (typeof r.answer === "string") out.answer = r.answer + disclosure.sentence;
  return out as T;
}

/** Read the raw query so duplicate and prototype keys cannot silently disappear.
 *  A name the route does not declare is skipped, never a 400: refusing it can only lose the
 *  answer. The caller discloses it through withIgnoredKeys. */
export function exactQuery(rawUrl: string, allowed: readonly string[]): Record<string, string> {
  const output: Record<string, string> = Object.create(null) as Record<string, string>;
  const params = new URLSearchParams(rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "");
  for (const [key, value] of params) {
    if (!allowed.includes(key)) continue;
    if (Object.hasOwn(output, key)) throw badRequest("DUPLICATE_PARAM", `Query parameter ${key} was given more than once`);
    output[key] = value;
  }
  return output;
}

/** Like exactQuery, but a repeated key keeps its first value instead of refusing.
 * A duplicate name is still a name this intent reads, and refusing it costs the
 * answer; an undeclared name is skipped and disclosed for the same reason. */
export function firstValueQuery(rawUrl: string, allowed: readonly string[]): Record<string, string> {
  const output: Record<string, string> = Object.create(null) as Record<string, string>;
  const params = new URLSearchParams(rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "");
  for (const [key, value] of params) {
    if (!allowed.includes(key)) continue;
    if (!Object.hasOwn(output, key)) output[key] = value;
  }
  return output;
}

/** Split an already-parsed query into the declared keys and the names the route does not read. */
export function splitQuery(query: Record<string, string | undefined>, declared: ReadonlySet<string>): { kept: Record<string, string | undefined>; ignored: string[] } {
  const kept: Record<string, string | undefined> = {};
  const ignored: string[] = [];
  for (const key of Object.keys(query)) {
    if (declared.has(key)) kept[key] = query[key];
    else ignored.push(key);
  }
  return { kept, ignored };
}

/** Names a caller sent more than once, in the order first seen, once each. A repeated parameter
 *  arrives at a handler as an array, and a handler that assumes a string then throws a 500 we
 *  chose ourselves. The route reads the first value and says so. */
export function repeatedQueryKeys(rawUrl: string): string[] {
  const params = new URLSearchParams(rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "");
  const counts = new Map<string, number>();
  for (const key of params.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key);
}

/** The sentence for names read once because the caller sent them more than once. Gated exactly
 *  like the ignored-name sentence: a name is repeated only when it is short and plain. */
export function repeatedParametersSentence(keys: readonly string[]): string {
  if (keys.length === 0) return "";
  const plain = keys.filter((key) => DISCLOSABLE_NAME.test(key));
  const hasUnrecognised = plain.length !== keys.length;
  const quoted = plain.slice(0, MAX_NAMED_KEYS);
  const remainder = plain.length - quoted.length;
  const items = quoted.map((key) => key);
  if (hasUnrecognised) items.push(UNRECOGNISED);
  if (remainder > 0) items.push(`${remainder} more`);
  const list = items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
  const noun = keys.length === 1 ? "Parameter" : "Parameters";
  return ` ${noun} sent more than once and read once: ${list}.`;
}

/** Both route notes on one answer: names the route did not read, and names it read once because
 *  they arrived more than once. A handler that already discloses ignored parameters keeps its
 *  own wording for that half. */
export function withQueryNotes<T>(result: T, ignored: readonly string[], repeated: readonly string[]): T {
  let out: T = result;
  if (ignored.length > 0) out = withIgnoredKeys(out, ignored);
  if (repeated.length === 0 || out === null || typeof out !== "object") return out;
  const r = out as Record<string, unknown>;
  if (Array.isArray(r.repeated_parameters) && r.repeated_parameters.length > 0) return out;
  const plain = repeated.filter((key) => DISCLOSABLE_NAME.test(key));
  const names = [...plain.slice(0, MAX_NAMED_KEYS)];
  if (plain.length !== repeated.length) names.push(UNRECOGNISED);
  const next: Record<string, unknown> = { ...r, repeated_parameters: names, repeated_parameter_count: repeated.length };
  if (typeof r.answer === "string") next.answer = r.answer + repeatedParametersSentence(repeated);
  return next as T;
}
