// SECURITY_REVIEW_GENERAL: prose questions, measured on the real drawn sentences from the captured feed. Extraction is
// mapping-first: an explicit coordinate in the sentence is passed through, a product reaches a registry only through the
// verified map, and a sentence that names neither refuses by name. Nothing here guesses a package from a name's shape,
// because the registries carry placeholder packages under exactly the generic names these questions use.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const scratch = mkdtempSync('/tmp/security-review-prose-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
import { parseSecurityTarget, extractProseTargets, handlePackageSecurity, resetPackageSecurityForTests } from '../src/handlers/packageSecurity';

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => resetPackageSecurityForTests());

const lodashVuln = JSON.stringify({ vulns: [{
  id: 'GHSA-aaaa-bbbb-cccc', summary: 'prototype pollution', aliases: ['CVE-2020-8203'],
  published: '2020-07-15T00:00:00Z', modified: '2021-01-01T00:00:00Z',
  affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.19' }] }] }],
}] });
const empty = () => new Response(JSON.stringify({ vulns: [] }), { status: 200 });

describe('an explicit coordinate in a sentence survives extraction', () => {
  it('keeps the version the question stated, even when no registry publishes it', async () => {
    expect(extractProseTargets('Will OpenSSH 10.6p2 be exploited?')).toEqual([{ ecosystems: ['npm', 'PyPI'], name: 'OpenSSH', version: '10.6p2' }]);
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return empty();
      return new Response('not found', { status: 404 });
    });
    // The refusal names the version the question stated: dropping it would be our bug, not a limit of the sentence.
    await expect(handlePackageSecurity({ target: 'Will OpenSSH 10.6p2 be exploited?' }))
      .rejects.toMatchObject({ status: 422, code: 'NO_ADVISORY_COVERAGE', message: expect.stringContaining('10.6p2') });
  });

  it('reads an ecosystem the sentence names', async () => {
    expect(extractProseTargets('Is minimist 1.2.5 on npm safe?')).toEqual([{ ecosystems: ['npm'], name: 'minimist', version: '1.2.5' }]);
  });

  it('reads a requirements pin as a PyPI package', async () => {
    expect(extractProseTargets('requirements.txt containing requests==2.19.1')).toEqual([{ ecosystems: ['PyPI'], name: 'requests', version: '2.19.1' }]);
  });
});

describe('a product reaches a registry only through the verified map', () => {
  it('states which package the product resolved to', async () => {
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('registry.npmjs.org')) return new Response(JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.337' }), { status: 200 });
      if (s.includes('api.osv.dev')) return empty();
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'Is Claude Code leaking user email addresses?' });
    expect(out).toMatchObject({ vulnerability_count: 0, verdict: 'Secure' });
    expect(String(out.answer)).toContain('The question named Claude Code, which this intent resolves to npm @anthropic-ai/claude-code');
    expect(String(out.answer)).toContain("resolved the registry's current version 2.1.337");
  });

  it.each([
    'Will OpenEMR suffer major data breach?',
    "Will Incyte Corporation's tafasitamab trial succeed?",
    "Is Claude's data privacy compromised?",
  ])('refuses %s by name instead of guessing a package', async (sentence) => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect(() => parseSecurityTarget(sentence)).toThrowError(/target must be/);
    const out: any = await handlePackageSecurity({ target: sentence });
    expect(out).toMatchObject({ measured: false, reason_code: 'INVALID_TARGET', vulnerability_count: null, verdict: 'unverified' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('a sentence that names several packages is answered package by package', () => {
  it('reports the worst count and names every package with its own', async () => {
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) {
        const body = JSON.parse(String(init.body));
        return body.package.name === 'lodash' ? new Response(lodashVuln, { status: 200 }) : empty();
      }
      // The registry confirms the exact version in the path, as the real endpoints do.
      const version = s.split('/').filter(Boolean).pop() ?? '1.0.0';
      return new Response(JSON.stringify({ version }), { status: 200 });
    });
    const out: any = await handlePackageSecurity({ target: 'Scan the npm dependencies "lodash@4.17.15", "minimist@1.2.0" and "axios@0.21.0" for known CVEs, with severities.' });
    expect(out.vulnerability_count).toBe(1);
    expect(out.worst_package).toBe('lodash@4.17.15');
    expect(out.packages).toHaveLength(3);
    expect(out.packages.map((p: any) => p.package)).toEqual(['lodash@4.17.15', 'minimist@1.2.0', 'axios@0.21.0']);
    expect(String(out.answer)).toContain('The question names 3 package versions');
    expect(String(out.answer)).toContain('minimist@1.2.0: 0 active known advisory record(s)');
    expect(String(out.answer)).toContain('worst of those packages');
  });

  it('names a package it could not resolve rather than dropping it', async () => {
    vi.stubGlobal('fetch', async (u: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return empty();
      if (s.includes('nosuchpackage-zzz')) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ version: '4.17.15' }), { status: 200 });
    });
    const out: any = await handlePackageSecurity({ target: 'Scan the npm dependencies "lodash@4.17.15" and "nosuchpackage-zzz@9.9.9" for known CVEs.' });
    expect(out.refused_packages).toContain('nosuchpackage-zzz@9.9.9');
    expect(String(out.answer)).toContain('not resolved');
  });
});

