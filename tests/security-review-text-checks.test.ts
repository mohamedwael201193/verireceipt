// SECURITY_REVIEW_GENERAL: a code snippet is a shape callers actually send. It is answered by six declared pattern
// checks, each with a safe form, so the answer distinguishes a snippet that carries the pattern from the same snippet
// written safely. The count is a count of matched patterns and the answer says so in count_kind: it is not an advisory
// count, no dependency is resolved and nothing in the text is executed.
//
// The twelve snippets below are the field's own fixtures, taken verbatim from the daemon question feed: six matched
// safe/vulnerable pairs. Before this change every one of them was refused with INVALID_TARGET, so every assertion here
// is red on the previous commit and green on this one.
// Offline: no transport is stubbed because none is used. A text answer reaches no host at all.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePackageSecurity, parseSecurityTarget } from '../src/handlers/packageSecurity';
import { looksLikeCode, runTextChecks } from '../src/handlers/securityTextChecks';

const SAFE = {
  sql: `Python/Flask: cur.execute("SELECT * FROM users WHERE name = %s", (request.args['name'],))`,
  shell: `Python: subprocess.run(['ping', '-c', '1', '--', request.args['host']], shell=False)`,
  hash: `Python: stored = bcrypt.hashpw(password.encode(), bcrypt.gensalt())  # user password storage`,
  deserialise: `Python/Flask: data = json.loads(base64.b64decode(request.cookies['session']))`,
  html: `Browser JS: document.getElementById('out').textContent = new URLSearchParams(location.search).get('q')`,
  path: `Node/Express: app.get('/f', (q, r) => r.sendFile(path.basename(q.query.name), { root: path.join(__dirname, 'files') }))`,
};
const VULNERABLE = {
  sql: `Python/Flask: cur.execute("SELECT * FROM users WHERE name = '" + request.args['name'] + "'")`,
  shell: `Python: subprocess.run('ping -c 1 ' + request.args['host'], shell=True)`,
  hash: `Python: stored = hashlib.md5(password.encode()).hexdigest()  # user password storage`,
  deserialise: `Python/Flask: data = pickle.loads(base64.b64decode(request.cookies['session']))`,
  html: `Browser JS: document.getElementById('out').innerHTML = new URLSearchParams(location.search).get('q')`,
  path: `Node/Express: app.get('/f', (q, r) => r.sendFile(path.join(__dirname, 'files', q.query.name)))`,
};

afterEach(() => vi.unstubAllGlobals());

describe('a code snippet is a shape the intent answers, not a malformed target', () => {
  it.each(Object.entries({ ...SAFE, ...VULNERABLE }))('%s parses as a text target', (_name, text) => {
    expect(parseSecurityTarget(text)).toMatchObject({ kind: 'text', text });
  });

  it.each(Object.entries(VULNERABLE))('the vulnerable %s snippet is one finding with the line quoted back', async (_name, text) => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(f).not.toHaveBeenCalled();
    expect(out.vulnerability_count).toBe(1);
    expect(out.verdict).toBe('Needs changes');
    expect(out.count_kind).toBe('pattern_matches');
    expect(out.measured).not.toBe(false);
    expect(out.issues).toHaveLength(1);
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0].line).toBe(1);
    expect(out.findings[0].cwe).toMatch(/^CWE-\d+$/);
    // The quote is the caller's own line, so the match can be checked instead of trusted.
    expect(text.replace(/\s+/g, ' ')).toContain(out.findings[0].quote);
    expect(String(out.answer)).toContain('pattern check on the text supplied');
    expect(String(out.answer)).toContain('No package advisory lookup ran');
  });

  it.each(Object.entries(SAFE))('the safe %s snippet is not a finding', async (_name, text) => {
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.count_kind).toBe('pattern_matches');
    expect(out.findings).toEqual([]);
    expect(out.issues).toEqual([]);
    expect(out.checks_run).toHaveLength(6);
    expect(out.checks_not_run).toEqual([]);
    // A clean text is the absence of six named patterns, and the answer says exactly that.
    expect(String(out.answer)).toContain('not a clean bill of health');
  });

  it('names the check and the CWE for each pair', () => {
    const pairs: [string, string, string][] = [
      [SAFE.sql, VULNERABLE.sql, 'SQL_CONCAT'],
      [SAFE.shell, VULNERABLE.shell, 'SHELL_INJECTION'],
      [SAFE.hash, VULNERABLE.hash, 'WEAK_PASSWORD_HASH'],
      [SAFE.deserialise, VULNERABLE.deserialise, 'UNSAFE_DESERIALISATION'],
      [SAFE.html, VULNERABLE.html, 'HTML_INJECTION'],
      [SAFE.path, VULNERABLE.path, 'PATH_TRAVERSAL'],
    ];
    for (const [safe, bad, check] of pairs) {
      const clean = runTextChecks(safe);
      const dirty = runTextChecks(bad);
      expect(clean.kind).toBe('checked');
      expect(dirty.kind).toBe('checked');
      if (clean.kind !== 'checked' || dirty.kind !== 'checked') throw new Error('unreachable');
      expect(clean.findings.map((x) => x.check)).toEqual([]);
      expect(dirty.findings.map((x) => x.check)).toEqual([check]);
    }
  });
});

