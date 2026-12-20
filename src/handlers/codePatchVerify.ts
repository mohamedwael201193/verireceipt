// CODE_PATCH_VERIFY_GENERAL — GET /v1/code-patch?patch=<owner/repo@ref | owner/repo#pr | GitHub URL>
//
// Zero-LLM. Verifies a patch by reading its real CI results from the
// GitHub API: check runs plus the combined commit status for the exact
// commit (a pull request resolves to its head SHA first). SHA-256
// receipt over the exact upstream response bodies.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/CODE_PATCH_VERIFY_GENERAL,
// read 2026-11-22): request patch (string — repository and commit, pull
// request or CI run); response conclusion (enum success/failure/
// cancelled/skipped/neutral/timed_out/pending), passed (scored bool),
// commit, pipeline.
//
// SOURCE: GitHub REST API, keyless and unauthenticated (60 req/hour per
// caller IP — named honestly when it bites). Two legs of the same API:
// /check-runs (modern checks) and /status (combined legacy commit
// statuses), because a repo can use either or both. No second provider
// is mixed in: CircleCI/GitLab read different pipelines, so this
// handler verifies GITHUB patches only and says so in its input errors.
//
// AGGREGATION DOCTRINE (blocking-first; skipped/neutral non-blocking alongside success; not a branch-protection verdict): any failing run or
// failing/error status => failure; any timed_out => timed_out; any
// still-running or queued check => pending; then cancelled, neutral,
// skipped. With at least one success and no blocking result, neutral/skipped
// are non-blocking, matching GitHub required-checks semantics. This does
// not inspect branch rules or prove mergeability. `passed` is true
// exactly when the aggregate conclusion is success. A commit with no
// checks and no statuses serves neutral with passed=false and says
// there is nothing to verify — never an invented pass.
import { createHash } from "node:crypto";
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { withAnswerClass } from "../core/answerClass";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { unmeasuredAnswer } from "../core/params";
import { queryFallback } from "../core/queryFallback";

const SOURCE_TIMEOUT_MS = 5000;
/** How many check-runs pages one ask may read. GitHub pages at 100, so three pages cover 300 runs; past that the
 *  coverage term reports the read as incomplete rather than pretending the reduced set is the whole history. */
const CHECK_RUNS_MAX_PAGES = 3;
const UA = "verireceipt-code-patch-verify";

