import { createHash, randomBytes } from "crypto";

export interface Receipt {
  receipt_id: string;
  intent: string;
  upstream_url: string;
  raw_response_sha256: string;
  quorum_votes: string;
  fetched_at: string;
  audit_url: string;
  /** G4 (gas price): receipted gas-token USD spot behind transfer_fee_usd. */
  gas_token_spot?: { source: string; token_usd: number | null; formula: string; sha256: string };
}

const RECEIPT_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// Bare 64-character lowercase hex (NO "0x" prefix): the miner contract
// (JUDGE.md §1) and scripts/run-traptest.ts require /^[0-9a-f]{64}$/.
// A "0x"-prefixed form made TrapTest 12/12 unreachable, so the prefix
// was removed 2026-11-20 (TX Judge round 3) and every consumer/test was
// aligned to bare-64.
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Deterministic JSON serialization: object keys sorted recursively
 * (lexicographically, by UTF-16 code unit), arrays kept in order.
 * Two deep-equal JSON values serialize to the same string regardless of
 * the key order they were parsed or constructed in.
 *
 * WHY this exists (receipt-fix, 2026-11-20): DeFiLlama's
 * /protocol/{slug} body is NOT byte-stable across fetches — measured
 * live, two fetches one minute apart served the same top-level keys
 * with the `chains` array order permuted and the live values moved
 * (last tvl point $15,096,985,033 @1795170731 vs $15,072,112,929
 * @1795178651), so even a sorted-keys re-serialization of the WHOLE
 * body hashes differently per fetch. TVL receipts therefore hash a
 * PINNED canonical evidence object built from the parsed payload
 * (see src/handlers/tvl.ts), serialized with this function, and the
 * exact bytes are stored and served at GET /receipts/:id/raw.
 * A re-hash of the SERVED bytes always matches; a re-fetch of the
 * upstream URL is not the verification path (see JUDGE.md §4).
 *
 * Values are JSON data only. `undefined` / function / symbol values
 * behave as in JSON.stringify (dropped from objects, null in arrays,
 * "null" at the top level); bigint is treated the same (JSON.stringify
 * would throw — this never does). Non-JSON values are NOT supported:
 * a Date (or any object with no enumerable own properties) serializes
 * to `{}` — two different Dates collide — so callers must only pass
 * JSON-parsed data (the receipt evidence paths do: every input here is
 * a parsed upstream JSON body or a constructed plain object).
 */
function stableStringifyInner(value: unknown): string | undefined {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => stableStringifyInner(v) ?? "null").join(",") + "]";
  }
  if (typeof value === "object") {
    // R2 (F2): single-pass — each nested value is evaluated exactly
    // ONCE and its serialized form kept. The old code evaluated each
    // value twice (once in .filter(), once in .map()), so cost doubled
    // per nesting level: depth 20 took ~4 s, depth 100 hung. A
    // pre-pass filter + a second map over the same entries is still
    // two passes over the entries, but the recursion itself is once
    // per value — cost is now linear in the size of the value.
    const serialized: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const s = stableStringifyInner(v);
      if (s !== undefined) serialized.push([k, s]);
    }
    serialized.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      "{" +
      serialized.map(([k, s]) => JSON.stringify(k) + ":" + s).join(",") +
      "}"
    );
  }
  return undefined;
}

export function stableStringify(value: unknown): string {
  return stableStringifyInner(value) ?? "null";
}

export function newReceiptId(): string {
  const bytes = randomBytes(26);
  let id = "";
  for (let i = 0; i < 26; i++) {
    id += RECEIPT_ID_ALPHABET[bytes[i] % RECEIPT_ID_ALPHABET.length];
  }
  return "rcpt_" + id;
}

/**
 * Public origin used in audit_url / raw_url. Validate PUBLIC_BASE_URL: an
 * unparseable base falls back to the default, and a valid base contributes
 * only its origin (any path is stripped, so e.g. "https://example.com/api"
 * cannot produce a likely-404 audit path). Empty string still means "use
 * the default". Read at call time so tests can set it.
 */
export function publicBaseUrl(): string {
  const DEFAULT_BASE_URL = "https://verireceipt.onrender.com";
  const rawBase = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "") || DEFAULT_BASE_URL;
  try {
    return new URL(rawBase).origin;
  } catch {
    return DEFAULT_BASE_URL;
  }
}

/**
 * Receipt id shape (G10): "rcpt_" + 26 characters of A-Z0-9, exactly what
 * newReceiptId() emits (and what every earlier build emitted). Anything
 * else is a malformed id — rejected before any DB access.
 */
export const RECEIPT_ID_RE = /^rcpt_[A-Z0-9]{26}$/;

/**
 * Canonical receipt hash format (G10; this comment is the reference):
 * raw_response_sha256 is the SHA-256 of the exact evidence bytes as 64
 * LOWERCASE hex characters with NO "0x" prefix — the same string
 * `sha256sum` prints. Builds up to 66868d7 emitted "0x" + hex; rows
 * stored by those builds are normalised to the canonical form when
 * served. Returns null for anything that is not a SHA-256 digest.
 */
export function normalizeSha256Hex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hex = value.trim().toLowerCase().replace(/^0x/, "");
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export function makeReceipt(
  intent: string,
  upstreamUrl: string,
  rawBody: string | Buffer,
  quorumVotes: string,
): Receipt {
  const receipt_id = newReceiptId();
  const baseUrl = publicBaseUrl();
  return {
    receipt_id,
    intent,
    upstream_url: upstreamUrl,
    raw_response_sha256: sha256Hex(rawBody),
    quorum_votes: quorumVotes,
    fetched_at: new Date().toISOString(),
    audit_url: baseUrl + "/receipts/" + receipt_id,
  };
}

