// SECURITY_REVIEW_GENERAL: purl (package URL) targets. 44 of the 61 distinct target shapes in the drawn feed are
// purls, and every one of them was refused as "this ecosystem is not covered" before this. A purl states its own
// ecosystem and exact version, so these tests pin that the purl's own type and version are what reach OSV, that a
// type we do not carry is a named gap rather than a guessed ecosystem, and that no registry version is ever
// substituted for a version the purl stated.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const scratch = mkdtempSync('/tmp/security-review-purl-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
import { parseSecurityTarget, parsePurl, handlePackageSecurity, resetPackageSecurityForTests } from '../src/handlers/packageSecurity';

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => resetPackageSecurityForTests());

const osvEmpty = () => new Response(JSON.stringify({ vulns: [] }), { status: 200 });

describe('purl targets name their own ecosystem and version', () => {
  it.each([
    ['pkg:npm/minimist@1.2.8', 'npm', 'minimist', '1.2.8'],
    ['pkg:pypi/jinja2@99.0.0', 'PyPI', 'jinja2', '99.0.0'],
    ['pkg:gem/rack@3.2.8', 'RubyGems', 'rack', '3.2.8'],
    ['pkg:cargo/tokio@1.54.1', 'crates.io', 'tokio', '1.54.1'],
    ['pkg:golang/golang.org/x/net@v0.62.0', 'Go', 'golang.org/x/net', 'v0.62.0'],
    ['pkg:nuget/Newtonsoft.Json@13.0.3', 'NuGet', 'Newtonsoft.Json', '13.0.3'],
    ['pkg:maven/org.yaml/snakeyaml@2.7', 'Maven', 'org.yaml:snakeyaml', '2.7'],
    ['pkg:composer/monolog/monolog@2.9.1', 'Packagist', 'monolog/monolog', '2.9.1'],
  ])('%s is %s %s@%s', (target, eco, name, version) => {
    expect(parseSecurityTarget(target)).toMatchObject({ kind: 'package', ecosystems: [eco], name, version, shape: 'other' });
  });

  it('keeps an npm scope, percent-encoded or not', () => {
    expect(parseSecurityTarget('pkg:npm/%40solana/web3.js@1.95.6')).toMatchObject({ ecosystems: ['npm'], name: '@solana/web3.js', version: '1.95.6' });
    expect(parseSecurityTarget('pkg:npm/@solana/web3.js@1.95.6')).toMatchObject({ ecosystems: ['npm'], name: '@solana/web3.js', version: '1.95.6' });
  });

  it('drops purl qualifiers and subpath, which are not part of the version', () => {
    expect(parseSecurityTarget('pkg:npm/lodash@4.17.15?repository_url=https://registry.npmjs.org#lib/index.js')).toMatchObject({ version: '4.17.15' });
  });

  it('drops a namespace that is not part of the identity, and keeps Maven group:artifact', () => {
    expect(parsePurl('pkg:pypi/some/requests@2.19.1')).toMatchObject({ name: 'requests' });
    expect(parsePurl('pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1')).toMatchObject({ name: 'org.apache.logging.log4j:log4j-core' });
  });
});

describe('a purl type we do not carry is a named gap', () => {
  it('names the type and runs no lookup', async () => {
    expect(parseSecurityTarget('pkg:conan/zlib@1.2.13')).toMatchObject({ kind: 'unsupported', purlType: 'conan' });
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const out: any = await handlePackageSecurity({ target: 'pkg:conan/zlib@1.2.13' });
    expect(out).toMatchObject({ measured: false, reason_code: 'ECOSYSTEM_NOT_COVERED', vulnerability_count: null, verdict: 'unverified' });
    expect(String(out.reason)).toContain('"conan"');
    expect(String(out.reason)).toContain('npm, pypi, gem, cargo, golang, nuget, maven, composer');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('the purl version reaches OSV unchanged', () => {
  it('queries OSV with the purl ecosystem, name and stated version, and never reads a registry', async () => {
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      calls.push({ url: String(u), body: init?.body ? JSON.parse(String(init.body)) : null });
      // A zero from OSV is only a measurement when the release exists: Maven Central answers for the exact pom.
      if (String(u).startsWith('https://repo1.maven.org/')) return new Response('<project/>', { status: 200 });
      return osvEmpty();
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:maven/org.yaml/snakeyaml@2.7' });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('api.osv.dev');
    expect(calls[1].url).toBe('https://repo1.maven.org/maven2/org/yaml/snakeyaml/2.7/snakeyaml-2.7.pom');
    expect(calls[0].body).toEqual({ package: { name: 'org.yaml:snakeyaml', ecosystem: 'Maven' }, version: '2.7' });
    expect(out).toMatchObject({ vulnerability_count: 0, verdict: 'Secure' });
    expect(String(out.answer)).toContain('org.yaml:snakeyaml@2.7');
    expect(String(out.answer)).not.toContain('named no version');
  });

  it('a Go module version keeps its v prefix in the query and still compares', async () => {
    const bodies: any[] = [];
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ vulns: [{
        id: 'GHSA-aaaa-bbbb-cccc', summary: 'x', aliases: [], published: '2024-01-01T00:00:00Z', modified: '2024-01-02T00:00:00Z',
        affected: [{ package: { ecosystem: 'Go', name: 'golang.org/x/net' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: 'v0.63.0' }] }] }],
      }] }), { status: 200 });
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:golang/golang.org/x/net@v0.62.0' });
    expect(bodies[0]).toEqual({ package: { name: 'golang.org/x/net', ecosystem: 'Go' }, version: 'v0.62.0' });
    expect(out.vulnerability_count).toBe(1);
    expect(out.verdict).not.toBe('Secure');
  });
});

describe('a purl that states no version', () => {
  it('resolves the registry current version where we read that registry, and says so', async () => {
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('registry.npmjs.org')) return new Response(JSON.stringify({ name: 'minimist', version: '1.2.8' }), { status: 200 });
      if (s.includes('api.osv.dev')) return osvEmpty();
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:npm/minimist' });
    expect(out).toMatchObject({ vulnerability_count: 0, verdict: 'Secure' });
    expect(String(out.answer)).toContain("resolved the registry's current version 1.2.8");
  });

  it('names the gap instead of inventing a version for an ecosystem we do not read', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const out: any = await handlePackageSecurity({ target: 'pkg:maven/org.yaml/snakeyaml' });
    expect(out).toMatchObject({ measured: false, reason_code: 'CURRENT_VERSION_NOT_PINNABLE', vulnerability_count: null, verdict: 'unverified' });
    expect(String(out.reason)).toContain('pkg:maven/org.yaml/snakeyaml@version');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('a Go purl without the v prefix', () => {
  it('confirms against the proxy v-prefixed answer instead of refusing', async () => {
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return osvEmpty();
      if (s.includes('proxy.golang.org')) return new Response(JSON.stringify({ Version: 'v0.62.0' }), { status: 200 });
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'pkg:golang/golang.org/x/net@0.62.0' });
    expect(out).toMatchObject({ vulnerability_count: 0, verdict: 'Secure' });
  });

  it('still refuses a Go version the proxy does not publish', async () => {
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return osvEmpty();
      if (s.includes('proxy.golang.org')) return new Response(JSON.stringify({ Version: 'v0.62.0' }), { status: 200 });
      throw new Error('unexpected ' + s);
    });
    await expect(handlePackageSecurity({ target: 'pkg:golang/golang.org/x/net@0.63.1' }))
      .rejects.toMatchObject({ status: 422, code: 'NO_ADVISORY_COVERAGE' });
  });
});
