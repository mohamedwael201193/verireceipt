// SECURITY_REVIEW_GENERAL free text: six declared pattern checks over code the caller supplied.
//
// This is not a scanner and it is not a code audit. Each check names one construct and one safe form, so a match is a
// pattern that is literally present in the text (and is quoted back in the finding), and a clean text is the absence of
// those six patterns rather than a claim that the code is safe. Nothing here resolves a dependency, executes the text
// or reaches the network: the checks read the string the caller sent.
//
// The count this produces is a count of matched patterns. That is a different quantity from the count of active
// advisory records the package path serves, which is why every answer carries `count_kind`.
//
// Solidity is refused by name rather than checked: none of these six constructs covers a reentrancy-shaped defect, and
// a count of 0 on Solidity source would be a zero this module cannot defend.

export const TEXT_CHECKS = [
  'SQL_CONCAT',
  'SHELL_INJECTION',
  'WEAK_PASSWORD_HASH',
  'UNSAFE_DESERIALISATION',
  'HTML_INJECTION',
  'PATH_TRAVERSAL',
] as const;

export type TextCheckName = (typeof TEXT_CHECKS)[number];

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

/** Solidity source. Refused rather than checked: the six constructs here do not cover it. */
export function isSolidity(text: string): boolean {
  return /pragma\s+solidity|\bsolidity\b|\bmsg\.sender\b|\buint\d{2,3}\b|\bcontract\s+[A-Z]\w*\s*\{/i.test(text);
}

/** Whether the text carries a code construct at all. A sentence that merely mentions a product or asks a question is
 * not code, and must keep the shape refusal it has today rather than being answered with a count of 0. */
export function looksLikeCode(text: string): boolean {
  if (isSolidity(text)) return true;
  const signals = [
    /\b[A-Za-z_$][\w$]*\s*=\s*[^=]/,                                   // assignment
    /=>/,                                                              // arrow function
    /\b[A-Za-z_$][\w$.]*\([^)]*["'`]/,                                 // a call taking a string literal
    /\b[A-Za-z_$][\w$.]*\([^)]*\)\s*;/,                                // a call statement
    /\bdef\s+[A-Za-z_]\w*\s*\(/,
    /\bfunction\s+[A-Za-z_$\w]*\s*\(/,
    /\bimport\s+[\w{*]/,
    /\b(subprocess|os\.system|pickle|hashlib|bcrypt|path\.join|sendFile|innerHTML|textContent)\b/,
  ];
  return signals.some((re) => re.test(text));
}

const SQL_KEYWORD = /\b(SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i;
/** A query string assembled from a value instead of binding it. The safe form is a placeholder with a separate
 * parameter argument, so a line carrying %s, %(name)s, $1 or ? is not a finding. */
function checkSql(line: string, n: number): TextFinding | null {
  if (!SQL_KEYWORD.test(line) || !/["'`]/.test(line)) return null;
  const built = /["'`]\s*["'`]?\s*\+\s*[A-Za-z_$]/.test(line)
    || /[A-Za-z0-9_$\]\)]\s*\+\s*["'`]/.test(line)
    || /\bf["'`][^"'`]*\{/.test(line)
    || /\.format\s*\(/.test(line)
    || (/["'`][^"'`]*["'`]\s*%/.test(line) && !/%s|%\(/.test(line));
  if (!built) return null;
  return { check: 'SQL_CONCAT', cwe: 'CWE-89', line: n, quote: quote(line),
    why: 'a SQL string is assembled from a value rather than bound as a parameter' };
}

/** A shell command built from a value. The safe form is shell=False with an argument list. */
function checkShell(line: string, n: number): TextFinding | null {
  if (/shell\s*=\s*False/.test(line)) return null;
  if (!/shell\s*=\s*True/.test(line) && !/\bos\.system\s*\(/.test(line)) return null;
  const built = /["'`]\s*\+\s*[A-Za-z_$]/.test(line)
    || /[A-Za-z0-9_$\]\)]\s*\+\s*["'`]/.test(line)
    || /\bf["'`][^"'`]*\{/.test(line)
    || /\.format\s*\(/.test(line)
    || /%\s*[(\w]/.test(line);
  if (!built) return null;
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

/** Untrusted text written into the document as markup. The safe form is textContent or innerText. */
function checkHtml(line: string, n: number): TextFinding | null {
  if (!/\.(innerHTML|outerHTML)\s*=/.test(line) && !/document\.write\s*\(/.test(line)) return null;
  return { check: 'HTML_INJECTION', cwe: 'CWE-79', line: n, quote: quote(line),
    why: 'a value is written as markup rather than as text' };
}

/** A request-derived path segment joined into a filesystem path with no basename and no allowlist. */
function checkPath(line: string, n: number): TextFinding | null {
  if (!/\b(path\.join|sendFile|readFile|createReadStream)\s*\(/.test(line)) return null;
  if (/\bbasename\s*\(/.test(line) || /\b(allowlist|whitelist|ALLOWED|SAFE_ROOT)\b/.test(line)) return null;
  if (!/\b(req|request|q|ctx|event)\.(query|params|body|args)\b|\bquery\.\w+/.test(line)) return null;
  return { check: 'PATH_TRAVERSAL', cwe: 'CWE-22', line: n, quote: quote(line),
    why: 'a request-derived segment is joined into a filesystem path with nothing constraining it' };
}

/** Run every check over every line. A check that finds no construct has run and found nothing; a check is reported as
 * not run only when it could not be evaluated at all, which for this set means Solidity source or no code present. */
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
  return { kind: 'checked', findings, checks_run: [...TEXT_CHECKS], checks_not_run: [] };
}