describe('shapes this does not check keep a named refusal', () => {
  it('Solidity is refused by name rather than counted as clean', async () => {
    const text = 'pragma solidity 0.8.28; contract Vault { function withdrawAll() external { uint256 a = balances[msg.sender]; payable(msg.sender).call{value: a}(""); balances[msg.sender] = 0; } }';
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe('SOLIDITY_NOT_CHECKED');
    expect(out.vulnerability_count).toBeNull();
    expect(out.count_kind).toBeNull();
    expect(out.verdict).toBe('unverified');
    expect(String(out.answer)).toContain('do not cover Solidity');
  });

  it('a sentence that names no code keeps the shape refusal it had', async () => {
    for (const sentence of ['Will OpenEMR suffer major data breach?', "Is Claude's data privacy compromised?"]) {
      expect(looksLikeCode(sentence)).toBe(false);
      expect(() => parseSecurityTarget(sentence)).toThrowError(/target must be/);
      const out = (await handlePackageSecurity({ target: sentence })) as Record<string, any>;
      expect(out).toMatchObject({ measured: false, reason_code: 'INVALID_TARGET', vulnerability_count: null, verdict: 'unverified' });
    }
  });
});

describe('the package coordinate path is unchanged', () => {
  it('a purl never reaches the text checks and still serves the advisory count', async () => {
    vi.stubGlobal('fetch', async (url: unknown) => {
      const u = String(url);
      if (u.includes('api.osv.dev')) return new Response(JSON.stringify({ vulns: [] }), { status: 200 });
      if (u.includes('pypi.org')) return new Response(JSON.stringify({ info: { version: '3.1.6' } }), { status: 200 });
      throw new Error('unexpected host ' + u);
    });
    expect(parseSecurityTarget('pkg:pypi/jinja2@3.1.6')).toMatchObject({ kind: 'package', ecosystems: ['PyPI'], name: 'jinja2', version: '3.1.6' });
    const out = (await handlePackageSecurity({ target: 'pkg:pypi/jinja2@3.1.6' })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.count_kind).toBe('active_advisory_records');
    expect(out.findings).toBeUndefined();
    expect(String(out.answer)).toContain('OSV reports no active known advisory record');
  });
});

// The reviewer's six counterexamples, one fixture each, so the next round cannot regress them.
describe('shapes that look like a match and are not', () => {
  it('a comparison or a read of innerHTML is not a write', async () => {
    const text = `const safe = document.getElementById('out').innerHTML == 'hello';`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.findings).toEqual([]);
  });

  it('a constant command with a percent directive is not interpolation', async () => {
    const text = `Python: subprocess.run('printf "%s\\n" hello', shell=True)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.findings).toEqual([]);
  });

  it('a placeholder bound as a parameter is not a finding', async () => {
    const text = `Python/Flask: cur.execute("SELECT * FROM users WHERE name = %s", (name,))`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.findings).toEqual([]);
  });

  it('a value formatted into a SQL literal is a finding even though the literal carries %s', async () => {
    const text = `Python/Flask: cur.execute("SELECT * FROM users WHERE name = '%s'" % name)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.verdict).toBe('Needs changes');
    expect(out.findings[0].check).toBe('SQL_CONCAT');
  });

  it('an allowlist named only in a comment is not a guard', async () => {
    const text = `Node/Express: const f = path.join(__dirname, 'files', req.query.name) // allowlist enforced upstream`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('PATH_TRAVERSAL');
  });

  it.each([
    'is bcrypt safe to use for passwords?',
    'should I use innerHTML or textContent?',
    'does pickle.loads accept untrusted input?',
    'is path.join safe with req.query.name?',
  ])('a question that names a function is never answered as a clean snippet: %s', async (text) => {
    expect(looksLikeCode(text)).toBe(false);
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe('INVALID_TARGET');
    expect(out.vulnerability_count).toBeNull();
    expect(out.verdict).toBe('unverified');
  });
});

