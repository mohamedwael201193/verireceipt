// SECURITY_REVIEW_GENERAL free text: six declared pattern checks over code the caller supplied.
//
// This is not a scanner and it is not a code audit. Each check names one construct and one safe form, so a match is a
// pattern that is literally present in the text (and is quoted back in the finding), and a clean text is the absence of
// those six patterns rather than a claim that the code is safe. Nothing here resolves a dependency, executes the text
// or reaches the network: the checks read the string the caller sent.
//
// The count this produces is a count of matched patterns. That is a different quantity from the count of active
// advisory records the package path serves, which is why every answer carries `count_kind`. The contract for this
// intent declares vulnerability_count as "Number of known vulnerabilities or weaknesses found", so a count of matched
// weaknesses is the field's own meaning; count_kind says which kind of weakness was counted.
//
// Two shapes are refused rather than answered. Solidity source, because none of these six constructs covers a
// reentrancy-shaped defect and a count of 0 there would be a zero this module cannot defend. And any text that is not
// demonstrably code, because a question that mentions a function name is not a snippet: "is bcrypt safe for passwords"
// must never be answered with a clean verdict.
//
// The two string checks follow one variable, no further. An assignment that assembles a string from a value is
// remembered by name, and a later execute/os.system/child_process call on that name is a finding. That is the whole
// model: a name-to-one-assignment map and a list of sinks. Where the map cannot say what reaches the sink - the name is
// never assigned in the text (a parameter), assigned twice, assigned from another name, or built from itself in a loop
// - the check reports `not_run` and the answer is unverified with that check named. A count of 0 therefore means every
// applicable check ran and found nothing; a text this module cannot follow never comes back Secure.

export const TEXT_CHECKS = [
  'SHELL_INJECTION',
  'SQL_CONCAT',
  'UNSAFE_DESERIALISATION',
  'PATH_TRAVERSAL',
  'HTML_INJECTION',
  'WEAK_PASSWORD_HASH',
] as const;

export type TextCheckName = (typeof TEXT_CHECKS)[number];

/** Declared order, most serious first: the contract asks for issues in that order. */
const SEVERITY: Record<TextCheckName, number> = {
  SHELL_INJECTION: 1, SQL_CONCAT: 1, UNSAFE_DESERIALISATION: 1, PATH_TRAVERSAL: 1,
  HTML_INJECTION: 2, WEAK_PASSWORD_HASH: 2,
};

export interface TextFinding {
  check: TextCheckName;
  cwe: string;
  line: number;
  quote: string;
  why: string;
  /** For a finding reached through a variable: the line that assembled the string. */
  tainted_at?: number;
}

export type TextCheckResult =
  | { kind: 'checked'; findings: TextFinding[]; checks_run: TextCheckName[]; checks_not_run: TextCheckName[] }
  | { kind: 'solidity' }
  | { kind: 'not_code' };

/** One line's outcome: a finding, a check that could not be evaluated, or nothing. */
type LineResult = TextFinding | { notRun: TextCheckName } | null;

const MAX_LINES = 200;
const QUOTE_MAX = 200;

/** The matched line as it will be quoted back: control characters folded, whitespace collapsed, length bounded. */
function quote(line: string): string {
  const clean = line.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > QUOTE_MAX ? `${clean.slice(0, QUOTE_MAX)}...` : clean;
}

/** The line with every quoted literal blanked out, character for character, so an operator test reads code and not
 * string contents: a "%" inside 'printf "%s"' is a format directive in a constant, not interpolation. The result has
 * the same length as the input, which is what lets a comment position found here be applied to the original line. */
function stripLiterals(line: string): string {
  let out = '';
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') { out += '  '; i++; continue; }
      if (c === q) q = null;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; out += ' '; continue; }
    out += c;
  }
  return out;
}

/** The line cut where its literal-stripped copy shows a trailing comment begins, so an allowlist named in a comment is
 * not mistaken for a guard, and a "//" inside a string cannot swallow the code that follows it. */
