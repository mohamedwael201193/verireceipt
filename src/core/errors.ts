
/** A refusal the caller can fix, whatever threw it. The status is read off any object rather than only an
 * ApiError, so a caller-shaped 4xx thrown as a plain error is refused rather than answered as a limitation.
 * 400-499 only: a 5xx is an upstream or internal failure and belongs to the answered path. */
export function isCallerRefusal(error: unknown): boolean {
  let status: unknown;
  try { status = (error as { status?: unknown } | null)?.status; } catch { status = undefined; }
  return typeof status === "number" && status >= 400 && status < 500;
}
export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterSec?: number;
  /** Internal fixed-vocabulary diagnostic label (which closed branch refused),
   * threaded to the refusal_param_class log line only. Set from string
   * literals in this codebase, never from request or upstream text, and never
   * serialized into the response: errorBody picks its fields explicitly. */
  logLabel?: string;
  /** Internal closed-vocabulary key/values for the refusal_param_class log line only; never serialized. Re-validated against fixed lists before logging. */
  logFields?: Record<string, string | number>;
  /** When set, the server sends this body verbatim instead of errorBody
   * (used by the ROUTE unavailable-envelope path, 2026-11-22). */
  responseBody?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (retryAfterSec !== undefined) {
      this.retryAfterSec = retryAfterSec;
    }
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

export function badRequest(code: string, message: string): ApiError {
  return new ApiError(400, code, message);
}

export function unprocessable(code: string, message: string, retryAfterSec?: number): ApiError {
  return new ApiError(422, code, message, retryAfterSec);
}

export function upstreamUnavailable(code: string, message: string): ApiError {
  return new ApiError(502, code, message);
}

/**
 * The upstream answered, and what it said was "I do not carry this identifier" (400/404/422 for the
 * slug, path or id we asked about). That is a fact about the identifier, not an outage: a handler that
 * can answer without the read should answer, because a 502 is read by the node as a miner error and
 * zeroes the row, while a low-confidence answer still scores. The status stays 502 so an uncaught one
 * behaves exactly as before; `isUpstreamRejectedIdentifier` is how a handler recognises it and answers.
 */
export function upstreamRejectedIdentifier(code: string, message: string, upstreamStatus: number): ApiError {
  const err = new ApiError(502, code, message) as ApiError & { __upstreamRejected?: boolean; __upstreamStatus?: number };
  err.__upstreamRejected = true;
  err.__upstreamStatus = upstreamStatus;
  return err;
}

export function isUpstreamRejectedIdentifier(err: unknown): err is ApiError {
  return err instanceof ApiError && (err as unknown as { __upstreamRejected?: boolean }).__upstreamRejected === true;
}

function errorNameFor(err: ApiError): string {
  // Derive the `error` label from the code (snake_case), not the status:
  // e.g. 400/RATE_LIMITED must be "rate_limited", not "invalid_params".
  // The three status names survive only as fallbacks when the code is empty.
  const fromCode = err.code
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase()
    .replace(/^_+|_+$/g, "");
  if (fromCode) return fromCode;
  if (err.status === 400) return "invalid_params";
  if (err.status === 422) return "unverifiable_input";
  if (err.status === 502) return "upstream_unavailable";
  return "upstream_unavailable";
}

export function errorBody(err: unknown): {
  error: string;
  code: string;
  message: string;
  retry_after_sec?: number;
} {
  if (err instanceof ApiError) {
    const body: { error: string; code: string; message: string; retry_after_sec?: number } = {
      error: errorNameFor(err),
      code: err.code,
      message: err.message,
    };
    if (err.retryAfterSec !== undefined) {
      body.retry_after_sec = err.retryAfterSec;
    }
    return body;
  }
  return { error: "upstream_unavailable", code: "INTERNAL", message: "internal error" };
}