const responseCache = new Map<string, { at: number; raw: string }>();
export function resetCodePatchCacheForTests(): void { responseCache.clear(); }
async function fetchText(url: string): Promise<string> {
  const cached = responseCache.get(url);
  if (cached && Date.now() - cached.at < 60000) return cached.raw;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": UA, Accept: "application/vnd.github+json" } });
    if (res.status === 404) throw unprocessable("PATCH_NOT_FOUND", "GitHub has no such repository, commit or pull request");
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      throw new ApiError(503, "GITHUB_RATE_LIMITED", `GitHub API refused the request (HTTP ${res.status}${remaining === "0" ? ", hourly unauthenticated quota exhausted" : ""}); retry later`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.text();
    if (responseCache.size >= 128) responseCache.delete(responseCache.keys().next().value!);
    responseCache.set(url, { at: Date.now(), raw });
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

/** Fixed-label class of a `patch` value: shape label and length bucket only.
 *  Never the value or any substring. Labels name the shape the input most
 *  resembles whether or not parsePatchRef accepts it. */
export function patchInputClass(raw: string | undefined): { patch_input_class: string; length_bucket: string } {
  const v = (raw ?? "").trim();
  let patch_input_class: string;
  if (!/[0-9A-Za-z]/.test(v)) patch_input_class = "empty_like";
  else if (/^https?:\/\//i.test(v)) {
    if (/^https?:\/\/github\.com\//i.test(v)) {
      if (/\/commit\//i.test(v)) patch_input_class = "github_url_commit";
      else if (/\/pull\//i.test(v)) patch_input_class = "github_url_pull";
      else if (/\/actions\/runs\//i.test(v)) patch_input_class = "github_url_run";
      else patch_input_class = "github_url_other";
    } else patch_input_class = "other_host_url";
  }
  else if (/^[0-9a-f]{7,40}$/i.test(v)) patch_input_class = "sha_only";
  else if (v.includes("/") && v.includes("@")) patch_input_class = "owner_repo_at";
  else if (v.includes("/") && v.includes("#")) patch_input_class = "owner_repo_hash";
  else if (/^[^/\s@#]+\/[^/\s@#]+\/?$/.test(v)) patch_input_class = "owner_repo_only";
  else if (/^[A-Za-z0-9._-]+$/.test(v)) patch_input_class = "bare_word";
  else patch_input_class = "other";
  return { patch_input_class, length_bucket: v.length <= 16 ? "<=16" : v.length <= 40 ? "17-40" : v.length <= 100 ? "41-100" : ">100" };
}

interface PatchRef { owner: string; repo: string; kind: "commit" | "pr" | "run" | "head"; ref: string }

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

export function parsePatchRef(input: string): PatchRef {
  const s = input.trim();
  let m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/commit\/([0-9a-fA-F]{7,40})\/?$/.exec(s);
  if (m) return checked(m[1], m[2], "commit", m[3]);
  m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d{1,10})\/?$/.exec(s);
  if (m) return checked(m[1], m[2], "pr", m[3]);
  m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/(\d{1,20})\/?$/.exec(s);
  if (m) return checked(m[1], m[2], "run", m[3]);
  m = /^([^/\s]+)\/([^/\s]+)\/commit\/([0-9a-fA-F]{7,40})$/.exec(s);
  if (m) return checked(m[1], m[2], "commit", m[3]);
  m = /^(?:https?:\/\/github\.com\/)?([^/\s]+)\/([A-Za-z0-9._-]{1,100})\/?$/.exec(s);
  if (m) return checked(m[1], m[2], "head", "HEAD");
  m = /^([^/\s]+)\/([^/\s]+)@([^\s#]{1,100})$/.exec(s);
  if (m) return checked(m[1], m[2], "commit", m[3]);
  m = /^([^/\s]+)\/([^/\s]+)#(\d{1,10})$/.exec(s);
  if (m) return checked(m[1], m[2], "pr", m[3]);
  throw badRequest("INVALID_PATCH", "patch must be owner/repo@commit-or-ref, owner/repo#pr-number, or a github.com commit or pull URL");
}
function checked(owner: string, repo: string, kind: "commit" | "pr" | "run" | "head", ref: string): PatchRef {
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo)) throw badRequest("INVALID_PATCH", "owner and repository must be GitHub name characters");
  return { owner, repo: repo.replace(/\.git$/i, "") || repo, kind, ref };
}

/** GitHub text that is not JSON is GitHub's fault: a closed bad-body error, not an internal fault. */
function githubJson(raw: string): any { try { return JSON.parse(raw); } catch { throw upstreamUnavailable("GITHUB_BAD_BODY", "GitHub body is not JSON"); } }
const NAME = "[A-Za-z0-9._-]{1,100}";
/** A strict spelling, or null. Never throws. */
function strictRef(s: string): PatchRef | null { try { return parsePatchRef(s); } catch { return null; } }
const trimToken = (t: string): string => t.replace(/^[\s"'`<([{]+/, "").replace(/[\s"'`>)\]},;:!?]+$/, "");
/** Every spelling callers send for one GitHub commit, pull request, run or repository.
 *  An explicit reference is only re-spelled, never guessed: a bare SHA, a bare PR number or free text with no repository is null,
 *  and so is a request that names two different references. */
export function extractPatchRef(raw: string): { ref: PatchRef | null; many: boolean } {
  const ck = (...a: Parameters<typeof checked>): PatchRef | null => { try { return checked(...a); } catch { return null; } };
  const whole = strictRef(raw);
  if (whole) return { ref: whole, many: false };
  const found = new Map<string, PatchRef>();
  const add = (r: PatchRef | null) => { if (r) found.set(`${r.owner}/${r.repo}/${r.kind}/${r.ref}`.toLowerCase(), r); };
  const tokens = raw.split(/\s+/).map(trimToken).filter(Boolean);
  for (const t0 of tokens) {
    let t = t0.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "").replace(/^(?:www\.)?github\.com\//i, "");
    const wasUrl = t !== t0 || /^github\.com\//i.test(t0);
    if (!wasUrl) { const at = strictRef(t); if (at && /[@#]/.test(t)) { add(at); continue; } }
    t = t.replace(/[?#].*$/, "").replace(/\/+$/, "");
    let m = new RegExp(`^(${NAME})/(${NAME})/(?:commit|commits)/([0-9a-fA-F]{7,40})(?:/.*)?$`).exec(t);
    if (m) { add(ck(m[1], m[2], "commit", m[3])); continue; }
    m = new RegExp(`^(${NAME})/(${NAME})/pull/(\\d{1,10})(?:/.*)?$`).exec(t);
    if (m) { add(ck(m[1], m[2], "pr", m[3])); continue; }
    m = new RegExp(`^(${NAME})/(${NAME})/actions/runs/(\\d{1,20})(?:/.*)?$`).exec(t);
    if (m) { add(ck(m[1], m[2], "run", m[3])); continue; }
    m = new RegExp(`^(${NAME})/(${NAME})/(?:tree|releases/tag)/(.{1,100})$`).exec(t);
    if (m && wasUrl) { add(ck(m[1], m[2], "commit", m[3])); continue; }
    m = new RegExp(`^(${NAME})/(${NAME})(?:@|#)[^\\s]+$`).exec(t);
    if (m) { add(strictRef(t)); continue; }
    m = new RegExp(`^(${NAME})/(${NAME})\\.git$`).exec(t);
    if (m && wasUrl) { add(ck(m[1], m[2].replace(/\.git$/, ""), "head", "HEAD")); continue; }
    if (wasUrl) { m = new RegExp(`^(${NAME})/(${NAME})$`).exec(t); if (m) add(ck(m[1], m[2], "head", "HEAD")); }
  }
  const prose = [
    [new RegExp(`(${NAME})/(${NAME})\\s+(?:commit|sha)\\s+([0-9a-fA-F]{7,40})(?![0-9A-Za-z])`, "i"), (m: RegExpExecArray) => ck(m[1], m[2], "commit", m[3])],
    [new RegExp(`(${NAME})/(${NAME})\\s+(?:pull(?:\\s+request)?|pr)\\s*#?\\s*(\\d{1,10})(?![0-9A-Za-z])`, "i"), (m: RegExpExecArray) => ck(m[1], m[2], "pr", m[3])],
    [new RegExp(`(?:pull(?:\\s+request)?|pr)\\s*#?\\s*(\\d{1,10})\\s+(?:in|of|on|for|from)\\s+(${NAME})/(${NAME})(?![0-9A-Za-z])`, "i"), (m: RegExpExecArray) => ck(m[2], m[3], "pr", m[1])],
    [new RegExp(`(?:commit|sha)\\s+([0-9a-fA-F]{7,40})\\s+(?:in|of|on|for|from)\\s+(${NAME})/(${NAME})(?![0-9A-Za-z])`, "i"), (m: RegExpExecArray) => ck(m[2], m[3], "commit", m[1])],
  ] as const;
  for (const [re, make] of prose) { const m = re.exec(raw); if (m) add(make(m as RegExpExecArray)); }
  // A second repository named in plain "owner/repo" form next to a reference ("octo/hello#12 in other/repo") is a second subject, never dropped.
  if (found.size === 1) {
    const only = [...found.values()][0], own = `${only.owner}/${only.repo}`.toLowerCase();
    const bare = raw.matchAll(new RegExp(`(?:^|\\s)(?:in|on|of|from|and|vs|versus|against|with)\\s+(${NAME})/(${NAME})(?![A-Za-z0-9._/@#-])`, "gi"));
    for (const b of bare) if (`${b[1]}/${b[2]}`.toLowerCase() !== own && ck(b[1], b[2], "head", "HEAD")) return { ref: null, many: true };
  }
  const all = [...found.values()];
  return { ref: all.length === 1 ? all[0] : null, many: all.length > 1 };
}

type Conclusion = "success" | "failure" | "cancelled" | "skipped" | "neutral" | "timed_out" | "pending";
const PRECEDENCE: Conclusion[] = ["failure", "timed_out", "pending", "cancelled", "success", "neutral", "skipped"];

export function aggregateConclusions(parts: Conclusion[]): Conclusion {
  if (!parts.length) return "neutral";
  for (const c of PRECEDENCE) if (parts.includes(c)) return c;
  return "neutral";
}

export function parseCheckRuns(raw: string): { conclusions: Conclusion[]; runs: { name: string; status: string; conclusion: string | null; url: string | null }[]; rawCount: number; totalCount: number } {
  const parsed = githubJson(raw) as { check_runs?: unknown };
  if (!Array.isArray(parsed.check_runs)) throw upstreamUnavailable("GITHUB_BAD_BODY", "check-runs body has no check_runs array");
  const every = (parsed.check_runs as Record<string, unknown>[]).map((r) => ({
    name: typeof r.name === "string" ? r.name : "(unnamed check)",
    status: typeof r.status === "string" ? r.status : "unknown",
    conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
    url: typeof r.html_url === "string" ? r.html_url : null,
    app: typeof (r.app as { slug?: unknown } | undefined)?.slug === "string" ? String((r.app as { slug?: unknown }).slug) : "",
    // created_at is the last fallback, and it is load-bearing rather than tidy: a queued run has neither
    // started_at nor completed_at, and an empty timestamp can never displace a real one, so without this an old
    // failure would win over a newer queued run and the answer would say FAILURE where the truth is PENDING -
    // the same class of defect as aggregating every run. GitHub sets created_at on every check run.
    startedAt: typeof r.started_at === "string" ? r.started_at : typeof r.completed_at === "string" ? r.completed_at : typeof r.created_at === "string" ? r.created_at : "",
  }));
  // LATEST RUN PER CHECK NAME (2026-12-18). A commit SHA accumulates check-runs for months: the check-runs
  // endpoint returns every run ever attached to it, not the state of its checks. Receipt
  // rcpt_PSWT0I0WK3CGBM37WOBNUZFS02 (actions/checkout@f548e57e, fetched 2026-12-18T14:08:49.836Z, raw sha256
  // a9b17a77fb68fc4a944e6afbf279197c35acb17e498d482b785f27e21f144c4f) carried 100 runs under 8 names: 11
  // Dependabot failures from 2026-07-28..08-10 and 89 successes, the newest of them 2026-12-15. Aggregating
  // every run reported FAILURE for a commit whose checks were all green, which is what GitHub's own checks page
  // shows - the latest run per name. So reduce to the latest run per (name, app) before aggregation.
  // A QUEUED RUN WINS ON ITS created_at, AND A RUN WITH NO TIMESTAMP AT ALL LOSES ON PURPOSE. The chain is
  // started_at, else completed_at, else created_at: a run that has not started carries neither of the first two, so
  // without created_at an old failure would survive the very reduction that exists to remove it and the answer would
  // say FAILURE where the truth is PENDING. But a run with NO timestamp of any kind is not evidence of anything, and
  // letting it displace a real reading would hide a failure behind a phantom - so the empty string sorts below every
  // ISO date and such a run never wins. Both halves are pinned by tests: the created_at case and the no-timestamp
  // case. Note that the pinned evidence has started_at and completed_at on all 100 runs and no created_at at all,
  // which is why the queued-run case is a rule test rather than an instance test.
  const latest = new Map<string, (typeof every)[number]>();
  for (const run of every) {
    const key = `${run.name}\u0000${run.app}`;
    const seen = latest.get(key);
    if (seen === undefined || run.startedAt > seen.startedAt) latest.set(key, run);
  }
  const runs = [...latest.values()];
  const conclusions: Conclusion[] = runs.map((r) => {
    if (r.status !== "completed") return "pending";
    if (r.conclusion === "success") return "success";
    if (r.conclusion === "failure" || r.conclusion === "startup_failure" || r.conclusion === "action_required") return "failure";
    if (r.conclusion === "timed_out") return "timed_out";
    if (r.conclusion === "cancelled") return "cancelled";
    if (r.conclusion === "skipped") return "skipped";
    return "neutral";
  });
  // rawCount is what this body carried before the reduction; totalCount is what the endpoint says exists. PAGINATION
  // COVERAGE IS A PROPERTY OF THE RAW PAGE, NEVER OF THE REDUCED SET: comparing total_count against the reduced count
  // calls every commit with more than one run per name "incomplete" and forces its conclusion to pending, which is
  // what this branch did before the count was taken from the page.
  const rawCount = every.length;
  const declared = Number((parsed as { total_count?: unknown }).total_count ?? rawCount);
  return { conclusions, runs, rawCount, totalCount: Number.isFinite(declared) ? declared : rawCount };
}

export function parseCommitStatus(raw: string): { conclusions: Conclusion[]; state: string; contexts: { context: string; state: string }[] } {
  const parsed = githubJson(raw) as { state?: unknown; statuses?: unknown };
  const statuses = Array.isArray(parsed.statuses) ? parsed.statuses as Record<string, unknown>[] : [];
  const conclusions: Conclusion[] = statuses.map((s) => {
    const st = typeof s.state === "string" ? s.state : "";
    if (st === "success") return "success";
    if (st === "failure" || st === "error") return "failure";
    return "pending";
  });
  // AN EMPTY STATUS LIST READS AS "none" RATHER THAN GITHUB'S "pending", and this is PROPHYLACTIC: the only caller
  // reads conclusions, contexts and contexts.length, never state, so it changes no answer today. What it changes is
  // the parsed value itself - GitHub answers state=pending for a commit with no statuses at all, which is a lie
  // about a settled commit, and a future consumer that did branch on state would inherit it. No parallel boolean
  // for it: state is the field such a consumer would read, and a flag nothing reads is a trap.
  return { conclusions, state: statuses.length === 0 ? "none" : typeof parsed.state === "string" ? parsed.state : "", contexts: statuses.map((s) => ({ context: typeof s.context === "string" ? s.context : "(unnamed status)", state: typeof s.state === "string" ? s.state : "unknown" })) };
}

export const INTENT = "CODE_PATCH_VERIFY_GENERAL";

const PATCH_EMPTY = { conclusion: null, passed: null, commit: null, pipeline: null };
function patchUnmeasured(code: string, reason: string, raw?: string): Promise<Record<string, unknown>> {
  return unmeasuredAnswer(INTENT, code, reason, PATCH_EMPTY).then((out) => raw === undefined ? out : withAnswerClass(out, INTENT, patchInputClass(raw)));
}
/** GITHUB'S 404 ON AN EXACT REFERENCE IS A MEASUREMENT, NOT A MISS (2026-12-20). A refusal that is a COMPLETE
 *  measurement becomes a 200 carrying that measurement; a refusal that rests on a partial or ranked read stays a
 *  refusal. This is the exact case: one repository, one commit/pull/run identifier, asked directly, answered 404.
 *  It is used ONLY for that identifier fetch - a 404 on a check-runs or status sub-read is not a statement that the
 *  commit does not exist, and must never produce this answer. */
async function patchNotFoundMeasured(owner: string, repo: string, kind: string, reference: string, url: string): Promise<Record<string, unknown>> {
  const what = kind === "pr" ? "pull request" : kind === "run" ? "Actions run" : "commit";
  const evidence = JSON.stringify({ http_status: 404, source_url: url, requested: `${owner}/${repo} ${what} ${reference}`, observation: "GitHub answered 404 for this exact reference; no CI result exists to read" });
  const receipt = makeReceipt(INTENT, url, evidence, "GitHub HTTP 404 on an exact reference");
  try { await saveReceipt(receipt, evidence); } catch { return patchUnmeasured("PATCH_NOT_FOUND", FAILURE_REASONS.PATCH_NOT_FOUND); }
  return envelope(INTENT, {
    conclusion: "not_found",
    measured: true,
    patch_exists: false,
    repository: `${owner}/${repo}`,
    reference_kind: what,
    reference,
    source_url: url,
  }, receipt, {
    answer: `GitHub has no ${what} ${reference} in ${owner}/${repo}: the exact reference was requested and GitHub answered 404, so no CI result exists to read. This says nothing about other references.`,
    verdict: "not_found",
    confidence: 1.0,
    source: "GitHub REST API (HTTP 404 on an exact reference)",
  });
}

const FAILURE_REASONS: Record<string, string> = {
  PATCH_NOT_FOUND: "GitHub has no repository, commit, pull request or run matching that reference, so no CI result was read",
  GITHUB_RATE_LIMITED: "GitHub's unauthenticated API refused the request (rate limit), so no CI result was read",
  GITHUB_UNREACHABLE: "GitHub could not be reached, so no CI result was read",
  GITHUB_BAD_BODY: "GitHub returned a response that could not be matched to the requested commit, so no CI result was read",
  INTERNAL_FAULT: "an internal fault stopped the read before any CI result was obtained, so nothing was measured",
  RECEIPT_PERSIST_FAILED: "the CI result could not be evidenced because the receipt could not be stored, so no result is claimed",
};
export async function handleCodePatchVerify(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try {
    return await verifyCodePatch(query ?? {});
  } catch (error) {
    const known = error instanceof ApiError && Object.prototype.hasOwnProperty.call(FAILURE_REASONS, error.code) ? error.code : null;
    if (known === null) { try { console.warn(JSON.stringify({ event: "code_patch_internal_fault", code: error instanceof ApiError ? error.code : "unexpected" })); } catch { /* observability never changes a response */ } }
    const code = known ?? "INTERNAL_FAULT";
    return patchUnmeasured(code, FAILURE_REASONS[code]);
  }
}
/** A GitHub read that failed. A 404 means the reference does not exist, which is a fact about the
 *  request; saying "GitHub could not be reached" about it was a wrong statement in the answer. */
function githubLookupError(err: unknown, what: string): never {
  const status = err && typeof err === "object" && "status" in err ? (err as { status?: unknown }).status : undefined;
  if (status === 404) throw upstreamUnavailable("PATCH_NOT_FOUND", `GitHub has no ${what} matching that reference`);
  if (err instanceof ApiError) throw err;
  throw upstreamUnavailable("GITHUB_UNREACHABLE", `GitHub ${what} lookup failed: ${err instanceof Error ? err.message : "unknown error"}`);
}
async function verifyCodePatch(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  query = queryFallback(query, "patch", (text) => text);
  const raw = typeof query.patch === "string" ? query.patch : undefined;
  if (!raw?.trim()) return patchUnmeasured("MISSING_PATCH", "no patch reference was supplied, so no CI result was read; send owner/repo@commit, owner/repo#pr or a github.com commit, pull or Actions URL");
  const { ref, many } = extractPatchRef(raw);
  if (many) return patchUnmeasured("MULTIPLE_PATCH", "the request names more than one GitHub commit, pull request or run, so no single CI result was read; send exactly one", raw);
  if (!ref) return patchUnmeasured("UNRESOLVED_PATCH", "the input does not resolve to a GitHub repository, commit, pull request or Actions run, so no CI result was read", raw);
  const base = `https://api.github.com/repos/${ref.owner}/${ref.repo}`;
  let sha = ref.ref;
  let prRaw: string | null = null;
  let prUrl: string | null = null;
  if (ref.kind !== "commit" || !/^[0-9a-f]{40}$/i.test(ref.ref)) {
    const prApi = ref.kind === "pr" ? `${base}/pulls/${ref.ref}` : ref.kind === "run" ? `${base}/actions/runs/${ref.ref}` : `${base}/commits/${encodeURIComponent(ref.kind === "head" ? "HEAD" : ref.ref)}`;
    try { prRaw = await fetchText(prApi); }
    catch (err: unknown) {
      // fetchText turns GitHub's 404 into PATCH_NOT_FOUND, so the code is the signal here, not the status.
      // Only this exact-identifier read earns the measured answer. Everything else keeps the old path.
      if (err instanceof ApiError && err.code === "PATCH_NOT_FOUND") return patchNotFoundMeasured(ref.owner, ref.repo, ref.kind, ref.ref, prApi);
      githubLookupError(err, "repository, commit, pull request or run");
    }
    const pr = githubJson(prRaw) as { head?: { sha?: unknown }; head_sha?: unknown; sha?: unknown; html_url?: unknown };
    const resolvedSha = ref.kind === "pr" ? pr.head?.sha : ref.kind === "run" ? pr.head_sha : pr.sha;
    if (typeof resolvedSha !== "string" || !/^[0-9a-f]{40}$/i.test(resolvedSha)) {
      throw upstreamUnavailable("GITHUB_BAD_BODY", "pull response has no head SHA");
    }
    sha = resolvedSha;
    prUrl = typeof pr.html_url === "string" ? pr.html_url : null;
  }
  const checksUrl = `${base}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`;
  const statusUrl = `${base}/commits/${encodeURIComponent(sha)}/status`;
  const [firstChecksRaw, statusRaw] = await Promise.all([
    fetchText(checksUrl).catch((err: unknown) => githubLookupError(err, "check-runs read")),
    fetchText(statusUrl).catch((err: unknown) => githubLookupError(err, "commit-status read")),
  ]);
  // PAGINATION (2026-12-18). One page is not the commit's history: the pinned evidence has total_count 105 with 100
  // runs on page one, so a single-page read is genuinely incomplete for the commit this branch exists to fix - and
  // forcing pending on that honest incompleteness would answer PENDING on a commit whose checks are all green, which
  // is no better than the FAILURE it replaces. So follow the pages while the endpoint says more exist, capped at
  // CHECK_RUNS_MAX_PAGES inside the existing per-fetch timeout, and let the coverage flag fall out of what was
  // actually read. What is stored as evidence is the concatenation of the pages read, not one page pretending to be
  // the whole history.
  const firstParsed = githubJson(firstChecksRaw) as { total_count?: unknown; check_runs?: unknown };
  const declaredTotal = Number(firstParsed.total_count ?? (Array.isArray(firstParsed.check_runs) ? firstParsed.check_runs.length : 0));
  let collected: unknown[] = Array.isArray(firstParsed.check_runs) ? firstParsed.check_runs : [];
  const pagesRead = [checksUrl];
  // THE ADDITIONAL PAGES ARE KEPT AS SERVED, SEPARATELY. The receipt's raw_bodies.check_runs must stay the body GitHub
  // returned for page one, byte for byte, or the field named "raw" stops meaning what every receipt claim rests on: a
  // verifier has to be able to re-fetch that URL and hash the same bytes. The merged view below is for PARSING only;
  // what is stored is the pages themselves, each labelled with the URL it came from.
  const additionalPages: { url: string; body: string }[] = [];
  let checksRaw = firstChecksRaw;
  while (Number.isFinite(declaredTotal) && collected.length < declaredTotal && pagesRead.length < CHECK_RUNS_MAX_PAGES) {
    const pageUrl = `${checksUrl}&page=${pagesRead.length + 1}`;
    const moreRaw = await fetchText(pageUrl).catch((err: unknown) => githubLookupError(err, "check-runs read"));
    pagesRead.push(pageUrl);
    const more = githubJson(moreRaw) as { check_runs?: unknown };
    const batch = Array.isArray(more.check_runs) ? more.check_runs : [];
    if (batch.length === 0) break;
    collected = [...collected, ...batch];
    additionalPages.push({ url: pageUrl, body: moreRaw });
    checksRaw = JSON.stringify({ total_count: declaredTotal, check_runs: collected });
  }
  const statusSha = githubJson(statusRaw)?.sha;
  if (typeof statusSha === "string" && statusSha.toLowerCase() !== sha.toLowerCase()) throw upstreamUnavailable("GITHUB_BAD_BODY", "commit status SHA does not match resolved commit");
  const checks = parseCheckRuns(checksRaw);
  const status = parseCommitStatus(statusRaw);
  // Coverage is fetched-versus-declared on the RAW page, never declared-versus-reduced: the reduced set is the answer, not the evidence of what was read.
  const incomplete = checks.totalCount > checks.rawCount || Number(githubJson(statusRaw)?.total_count ?? status.contexts.length) > status.contexts.length;
  const conclusion = aggregateConclusions([...checks.conclusions, ...status.conclusions, ...(incomplete ? ["pending" as Conclusion] : [])]);
  const passed = conclusion === "success";
  const fetchedAt = new Date(Math.min(...[...pagesRead, statusUrl].map(u => responseCache.get(u)?.at ?? Date.now()))).toISOString();
  const pipeline = checks.runs.find((r) => r.url)?.url
    ?? prUrl
    ?? `https://github.com/${ref.owner}/${ref.repo}/commit/${sha}/checks`;
  const checksFound = checks.runs.length + status.contexts.length;
  const evidence = JSON.stringify({ patch: raw.trim(), resolved: { owner: ref.owner, repo: ref.repo, kind: ref.kind, commit: sha },
    as_of: fetchedAt, conclusion, checks_found: checksFound,
    source_policy: "GitHub REST API, unauthenticated keyless (60 requests/hour per caller IP); check runs plus combined commit status, blocking-first aggregation; success plus skipped/neutral passes only with at least one success and no failure, timeout, pending or cancelled result; branch protection rules not inspected",
    raw_bodies: { pull: prRaw, check_runs: firstChecksRaw, ...(additionalPages.length ? { check_runs_additional_pages: additionalPages } : {}), commit_status: statusRaw }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, checksUrl, evidence, "GitHub check runs + combined commit status, blocking-first conclusion; skipped/neutral non-blocking only alongside success; never averaged");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const runList = [...checks.runs.map((r) => `${r.name}: ${r.status}${r.conclusion ? "/" + r.conclusion : ""}`),
    ...status.contexts.map((c) => `${c.context}: ${c.state}`)].join("; ");
  const answerBody = checksFound === 0
    ? `${ref.owner}/${ref.repo}@${sha}: no CI check runs and no commit statuses exist — there is nothing to verify. Conclusion: neutral; the patch is NOT verified as passing.`
    : `${ref.owner}/${ref.repo}@${sha}: conclusion ${conclusion.toUpperCase()} (${passed ? "checks passed" : "checks did not pass"}). ` +
      `${incomplete ? "Coverage is paginated and incomplete within the three-call budget; no all-green pass is asserted. " : ""}${checksFound} check(s)/status(es), blocking-first aggregation; success plus skipped/neutral passes only with at least one success and no failure, timeout, pending or cancelled result; branch protection rules not inspected: ${runList}. ` +
      (conclusion === "pending" ? "Some checks are still running; this is the state at fetch time, not a final result. " : "") +
      "Source: GitHub API (check runs + combined commit status); responses may be cached for up to60 seconds.";
  return envelope(INTENT, { conclusion, passed, commit: sha, pipeline }, receipt, {
    omitCheckedAt: true,
    answer: `passed=${passed}; conclusion=${conclusion}; failing checks: ${[...checks.runs.filter(r => ["failure", "startup_failure", "action_required", "timed_out"].includes(r.conclusion ?? "")).map(r => r.name), ...status.contexts.filter(c => ["failure", "error"].includes(c.state)).map(c => c.context)].join(", ") || "none reported"}. ${ref.kind === "head" ? "Bare repository resolved to default-branch HEAD. " : ""}${answerBody}`,
    // "verified" means the SOURCES confirm this answer — a confirmed CI
    // failure is a verified answer too. The conclusion field carries
    // pass/fail; verdict carries source confidence only.
    verdict: "verified",
    confidence: conclusion === "pending" ? 0.7 : 0.9,
    source: `${checksUrl} + ${statusUrl}${prUrl ? ` + ${prUrl}` : ""}; GitHub API unauthenticated; blocking-first; skipped/neutral non-blocking alongside success; not a branch-protection verdict; fetched ${fetchedAt}`,
  });
}
