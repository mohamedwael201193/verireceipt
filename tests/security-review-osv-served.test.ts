// Served-level guard: the nine parser tests above stay green even if a filter is reintroduced above the parser, so this
// asserts the count a caller actually receives through handlePackageSecurity.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const scratch = mkdtempSync('/tmp/osv-served-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
import { handlePackageSecurity, resetPackageSecurityForTests } from '../src/handlers/packageSecurity';
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => resetPackageSecurityForTests());

const rec = (id: string) => ({
  id, summary: 'x', aliases: [], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
  affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.54.1' }] }] }],
});

describe('served vulnerability_count over the open OSV id space', () => {
  it('counts a GHSA and a RUSTSEC record for pkg:cargo/tokio@1.54.0 as 2', async () => {
    vi.stubGlobal('fetch', async (u: unknown) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return new Response(JSON.stringify({ vulns: [rec('GHSA-5wjr-9356-4wc8'), rec('RUSTSEC-2026-0384')] }), { status: 200 });
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' });
    expect(out.ecosystem).toBe('crates.io');
    expect(out.vulnerability_count).toBe(2);
    expect(out.measured).not.toBe(false);
    expect(out.unclassified_records).toBe(0);
  });

  it('serves the unclassified count and says the skip happened, on the mixed path', async () => {
    vi.stubGlobal('fetch', async (u: unknown) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return new Response(JSON.stringify({ vulns: [rec('RUSTSEC-2026-0384'), { ...rec('RHSA-2024:1234') }] }), { status: 200 });
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' });
    expect(out.vulnerability_count).toBe(1);
    expect(out.unclassified_records).toBe(1);
    expect(String(out.summary)).toContain('1 record(s) in families this intent does not classify');
    // The surviving record is the one served, and the unclassified record is not in the issues list.
    expect(String(out.issues)).toContain('RUSTSEC-2026-0384');
    expect(String(out.issues)).not.toContain('RHSA-2024:1234');
  });

  it('never claims the registry does not publish a release when every record was merely unclassified', async () => {
    // Reviewer 2: two unclassified records only used to serve 422 NO_ADVISORY_COVERAGE saying crates.io does not publish
    // tokio@1.54.0. crates.io does publish it and OSV returned two records; they were skipped, not absent.
    vi.stubGlobal('fetch', async (u: unknown) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return new Response(JSON.stringify({ vulns: [rec('RHSA-2024:1234'), rec('ALSA-2021-1')] }), { status: 200 });
      throw new Error('unexpected ' + s);
    });
    await expect(handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('OSV returned 2 record(s)'),
    });
    await expect(handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' })).rejects.toMatchObject({
      message: expect.not.stringContaining('does not publish'),
    });
    // The distinct code, and the check runs before the registry is asked anything: if the registry were consulted first a
    // published version would reach secureReview with an empty list and serve Secure over records we skipped.
    await expect(handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' })).rejects.toMatchObject({ code: 'UNCLASSIFIED_ADVISORY_IDS' });
    let calls = 0;
    vi.stubGlobal('fetch', async (u: unknown) => {
      calls += 1;
      const s = String(u);
      if (s.includes('api.osv.dev')) return new Response(JSON.stringify({ vulns: [rec('RHSA-2024:1234')] }), { status: 200 });
      throw new Error('the registry must not be asked when every record was unclassified: ' + s);
    });
    await expect(handlePackageSecurity({ target: 'pkg:cargo/tokio@1.54.0' })).rejects.toMatchObject({ code: 'UNCLASSIFIED_ADVISORY_IDS' });
    // Zero: the OSV answer is cached from this test's earlier calls and, more to the point, no registry request was made
    // at all. A registry read here is what used to turn an all-unclassified answer into a served Secure.
    expect(calls).toBe(0);
  });
});
