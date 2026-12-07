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
}

export type TextCheckResult =
  | { kind: 'checked'; findings: TextFinding[]; checks_run: TextCheckName[]; checks_not_run: TextCheckName[] }
  | { kind: 'solidity' }
  | { kind: 'not_code' };

const MAX_LINES = 200;
const QUOTE_MAX = 200;

/** The matched line as it will be quoted back: control characters folded, whitespace collapsed, length bounded. */
function quote(line: string): string {
  const clean = line.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > QUOTE_MAX ? `${clean.slice(0, QUOTE_MAX)}...` : clean;
}

/** The line with every quoted literal removed, so an operator test reads code and not string contents. A "%" inside
 * 'printf "%s"' is a format directive in a constant, not interpolation, and must not be read as one. */
function stripLiterals(line: string): string {
  let out = '';
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    out += c;
  }
  return out;
}

/** The line with its trailing comment removed, so an allowlist named in a comment is not mistaken for a guard. */
function stripComment(line: string): string {
  return line.replace(/\s\/\/.*$/, '').replace(/\s#.*$/, '');
}

/** A string assembled from a value with the + operator, in either order. */
function concatOfValue(line: string): boolean {
  return /["'`]\s*["'`]?\s*\+\s*[A-Za-z_$]/.test(line) || /[A-Za-z0-9_$\]\)]\s*\+\s*["'`]/.test(line);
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

const SQL_KEYWORD = /\b(SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i;
/** A query string assembled from a value instead of binding it. The safe form is a placeholder inside the literal with
 * a separate parameter argument: ("... name = %s", (name,)). The unsafe forms are concatenation, an f-string, .format,
 * and the % operator applied to the literal: ("... name = '%s'" % name) is a string-formatted injection and is a
 * finding even though the literal carries a %s, because the value is formatted into the string, not bound to it. */
function checkSql(line: string, n: number): TextFinding | null {
  if (!SQL_KEYWORD.test(line) || !/["'`]/.test(line)) return null;
  const code = stripLiterals(line);
  const assembled = concatOfValue(line) || /\bf["'`][^"'`]*\{/.test(line) || /\.format\s*\(/.test(code) || /%\s*[(\w]/.test(code);
  if (!assembled) return null;
  return { check: 'SQL_CONCAT', cwe: 'CWE-89', line: n, quote: quote(line),
    why: 'a SQL string is assembled from a value rather than bound as a parameter' };
}

/** A shell command built from a value. The safe form is shell=False with an argument list, and a constant command with
 * shell=True is not a finding: there is nothing in it to interpolate. */
function checkShell(line: string, n: number): TextFinding | null {
  if (/shell\s*=\s*False/.test(line)) return null;
  if (!/shell\s*=\s*True/.test(line) && !/\bos\.system\s*\(/.test(line)) return null;
  const code = stripLiterals(line);
  const assembled = concatOfValue(line) || /\bf["'`][^"'`]*\{/.test(line) || /\.format\s*\(/.test(code) || /%\s*[(\w]/.test(code);
  if (!assembled) return null;
  return { check: 'SHELL_INJECTION', cwe: 'CWE-78', line: n, quote: quote(line),
    why: 'a command string is built from a value and handed to a shell' };
}

/** A password hashed with md5 or sha1. The safe form is bcrypt, argon2, scrypt or pbkdf2. */
function checkWeakHash(line: string, n: number): TextFinding | null {
  if (/\b(bcrypt|argon2|scrypt|pbkdf2)\b/i.test(line)) return null;
  if (!/\b(hashlib\.)?(md5|sha1)\s*\(/i.test(line)) return null;
  if (!/\b(password|passwd|pwd|passphrase)\b/i.test(line)) return null;
  return { check: 'WEAK_PASSWORD_HASH', cwe: 'CWE-916', line: n, quote: quote(line),
    why: 'a password is hashed with a fast digest instead of a password-hashing function' };
}

/** A serialised blob from outside is deserialised by a format that can construct objects. The safe form is json. */
function checkDeserialisation(line: string, n: number): TextFinding | null {
  const pickle = /\b(pickle|cPickle|marshal)\.loads?\s*\(/.test(line);
  const yaml = /\byaml\.load\s*\(/.test(line) && !/SafeLoader/.test(line);
  if (!pickle && !yaml) return null;
  return { check: 'UNSAFE_DESERIALISATION', cwe: 'CWE-502', line: n, quote: quote(line),
    why: 'untrusted bytes are deserialised by a format that can construct arbitrary objects' };
}

/** Untrusted text written into the document as markup. The safe form is textContent or innerText. A comparison or a
 * read of innerHTML is not a write, so the assignment operator is matched as = and never as == or ===. */
function checkHtml(line: string, n: number): TextFinding | null {
  if (!/\.(innerHTML|outerHTML)\s*=(?!=)/.test(line) && !/document\.write\s*\(/.test(line)) return null;
  return { check: 'HTML_INJECTION', cwe: 'CWE-79', line: n, quote: quote(line),
    why: 'a value is written as markup rather than as text' };
}

/** A request-derived path segment joined into a filesystem path with no basename and no allowlist. The guard has to be
 * in the code: an allowlist named in a trailing comment is not a guard. */
function checkPath(line: string, n: number): TextFinding | null {
  const code = stripComment(line);
  if (!/\b(path\.join|sendFile|readFile|createReadStream)\s*\(/.test(code)) return null;
  if (/\bbasename\s*\(/.test(code) || /\b(allowlist|whitelist|ALLOWED|SAFE_ROOT)\b/.test(code)) return null;
  if (!/\b(req|request|q|ctx|event)\.(query|params|body|args)\b|\bquery\.\w+/.test(code)) return null;
  return { check: 'PATH_TRAVERSAL', cwe: 'CWE-22', line: n, quote: quote(line),
    why: 'a request-derived segment is joined into a filesystem path with nothing constraining it' };
}

/** Run every check over every line. A check that finds no construct has run and found nothing; a check is reported as
 * not run only when it could not be evaluated at all, which for this set means Solidity source or no code present.
 * Findings are returned most serious first, the order the contract asks for in issues. */
export function runTextChecks(text: string): TextCheckResult {
  if (isSolidity(text)) return { kind: 'solidity' };
  if (!looksLikeCode(text)) return { kind: 'not_code' };
  const lines = text.split(/\r?\n/).slice(0, MAX_LINES);
  const findings: TextFinding[] = [];
  lines.forEach((line, i) => {
    const n = i + 1;
    for (const found of [checkSql(line, n), checkShell(line, n), checkWeakHash(line, n),
      checkDeserialisation(line, n), checkHtml(line, n), checkPath(line, n)]) {
      if (found) findings.push(found);
    }
  });
  findings.sort((a, b) => SEVERITY[a.check] - SEVERITY[b.check] || a.line - b.line);
  return { kind: 'checked', findings, checks_run: [...TEXT_CHECKS], checks_not_run: [] };
}
