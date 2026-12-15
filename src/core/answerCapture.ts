/** What we actually said, recorded at the moment we said it (2026-12-15).
 *
 *  WHY THIS EXISTS: the receipt store proves the EVIDENCE - upstream URL, raw response sha256, the body itself - but it
 *  holds neither the request parameters nor the served answer text. Twice on 2026-12-15 that gap cost us the ability to
 *  audit our own output: we could not quote the epoch-197 weather sentence, and we could not say which chain a gas ask
 *  used without a second read. A receipt without its question and its answer is a photograph of the evidence with the
 *  claim torn off.
 *
 *  WHAT IT RECORDS: one row per answered request - the intent, the parameters as they arrived, the served sentence and
 *  which field carried it, the answer_class we logged, and the receipt id that proves the evidence behind it. The
 *  evidence sha256 is NOT copied here: it lives on the receipt row and the reader joins on receipt_id, so there is one
 *  authority for it rather than two that can disagree.
 *
 *  WHAT IT MUST NEVER DO: change an answer. Every path here is best effort and swallows its own failures; a capture that
 *  cannot be written is a missing audit row, never a failed request.
 */

/** The answer fields that carry a served sentence, in the order they are tried. Weather answers use `answer`, route
 *  answers carry `answer_detail`, and a body with neither is recorded with a null text rather than a guess. */
const ANSWER_FIELDS = ["answer", "answer_detail"] as const;

/** Caps, because one parameter can be a whole document: params to 4 KB, the sentence to 8 KB. A capped value is
 *  recorded WITH its flag rather than silently shortened. */
const MAX_PARAMS_BYTES = 4096;
const MAX_ANSWER_BYTES = 8192;

export interface AnswerCaptureRow {
  capture_id: string;
  intent: string;
  params_json: string;
  params_truncated: number;
  answer_field: string | null;
  answer_text: string | null;
  answer_truncated: number;
  answer_class_json: string | null;
  receipt_id: string | null;
  /** THREE STATES, because two of them look identical in a row: `written` when the answer carries a receipt id,
   *  `unstored` when the handler tried to store one and could not (the body says receipt_stored false, and unstoredReceipt
   *  has already deleted the id by then), `none` when the answer carries no receipt object at all. Without this, a measured
   *  answer whose receipt failed to store and an answer that measured nothing produce byte-identical rows, and the field
   *  that tells them apart is not stored anywhere. */
  receipt_state: string;
  served_at: string;
}

/** How long a capture is kept, and how many. The capture table is our AUDIT LOG, not a proof: pruning it costs fidelity on
 *  old rows and nothing else, and it is bounded so the table cannot grow without limit. It never touches miner_receipts -
 *  the evidence store holds proofs and is not pruned by anything here. */
export const ANSWER_CAPTURE_RETENTION_DAYS = 14;
export const ANSWER_CAPTURE_MAX_ROWS = 20000;

/** Cut to at most `max` BYTES without splitting a code point.
 *
 *  subarray(0, max) on the UTF-8 buffer splits a multi-byte character in half, and toString turns the remains into U+FFFD -
 *  three bytes of a character we never served, on top of the cap the value claims to respect. So the cut backs off to the
 *  last complete code point: UTF-8 continuation bytes are 10xxxxxx, and the first byte that is not one is the boundary. The
 *  stored text is then always a prefix of what we served, and never longer than the cap. */
function cap(value: string, max: number): { text: string; truncated: number } {
  const buf = Buffer.from(value, "utf8");
  if (buf.length <= max) return { text: value, truncated: 0 };
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: 1 };
}

function own(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d && "value" in d ? d.value : undefined;
}

/** Build the row from what the server already holds. Pure and total: it never throws and never reads anything outside
 *  its arguments, so the shape of a capture is testable without a database. */
export function buildAnswerCapture(input: {
  intent: string;
  query: unknown;
  payload: unknown;
  answerClass?: Record<string, unknown>;
  now?: string;
  id?: string;
}): AnswerCaptureRow {
  const params = (() => {
    try {
      const seen: Record<string, string> = {};
      if (input.query && typeof input.query === "object") {
        for (const [k, v] of Object.entries(input.query as Record<string, unknown>)) {
          if (typeof v === "string") seen[k] = v;
          else if (v === undefined || v === null) continue;
          else seen[k] = String(v);
        }
      }
      return JSON.stringify(seen);
    } catch { return "{}"; }
  })();
  // params_json is ALWAYS valid JSON. A cut JSON document is not JSON at all, so an over-long parameter set is stored as
  // an explicit wrapper carrying a capped prefix rather than as a truncated object that JSON.parse throws on.
  const cappedParams = cap(params, MAX_PARAMS_BYTES);
  const paramsJson = cappedParams.truncated === 0
    ? params
    : JSON.stringify({ truncated: true, prefix: cap(params, MAX_PARAMS_BYTES - 64).text });
  let answerField: string | null = null;
  let answerText: string | null = null;
  for (const field of ANSWER_FIELDS) {
    const v = own(input.payload, field);
    if (typeof v === "string" && v !== "") { answerField = field; answerText = v; break; }
  }
  const cappedAnswer = answerText === null ? { text: null as string | null, truncated: 0 } : cap(answerText, MAX_ANSWER_BYTES);
  const receipt = own(input.payload, "receipt");
  const receiptId = typeof own(receipt, "receipt_id") === "string" ? (own(receipt, "receipt_id") as string) : null;
  const receiptStored = own(input.payload, "receipt_stored");
  const receiptState = receiptId !== null ? "written" : receiptStored === false ? "unstored" : receipt !== undefined ? "unstored" : "none";
  return {
    capture_id: input.id ?? captureId(),
    intent: input.intent,
    params_json: paramsJson,
    params_truncated: cappedParams.truncated,
    answer_field: answerField,
    answer_text: cappedAnswer.text,
    answer_truncated: cappedAnswer.truncated,
    answer_class_json: input.answerClass ? JSON.stringify(input.answerClass) : null,
    receipt_id: receiptId,
    receipt_state: receiptState,
    served_at: input.now ?? new Date().toISOString(),
  };
}

let counter = 0;
function captureId(): string {
  counter = (counter + 1) % 1_000_000;
  return `cap_${Date.now().toString(36)}_${process.pid.toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Write the capture, best effort. Returns whether it was stored; the caller never branches on it, and nothing here can
 *  reject. */
export async function captureAnswer(
  input: Parameters<typeof buildAnswerCapture>[0] & { save: (row: AnswerCaptureRow) => Promise<void> },
): Promise<boolean> {
  try {
    const row = buildAnswerCapture(input);
    await input.save(row);
    return true;
  } catch (error) {
    try {
      console.info(JSON.stringify({ event: "answer_capture_not_stored", reason: error instanceof Error ? error.message.slice(0, 160) : "capture failed" }));
    } catch { /* observability never changes an answer */ }
    return false;
  }
}