function stripComment(line: string): string {
  const code = stripLiterals(line);
  const m = /(^|\s)(\/\/|#)/.exec(code);
  return m ? line.slice(0, m.index + m[1].length) : line;
}

/** A string assembled from a value with the + operator, in either order. */
function concatOfValue(line: string): boolean {
  return /["'`]\s*["'`]?\s*\+\s*[A-Za-z_$]/.test(line) || /[A-Za-z0-9_$\]\)]\s*\+\s*["'`]/.test(line);
}

/** Whether an expression assembles a string from a value: concatenation, an f-string, .format(, a template literal
 * with an interpolation, or the % operator applied to the code rather than to a constant. */
function interpolation(expr: string): boolean {
  const code = stripLiterals(expr);
  return concatOfValue(expr) || /\bf["'`][^"'`]*\{/.test(expr) || /\.format\s*\(/.test(code)
    || /`[^`]*\$\{/.test(expr) || /%\s*[(\w]/.test(code);
}

/** The raw text of the first argument of the call whose "(" ends at index `open`, stopping at the matching close or at
 * a top-level comma. Only the first argument is ever tested: a concatenated LIKE pattern bound inside a parameter
 * tuple is correctly parameterized and must not score. */
function firstArgument(line: string, open: number): string {
  let depth = 1;
  let q: string | null = null;
  let i = open;
  for (; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (!depth) break; }
    else if (c === ',' && depth === 1) break;
  }
  return line.slice(open, i);
}

/** The one variable the checks follow: its single assignment, and whether that assignment assembled a string. */
interface Taint { state: 'tainted' | 'clean' | 'unresolved'; line: number; quote: string }

const ASSIGN = /(?:^\s*|[:;]\s*)([A-Za-z_$][\w$]*)\s*=(?![=>])/;
const ACCUMULATE = /(?:^\s*|[:;]\s*)([A-Za-z_$][\w$]*)\s*\+=/;

/** One pass over the text, remembering for each assigned name whether the value it holds was assembled from a value.
 * Everything this cannot settle is recorded as unresolved, which is what makes the sink checks report not_run. */
function buildTaint(lines: string[]): Map<string, Taint> {
  const map = new Map<string, Taint>();
  lines.forEach((line, i) => {
    const n = i + 1;
    const code = stripComment(line);
    const stripped = stripLiterals(code);
    const acc = ACCUMULATE.exec(stripped);
    if (acc) { map.set(acc[1], { state: 'unresolved', line: n, quote: quote(line) }); return; }
    const m = ASSIGN.exec(stripped);
    if (!m) return;
    const name = m[1];
    const rhs = code.slice(m.index + m[0].length);
    const rhsCode = stripLiterals(rhs).replace(/;\s*$/, '').trim();
    const mark = (state: Taint['state']) => map.set(name, { state, line: n, quote: quote(line) });
    // A second assignment to the same name: one value per name cannot say which one reaches the sink.
    if (map.has(name)) { mark('unresolved'); return; }
    // Built from itself (an accumulation inside a loop), or from another name (a second hop).
    if (new RegExp(`\\b${name}\\b`).test(rhsCode)) { mark('unresolved'); return; }
    if (/^[A-Za-z_$][\w$]*$/.test(rhsCode)) { mark('unresolved'); return; }
    mark(interpolation(rhs) ? 'tainted' : 'clean');
  });
  return map;
}

/** A database call. The receiver is not required to be a name: db.cursor().execute(...) is the ordinary DB-API shape,
 * and a bare execute(...) is the same call with the receiver on another line. */
const SQL_SINK = /\.\s*(?:execute|executemany|query|raw)\s*\(|\b(?:execute|executemany)\s*\(/;
const SHELL_CALL = /\b(?:os\.system|subprocess\.[A-Za-z_]\w*|child_process\.(?:exec|execSync|execFile))\s*\(/;

/** What the sink's first argument resolves to: a finding, a check that could not run, or nothing. */
function resolveSinkArgument(line: string, n: number, arg: string, taint: Map<string, Taint>,
  check: TextCheckName, cwe: string, why: string, whyVia: (name: string, at: number) => string): LineResult {
  if (interpolation(arg)) return { check, cwe, line: n, quote: quote(line), why };
  // The call's opening paren ends the line: the argument is wrapped onto the next one and this does not see it. That is
  // not a constant and it is not clean, so the check reports that it did not run.
  if (!arg.trim()) return { notRun: check };
  const argCode = stripLiterals(arg).replace(/;\s*$/, '').trim();
  if (!argCode) return null;
  if (/^[A-Za-z_$][\w$]*$/.test(argCode)) {
    const t = taint.get(argCode);
    if (!t || t.state === 'unresolved') return { notRun: check };
    if (t.state === 'tainted') return { check, cwe, line: n, quote: quote(line), why: whyVia(argCode, t.line), tainted_at: t.line };
    return null;
  }
  // A literal is a constant query or command, which the checks ran on and found clean. Anything else - a call, a
  // member expression, a built-up value - is an expression this does not follow, and not following it is not clean.
  if (/^["'`]/.test(argCode)) return null;
  return { notRun: check };
}

/** A query string assembled from a value instead of binding it. The safe form is a placeholder inside the literal with
 * a separate parameter argument: ("... name = %s", (name,)). The unsafe forms are concatenation, an f-string, .format,
 * and the % operator applied to the literal: ("... name = '%s'" % name) is a string-formatted injection and is a
 * finding even though the literal carries a %s, because the value is formatted into the string, not bound to it. */
function checkSql(line: string, n: number, taint: Map<string, Taint>): LineResult {
  const code = stripComment(line);
  // The sink is looked for in the code, not in the text: a call named inside a string is a log line about a call, not a
  // call. The argument is then read from the original line, and stripping preserves length so the index carries over.
  const m = SQL_SINK.exec(stripLiterals(code));
  if (!m) return null;
  const arg = firstArgument(code, m.index + m[0].length);
  return resolveSinkArgument(line, n, arg, taint, 'SQL_CONCAT', 'CWE-89',
    'a SQL string is assembled from a value rather than bound as a parameter',
    (name, at) => `the query text held in ${name} was assembled from a value at line ${at} and handed to the database`);
}

/** A shell command built from a value. The safe form is an argument list with shell=False, and a constant command with
 * shell=True is not a finding: there is nothing in it to interpolate. */
function checkShell(line: string, n: number, taint: Map<string, Taint>): LineResult {
  const code = stripComment(line);
  const bare = stripLiterals(code);
  if (/shell\s*=\s*False/.test(bare)) return null;
  const call = SHELL_CALL.exec(bare);
  if (!call) return null;
  if (!/\bshell\s*=\s*True/.test(bare) && !/os\.system|child_process\./.test(call[0])) return null;
  const arg = firstArgument(code, call.index + call[0].length);
  return resolveSinkArgument(line, n, arg, taint, 'SHELL_INJECTION', 'CWE-78',
    'a command string is built from a value and handed to a shell',
    (name, at) => `the command held in ${name} was assembled from a value at line ${at} and handed to a shell`);
}

/** A password hashed with md5 or sha1. The safe form is bcrypt, argon2, scrypt or pbkdf2. */
function checkWeakHash(line: string, n: number): LineResult {
  if (/\b(bcrypt|argon2|scrypt|pbkdf2)\b/i.test(line)) return null;
  if (!/\b(hashlib\.)?(md5|sha1)\s*\(/i.test(line)) return null;
  if (!/\b(password|passwd|pwd|passphrase)\b/i.test(line)) return null;
  return { check: 'WEAK_PASSWORD_HASH', cwe: 'CWE-916', line: n, quote: quote(line),
    why: 'a password is hashed with a fast digest instead of a password-hashing function' };
}

/** A serialised blob from outside is deserialised by a format that can construct objects. The safe form is json. */
function checkDeserialisation(line: string, n: number): LineResult {
  const pickle = /\b(pickle|cPickle|marshal)\.loads?\s*\(/.test(line);
  const yaml = /\byaml\.load\s*\(/.test(line) && !/SafeLoader/.test(line);
  if (!pickle && !yaml) return null;
  return { check: 'UNSAFE_DESERIALISATION', cwe: 'CWE-502', line: n, quote: quote(line),
    why: 'untrusted bytes are deserialised by a format that can construct arbitrary objects' };
}

/** Untrusted text written into the document as markup. The safe form is textContent or innerText. A comparison or a
 * read of innerHTML is not a write, so the assignment operator is matched as = and never as == or ===. */
function checkHtml(line: string, n: number): LineResult {
  if (!/\.(innerHTML|outerHTML)\s*=(?!=)/.test(line) && !/document\.write\s*\(/.test(line)) return null;
  return { check: 'HTML_INJECTION', cwe: 'CWE-79', line: n, quote: quote(line),
    why: 'a value is written as markup rather than as text' };
}

/** A request-derived path segment joined into a filesystem path with no basename and no allowlist. The guard has to be
 * in the code: an allowlist named in a trailing comment is not a guard. */
function checkPath(line: string, n: number): LineResult {
  const code = stripComment(line);
  if (!/\b(path\.join|sendFile|readFile|createReadStream)\s*\(/.test(code)) return null;
  if (/\bbasename\s*\(/.test(code) || /\b(allowlist|whitelist|ALLOWED|SAFE_ROOT)\b/.test(code)) return null;
  if (!/\b(req|request|q|ctx|event)\.(query|params|body|args)\b|\bquery\.\w+/.test(code)) return null;
  return { check: 'PATH_TRAVERSAL', cwe: 'CWE-22', line: n, quote: quote(line),
    why: 'a request-derived segment is joined into a filesystem path with nothing constraining it' };
}

/** Run every check over every line. A check that finds no construct has run and found nothing; a check is reported as
 * not run when it could not be evaluated, which is Solidity source, no code present, or a sink whose argument the
 * one-variable map cannot resolve. Findings are returned most serious first, the order the contract asks for in
 * issues. */
export function runTextChecks(text: string): TextCheckResult {
  if (isSolidity(text)) return { kind: 'solidity' };
  if (!looksLikeCode(text)) return { kind: 'not_code' };
  const lines = text.split(/\r?\n/).slice(0, MAX_LINES);
  const taint = buildTaint(lines);
  const findings: TextFinding[] = [];
  const notRun = new Set<TextCheckName>();
  lines.forEach((line, i) => {
    const n = i + 1;
    for (const found of [checkSql(line, n, taint), checkShell(line, n, taint), checkWeakHash(line, n),
      checkDeserialisation(line, n), checkHtml(line, n), checkPath(line, n)]) {
      if (!found) continue;
      if ('notRun' in found) notRun.add(found.notRun);
      else findings.push(found);
    }
  });
  findings.sort((a, b) => SEVERITY[a.check] - SEVERITY[b.check] || a.line - b.line);
  return { kind: 'checked', findings, checks_run: TEXT_CHECKS.filter((c) => !notRun.has(c)), checks_not_run: [...notRun] };
}

/** Solidity source. Refused rather than checked: the six constructs here do not cover it. */
export function isSolidity(text: string): boolean {
  return /pragma\s+solidity|\bsolidity\b|\bmsg\.sender\b|\buint\d{2,3}\b|\bcontract\s+[A-Z]\w*\s*\{/i.test(text);
}

/** Whether the text is a statement of code rather than a sentence about code. A question is never a snippet, even
 * when it names a function: the caller asked something, and answering with a count of 0 would be inventing a review
 * nobody asked for. When the shape cannot be told apart, this says no and the caller gets the shape refusal. */
export function looksLikeCode(text: string): boolean {
  if (isSolidity(text)) return true;
  const t = text.trim();
  const structural = [
    /\b[A-Za-z_$][\w$]*\s*=(?!=)/,                     // assignment, never a comparison
    /=>/,                                              // arrow function
    /\b[A-Za-z_$][\w$.]*\([^)]*["'`]/,                 // a call taking a string literal
    /\b[A-Za-z_$][\w$.]*\([^)]*\)\s*;/,                // a call statement
    /\b[A-Za-z_$][\w$.]*\([^)]*\w+\([^)]*\)/,          // a nested call: md5(password.encode())
    /\bdef\s+[A-Za-z_]\w*\s*\(/,
    /\bfunction\s+[A-Za-z_$\w]*\s*\(/,
    /\bimport\s+[\w{*]/,
  ];
  if (!structural.some((re) => re.test(text))) return false;
  const question = /\?\s*$/.test(t) && /^\s*(is|are|does|do|can|could|should|would|will|what|which|how|why|when|where|who)\b/i.test(t);
  if (question && !/\b[A-Za-z_$][\w$]*\s*=(?!=)/.test(t) && !/=>/.test(t) && !/\b(def|function)\s/.test(t)) return false;
  return true;
}