describe('advisory ids keep precedence over coordinates in the same sentence', () => {
  it('answers the advisory record the sentence names', () => {
    expect(parseSecurityTarget('is lodash 4.17.15 affected by CVE-2020-8203?')).toMatchObject({ kind: 'id', id: 'CVE-2020-8203' });
  });
});

describe('a scoped name is one token', () => {
  it('reads @anthropic-ai/claude-code 1.0.33 as the scoped package, never as code@1.0.33', () => {
    const got = extractProseTargets('Does @anthropic-ai/claude-code 1.0.33 have known advisories?');
    // The coordinate keeps its own stated version, and the map annotates it because the question named the product.
    expect(got).toEqual([{ ecosystems: ['npm', 'PyPI'], name: '@anthropic-ai/claude-code', version: '1.0.33', product: 'Claude Code' }]);
    expect(got.map((c) => c.name)).not.toContain('code');
  });

  it('answers the scoped package, not the fragment after the hyphen', async () => {
    const asked: any[] = [];
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) { asked.push(JSON.parse(String(init.body))); return empty(); }
      const version = s.split('/').filter(Boolean).pop() ?? '1.0.33';
      return new Response(JSON.stringify({ version }), { status: 200 });
    });
    const out: any = await handlePackageSecurity({ target: 'Does @anthropic-ai/claude-code 1.0.33 have known advisories?' });
    expect(asked[0]).toEqual({ package: { name: '@anthropic-ai/claude-code', ecosystem: 'npm' }, version: '1.0.33' });
    expect(String(out.answer)).toContain('@anthropic-ai/claude-code@1.0.33');
    expect(String(out.answer)).not.toContain('npm code@');
  });
});

describe('the product map runs even when the question also names a package', () => {
  it('measures the mapped package beside the pointer package and says which is which', async () => {
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return empty();
      if (s.includes('registry.npmjs.org')) {
        const version = s.endsWith('/latest') ? '2.1.337' : s.split('/').filter(Boolean).pop() ?? '1.0.0';
        return new Response(JSON.stringify({ name: 'x', version }), { status: 200 });
      }
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'Is claude-code 1.0.0 vulnerable?' });
    const names = (out.packages ?? []).map((p: any) => p.package);
    expect(names).toContain('claude-code@1.0.0');
    expect(names).toContain('@anthropic-ai/claude-code');
    expect(String(out.answer)).toContain('The question named Claude Code, which this intent resolves to npm @anthropic-ai/claude-code');
    // The mapped package states no version, so it is resolved rather than sent as an empty version.
    expect(out.packages.find((p: any) => p.package === '@anthropic-ai/claude-code').refusal).toBeNull();
  });
});

describe('a product that could not be measured does not borrow the pointer package numbers', () => {
  it('reports unverified and a null count while keeping the pointer row', async () => {
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return empty();
      if (s.includes('registry.npmjs.org')) {
        // The pointer package resolves; the official package's registry read fails.
        if (s.includes('anthropic')) return new Response('upstream error', { status: 500 });
        const version = s.endsWith('/latest') ? '1.0.0' : s.split('/').filter(Boolean).pop() ?? '1.0.0';
        return new Response(JSON.stringify({ name: 'claude-code', version }), { status: 200 });
      }
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'Is claude-code 1.0.0 vulnerable?' });
    expect(out).toMatchObject({ verdict: 'unverified', vulnerability_count: null, confidence: 0, worst_package: null });
    const pointer = out.packages.find((p: any) => p.package === 'claude-code@1.0.0');
    expect(pointer).toMatchObject({ vulnerability_count: 0, verdict: 'Secure', refusal: null });
    expect(out.refused_packages).toContain('@anthropic-ai/claude-code');
    expect(String(out.answer)).toContain('could not be measured');
    expect(String(out.answer)).toContain('unverified and null rather than the pointer package');
  });

  it('names the product target on a tie rather than the pointer', async () => {
    vi.stubGlobal('fetch', async (u: any, init: any) => {
      const s = String(u);
      if (s.includes('api.osv.dev')) return empty();
      if (s.includes('registry.npmjs.org')) {
        const version = s.endsWith('/latest') ? '2.1.337' : s.split('/').filter(Boolean).pop() ?? '1.0.0';
        return new Response(JSON.stringify({ name: 'x', version }), { status: 200 });
      }
      throw new Error('unexpected ' + s);
    });
    const out: any = await handlePackageSecurity({ target: 'Is claude-code 1.0.0 vulnerable?' });
    expect(out).toMatchObject({ verdict: 'Secure', vulnerability_count: 0 });
    expect(String(out.worst_package)).toContain('@anthropic-ai/claude-code');
  });
});