/**
 * A receipt document that was never written to storage. It carries no receipt_id and no audit link,
 * so a caller cannot quote an id that resolves to nothing while the envelope says receipt_stored
 * false. Absent, not null: a null id is still a field a reader can copy.
 */
export function unstoredReceipt(receipt: Receipt | Record<string, unknown>): Record<string, unknown> {
  const served: Record<string, unknown> = { ...(receipt as Record<string, unknown>) };
  delete served.audit_url;
  delete served.receipt_id;
  return served;
}

/** Tokens that end in a dot without ending a sentence. Conservative and explicit: a dotted legal name
 *  ("Apple Inc. - SEC EDGAR registry"), a jurisdiction ("U.S."), an initial or a citation must not cut
 *  the summary short. Where the rule is genuinely ambiguous the longer candidate wins, because a summary
 *  with one extra clause is better than a summary that is only a company name. */
const SENTENCE_ABBREVIATIONS = new Set([
  // corporate forms, as they appear inside a legal name
  "inc", "ltd", "llc", "corp", "co", "plc", "lp", "llp", "pty", "gmbh", "sarl", "sarl",
  "s.a", "s.a.r.l", "s.a.b", "s.p.a", "sab", "a.g", "n.v", "b.v", "bhd", "sdn", "c.v",
  "k.k", "a.s", "o.y", "ab", "asa", "spa", "ag",
  // jurisdictions, references and titles
  "u.s", "u.k", "e.u", "u.s.a", "d.c", "no", "nos", "vs", "v", "e.g", "i.e", "cf",
  "mr", "ms", "mrs", "dr", "st", "jr", "sr", "fig", "approx", "est",
]);
/** A dotted acronym ("U.S", "S.A", "U.S.A", "e.g", "i.e") is an abbreviation wherever it appears.
 *  Deliberately narrow: it must be two or more single-letter groups and nothing else, so an ordinary
 *  word that happens to end in a dot is never excused. */
const DOTTED_ACRONYM = /^(?:[A-Za-z]\.){1,4}[A-Za-z]?$/;
export function firstSentenceOf(text: string): string {
  const t = text.trim();
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = t[i + 1];
    if (next !== undefined && !/\s/.test(next)) continue; // inside a number or a token
    if (ch === ".") {
      const before = (t.slice(0, i).split(/\s+/).pop() ?? "").replace(/^[(\[]/, "");
      if (/^[A-Za-z]$/.test(before)) continue; // an initial, or the first half of "U.S."
      if (SENTENCE_ABBREVIATIONS.has(before.toLowerCase())) continue;
      if (DOTTED_ACRONYM.test(before)) continue; // U.S, S.A, U.S.A, e.g, i.e
      const rest = t.slice(i + 1).trimStart();
      if (rest.startsWith("-") || rest.startsWith("\u2013") || rest.startsWith("\u2014")) continue; // "Inc. - more"
    }
    return t.slice(0, i + 1).trim();
  }
  return t;
}
export function envelope(
  intent: string,
  fields: Record<string, unknown>,
  receipt: Receipt,
  meta: { answer: string; verdict: string; confidence: number; source: string; omitCheckedAt?: boolean },
): Record<string, unknown> {
  const RESERVED = ["answer", "verdict", "confidence", "source", "checked_at", "receipt"];
  for (const key of RESERVED) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      throw new Error(`envelope field collides with reserved key: ${key}`);
    }
  }
  // A receipt that could not be stored is marked in the body, not only in a log: the answer stands,
  // and the sentence says so, so a reader (or a judge) is never told an audit trail exists when it
  // does not.
  // Two of the four fields every leading miner sends, added additively and only when the handler has not
  // set them: status carries the verdict word we already publish, and summary is the answer's own first
  // sentence, never a new one we compose. found and reason are per-handler, because only the handler
  // knows whether a record was matched and which limitation is the reason.
  const firstSentence = firstSentenceOf;
  const unstored = (receipt as { stored?: boolean }).stored === false;
  const storeError = (receipt as { store_error?: string }).store_error ?? "receipt storage failed";
  // A closed-vocabulary class in the sentence: a raw storage message can name a file path or a host.
  // The raw text stays in receipt_store_error, where a debugger can find it and a reader is not exposed.
  const answer = unstored
    ? `${meta.answer} The receipt for this answer could not be stored (the receipt store was unavailable); the answer stands without one.`
    : meta.answer;
  return {
    // Put the factual answer before potentially large lists. JSON field names,
    // numeric units, verification status and receipt evidence stay unchanged.
    answer,
    ...fields,
    verdict: meta.verdict,
    ...(fields.status === undefined ? { status: meta.verdict } : {}),
    ...(fields.summary === undefined ? { summary: firstSentence(meta.answer) } : {}),
    confidence: meta.confidence,
    source: meta.source,
    // One name for the timestamp, checked_at, on every route. A handler that reports its own as_of keeps
    // it as an alias for a deprecation window, and checked_at carries the same instant so the two can
    // never disagree.
    ...(meta.omitCheckedAt ? {} : { checked_at: typeof fields.as_of === "string" ? fields.as_of : new Date().toISOString() }),
    receipt,
    ...(unstored ? { receipt_stored: false, receipt_store_error: storeError } : {}),
  };
}