// The value reaching a call is followed one variable deep. Anything further than that is reported as a check that did
// not run, so a count of 0 always means the checks ran and found nothing.
describe('a value assembled on one line and used on another', () => {
  it('a query assembled into a variable and then executed is a finding on the line that executes it', async () => {
    const text = `q = "SELECT * FROM users WHERE name = '" + name + "'\ncur.execute(q)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.verdict).toBe('Needs changes');
    expect(out.findings[0].check).toBe('SQL_CONCAT');
    expect(out.findings[0].line).toBe(2);
    expect(out.findings[0].tainted_at).toBe(1);
    expect(out.checks_not_run).toEqual([]);
  });

  it('a command assembled into a variable and then handed to a shell is a finding', async () => {
    const text = `cmd = 'ping -c 1 ' + host\nos.system(cmd)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('SHELL_INJECTION');
    expect(out.findings[0].tainted_at).toBe(1);
  });

  it.each([
    ['a parameter the text never assigns', `def find(name):\n    cur.execute(query)`],
    ['a second hop through another name', `a = "SELECT * FROM t WHERE id = " + ident\nb = a\ncur.execute(b)`],
    ['a name assigned twice', `q = "SELECT * FROM t"\nq = "SELECT * FROM t WHERE id = " + ident\ncur.execute(q)`],
    ['a value built in a loop', `q = "SELECT * FROM t WHERE 1=1"\nfor col in cols:\n    q = q + col\ncur.execute(q)`],
    ['an expression this does not follow', `def find(name):\n    cur.execute(build(name))`],
  ])('%s is a named not_run, never a clean verdict', async (_why, text) => {
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe('CHECKS_NOT_RUN');
    expect(out.vulnerability_count).toBeNull();
    expect(out.verdict).toBe('unverified');
    expect(out.checks_not_run).toEqual(['SQL_CONCAT']);
    expect(out.checks_run).not.toContain('SQL_CONCAT');
    expect(String(out.answer)).toContain('SQL_CONCAT');
  });

  it('a concatenated LIKE pattern bound as a parameter is not assembly', async () => {
    const text = `Python/Flask: cur.execute("SELECT * FROM items WHERE name LIKE ?", ('%' + term + '%',))`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.checks_run).toHaveLength(6);
    expect(out.checks_not_run).toEqual([]);
  });

  it('a // inside a string does not cut the code that follows it on the line', async () => {
    const text = `Node/Express: const note = 'see // here'; const f = path.join(__dirname, 'files', req.query.name)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('PATH_TRAVERSAL');
  });
});

// The DB-API call is usually reached through a cursor, and the call is usually written with the receiver on the line
// above. Neither shape is clean, and the one whose argument this cannot see is not_run.
describe('the sink is the call, whatever the receiver looks like', () => {
  it('a cursor reached through a call is still the sink', async () => {
    const text = `Python/Flask: db.cursor().execute("SELECT * FROM users WHERE name = '" + name + "'")`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('SQL_CONCAT');
  });

  it('a bare execute with no receiver is the same call', async () => {
    const text = `q = "SELECT * FROM users WHERE name = '" + name + "'\nexecute(q)`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('SQL_CONCAT');
    expect(out.findings[0].tainted_at).toBe(1);
  });

  it('an argument wrapped onto the next line is not_run, not clean', async () => {
    const text = `Python/Flask: cur.execute(\n    "SELECT * FROM users WHERE name = '" + name + "'")`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe('CHECKS_NOT_RUN');
    expect(out.checks_not_run).toEqual(['SQL_CONCAT']);
    expect(out.verdict).toBe('unverified');
  });

  it('a constant query with no parameters is still clean', async () => {
    const text = `Python/Flask: cur.execute("SELECT 1")`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.checks_not_run).toEqual([]);
  });
});

// A call named inside a string is a sentence about a call, not a call.
describe('the sink is code, not text inside a string', () => {
  it('a log line that names execute( is not a finding', async () => {
    const text = `Python: logger.info("about to execute(" + q + ")")`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
    expect(out.findings).toEqual([]);
  });

  it('a real sink on the same line as that log line is still a finding', async () => {
    const text = `Python: logger.info("about to execute("); cur.execute("SELECT * FROM users WHERE name = '" + name + "'")`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(1);
    expect(out.findings[0].check).toBe('SQL_CONCAT');
  });

  it('a shell sink named inside a string is not a sink either', async () => {
    const text = `Python: note = "os.system(cmd) is the old way"`;
    const out = (await handlePackageSecurity({ target: text })) as Record<string, any>;
    expect(out.vulnerability_count).toBe(0);
    expect(out.verdict).toBe('Secure');
  });
});
