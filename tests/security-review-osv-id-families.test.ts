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

  // POLICY CHANGE, 2026-12-07 (reviewer 2): OSV's id space is open, so an id outside the classified families is skipped
  // and counted rather than thrown. Throwing discarded a whole response that also carried usable records, and the throw
  // said "identity mismatch" when the identity was fine and the id family was the problem.
  it('skips and counts an id outside the classified families instead of refusing the response', () => {
    const counters = { unclassified: 0 };
    expect(parsePackageAdvisories(record('NOTANID-2026-1'), 'tokio', '1.54.0', 'crates.io', counters)).toEqual([]);
    expect(counters.unclassified).toBe(1);
  });

  it('keeps the usable record when the response also carries an unclassified family', () => {
    const body = JSON.stringify({
      vulns: [
        { id: 'RUSTSEC-2026-0384', summary: 'x', aliases: [], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
          affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.54.1' }] }] }] },
        { id: 'RHSA-2024:1234', summary: 'y', aliases: [], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
          affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [] }] },
      ],
    });
    const counters = { unclassified: 0 };
    const out = parsePackageAdvisories(body, 'tokio', '1.54.0', 'crates.io', counters);
    expect(out.map((r) => r.id)).toEqual(['RUSTSEC-2026-0384']);
    expect(counters.unclassified).toBe(1);
  });

  it('keeps a record whose identity does not match the package a refusal, and names identity', () => {
    const body = JSON.stringify({
      vulns: [{ id: 'GHSA-aaaa-bbbb-cccc', summary: 'x', aliases: [], published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
        affected: [{ package: { ecosystem: 'crates.io', name: 'serde' }, ranges: [] }] }],
    });
    expect(() => parsePackageAdvisories(body, 'tokio', '1.54.0', 'crates.io')).toThrowError(/identity mismatch/);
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

  it('keeps every classified alias on a package-lookup record, the second alias surface', () => {
    const body = JSON.stringify({
      vulns: [{
        id: 'GHSA-aaaa-bbbb-cccc', summary: 'x', published: '2026-01-01T00:00:00Z', modified: '2026-01-02T00:00:00Z',
        aliases: ['CVE-2026-12345', 'RUSTSEC-2026-0384', 'GO-2026-1234', 'GSD-2026-0001', 'MAL-2026-0002', 'NOTANID-2026-1'],
        affected: [{ package: { ecosystem: 'crates.io', name: 'tokio' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.54.1' }] }] }],
      }],
    });
    // Before this the filter here carried its own two-family list, so a GHSA record serving a CVE plus RUSTSEC, GO, GSD
    // and MAL aliases silently served only the CVE.
    expect(parsePackageAdvisories(body, 'tokio', '1.54.0', 'crates.io')[0].aliases).toEqual(
      ['CVE-2026-12345', 'RUSTSEC-2026-0384', 'GO-2026-1234', 'GSD-2026-0001', 'MAL-2026-0002'],
    );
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
