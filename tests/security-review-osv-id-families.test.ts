// OSV ids are not all GHSA/CVE/OSV/PYSEC. Rust advisories are RUSTSEC-YYYY-NNNN and Go advisories are GO-YYYY-NNNN, and
// both arrive as soon as crates.io and Go purls are measured. Before this, a response carrying one of them failed the
// id check and the whole lookup was thrown away as an advisory-source failure: tokio@1.54.0 (GHSA-5wjr-9356-4wc8 plus
// RUSTSEC-2026-0384) and gin@v1.5.0 refused with ADVISORY_SOURCE_UNAVAILABLE while OSV held 2 and 8 records for them.
import { describe, expect, it } from 'vitest';
import { parsePackageAdvisories, parseVulnRecord, OSV_ID_FAMILIES, OSV_ID_RE } from '../src/handlers/packageSecurity';

const record = (id: string) => JSON.stringify({
  vulns: [{
    id, summary: 'x', aliases: [], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
    affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.54.1' }] }] }],
  }],
});

describe('ecosystem advisory id families', () => {
  it.each(['RUSTSEC-2026-0384', 'GO-2026-1234', 'GSD-2026-0001', 'MAL-2026-0002', 'GHSA-aaaa-bbbb-cccc', 'CVE-2026-12345', 'PYSEC-2026-1'])(
    '%s is a recognised advisory id',
    (id) => {
      const out = parsePackageAdvisories(record(id), 'tokio', '1.54.0', 'crates.io');
      expect(out).toHaveLength(1);
      expect(out[0].id).toBe(id);
    },
  );

  it('still refuses an id that is not an advisory id', () => {
    expect(() => parsePackageAdvisories(record('NOTANID-2026-1'), 'tokio', '1.54.0', 'crates.io')).toThrowError(/identity mismatch/);
  });

  it('a RUSTSEC record is readable by id, and a foreign id is still refused', () => {
    const body = JSON.stringify({
      id: 'RUSTSEC-2026-0384', summary: 'x', aliases: ['CVE-2026-99999'], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
      affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [] }],
    });
    expect(parseVulnRecord(body, 'RUSTSEC-2026-0384')).toMatchObject({ id: 'RUSTSEC-2026-0384', aliases: ['CVE-2026-99999'] });
    expect(() => parseVulnRecord(body, 'CVE-2020-0001')).toThrowError(/identity mismatch/);
  });
});

describe('every gate derives from one list', () => {
  it('keeps a GSD or MAL alias, not only a RUSTSEC or GO one', () => {
    const body = JSON.stringify({
      id: 'GHSA-aaaa-bbbb-cccc', summary: 'x', aliases: ['GSD-2026-0001', 'MAL-2026-0002', 'RUSTSEC-2026-0384', 'NOTANID-2026-1'],
      published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
      affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [] }],
    });
    // The alias filter and the id gate are the same pattern, so an id accepted as a record id is kept as an alias.
    expect(parseVulnRecord(body, 'GHSA-aaaa-bbbb-cccc').aliases).toEqual(['GSD-2026-0001', 'MAL-2026-0002', 'RUSTSEC-2026-0384']);
  });

  it('the id gate and the alias filter accept exactly the same set', () => {
    for (const family of OSV_ID_FAMILIES) {
      const id = `${family.prefix}-2026-0001`;
      expect(OSV_ID_RE.test(id)).toBe(true);
      const body = JSON.stringify({ id: 'GHSA-aaaa-bbbb-cccc', summary: 'x', aliases: [id], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z', affected: [{ package: { ecosystem: 'npm', name: 'x' }, ranges: [] }] });
      expect(parseVulnRecord(body, 'GHSA-aaaa-bbbb-cccc').aliases).toEqual([id]);
    }
  });
});
