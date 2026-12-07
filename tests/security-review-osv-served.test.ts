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
  });
});
