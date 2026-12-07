// SECURITY_REVIEW_GENERAL: exact npm or PyPI package/version, or CVE/GHSA id, known-advisory lookup in OSV.
// Contract read 2026-11-23:
// https://devnode.telegraphprotocol.com/engine/v1/intents/SECURITY_REVIEW_GENERAL
// Source semantics: https://google.github.io/osv.dev/post-v1-query/
// Not a source-code audit, exploitability assessment or safety guarantee.
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from '../core/errors';
import { unmeasuredAnswer } from '../core/params';
import { envelope, makeReceipt } from '../core/receipt';
import { saveReceipt } from '../core/storage';
import { PublicBodyCache, StartBudget } from '../core/publicSource';
import { isSolidity, looksLikeCode, runTextChecks } from './securityTextChecks';
const URL = 'https://api.osv.dev/v1/query';
let cache = new PublicBodyCache(64, 5 * 60_000);
let budget = new StartBudget(30, 60_000);
export function parsePackageTarget(target: string | undefined): { name: string; version: string } {
  const match = target && target.length <= 256 && /^(?:npm:)?((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(target);
  if (!match) throw badRequest('INVALID_TARGET', 'target must be an exact npm package@major.minor.patch; no URL, tag, version range or prerelease');
  return { name: match[1], version: `${match[2]}.${match[3]}.${match[4]}` };
}
type Obj = Record<string, any>;
/** The advisory id families OSV returns, defined once. The record-id gate, the id-lookup gate and the alias filter all
 * derive their pattern from this list: three hand-kept copies drift, and the drift shows up as a record silently dropped
 * from a count, which is worse than a refusal because nothing says it happened. */
export const OSV_ID_FAMILIES: { prefix: string; shape: string }[] = [
  { prefix: 'GHSA', shape: '[a-z0-9-]+' },
  { prefix: 'CVE', shape: '\\d{4}-\\d+' },
  { prefix: 'OSV', shape: '[A-Za-z0-9-]+' },
  { prefix: 'PYSEC', shape: '\\d{4}-\\d+' },
  { prefix: 'RUSTSEC', shape: '\\d{4}-\\d+' },
  { prefix: 'GO', shape: '\\d{4}-\\d+' },
  { prefix: 'GSD', shape: '\\d{4}-\\d+' },
  { prefix: 'MAL', shape: '\\d{4}-\\d+' },
];
export const OSV_ID_RE = new RegExp(`^(?:${OSV_ID_FAMILIES.map((f) => `${f.prefix}-${f.shape}`).join('|')})$`);
const SEVERITY: Record<string, number> = { CRITICAL: 4, HIGH: 3, MODERATE: 2, MEDIUM: 2, LOW: 1 };
type Eco = 'npm' | 'PyPI' | 'RubyGems' | 'crates.io' | 'Go' | 'NuGet' | 'Maven' | 'Packagist';
/** Ecosystems whose OSV ranges are SEMVER (the npm comparison applies); the rest are ECOSYSTEM ranges. */
const SEMVER_ECO: Record<Eco, boolean> = { npm: true, PyPI: false, RubyGems: false, 'crates.io': true, Go: true, NuGet: false, Maven: false, Packagist: false };
const normName = (eco: Eco, n: string) => eco === 'PyPI' ? n.toLowerCase().replace(/[-_.]+/g, '-') : n;
const OSV_ECOSYSTEM: Record<Eco, string> = { npm: 'npm', PyPI: 'PyPI', RubyGems: 'RubyGems', 'crates.io': 'crates.io', Go: 'Go', NuGet: 'NuGet', Maven: 'Maven', Packagist: 'Packagist' };
/** Gem versions are dotted-numeric in practice; anything with letters stays an OSV-only match. */
const numericVersion = (v: string) => /^\d+(\.\d+)*$/.test(v);
const OSV_PREFIX: Record<string, Eco> = { rubygems: 'RubyGems', gem: 'RubyGems', 'crates.io': 'crates.io', crates: 'crates.io', cargo: 'crates.io', go: 'Go', golang: 'Go', nuget: 'NuGet', maven: 'Maven', packagist: 'Packagist', composer: 'Packagist' };
function affectedRelease(affected: Obj, version: string, eco: Eco = 'npm'): boolean | null {
  if (Array.isArray(affected.versions) && affected.versions.includes(version)) return true;
  // PyPI: only plain dotted-numeric releases are compared locally; anything else stays an OSV-only match.
  const semverEco = SEMVER_ECO[eco];
  // Go writes module versions with a leading v; that is semver, not a qualifier.
  const stripV = (v: string) => (eco === 'Go' ? v.replace(/^v(?=\d)/, '') : v);
  const core = stripV(version);
  // A version the interpreter cannot parse (a prerelease, a qualifier, a non-numeric form) is an
  // OSV-only match: it returns null here and is disclosed, and it can never throw.
  if (!numericVersion(core)) return null;
  const value = core.split('.').map(BigInt);
  const compare = (rawBound: unknown): number => {
    if (rawBound === '0') return 1;
    if (typeof rawBound !== 'string') throw new Error('invalid version bound');
    const bound = stripV(rawBound);
    if (!semverEco) {
      if (!numericVersion(bound)) throw new Error('unsupported version bound');
      const b = bound.split('.').map(BigInt);
      for (let i = 0; i < Math.max(b.length, value.length); i++) { const x = value[i] ?? 0n, y = b[i] ?? 0n; if (x !== y) return x > y ? 1 : -1; }
      return 0;
    }
    const m = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(bound);
    if (!m) throw new Error('unsupported version bound');
    for (let i=0;i<3;i++) { const b=BigInt(m[i+1] ?? '0'); if (value[i] !== b) return value[i] > b ? 1 : -1; }
    return m[4] ? 1 : 0;
  };
  let unsupported = false;
  for (const range of affected.ranges ?? []) {
    // OSV publishes GEM ranges for RubyGems and ECOSYSTEM ranges for PyPI; both carry the same events.
    if (!((range.type === 'SEMVER' && semverEco) || (range.type === 'ECOSYSTEM' && !semverEco)) || !Array.isArray(range.events)) { unsupported = true; continue; }
    try {
      let introduced: unknown = undefined;
      for (const event of range.events) {
        if (event.introduced !== undefined) { introduced = event.introduced; continue; }
        const upper = event.fixed ?? event.last_affected ?? event.limit;
        if (upper === undefined || introduced === undefined) throw new Error('unsupported range event');
        const atUpper = compare(upper);
        if (compare(introduced) >= 0 && (event.last_affected !== undefined ? atUpper <= 0 : atUpper < 0)) return true;
        introduced = undefined;
      }
      if (introduced !== undefined && compare(introduced) >= 0) return true;
    } catch { unsupported = true; }
  }
  return unsupported ? null : false;
}
export function parsePackageAdvisories(raw: string, name: string, version?: string, eco: Eco = 'npm', counters?: { unclassified: number }): { id: string; severity: string; aliases: string[]; versionEvidence: string }[] {
  const d = JSON.parse(raw) as Obj;
  if (!d || typeof d !== 'object' || Array.isArray(d) || d.next_page_token)
    throw new Error('incomplete OSV response');
  if (!Object.hasOwn(d, 'vulns')) {
    if (Object.keys(d).length === 0) return [];
    throw new Error('malformed OSV response');
  }
  if (!Array.isArray(d.vulns)) throw new Error('malformed advisories');
  const records = new Map<string, { id: string; severity: string; aliases: string[]; versionEvidence: string }>();
  for (const v of d.vulns) {
    // OSV's id space is open, so a record in a family we do not classify is skipped and counted, never used to discard
    // a response that also carried usable records. Identity is checked separately below, so skipping leaks nothing.
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !OSV_ID_RE.test(v.id)) {
      if (counters) counters.unclassified += 1;
      continue;
    }
    if (!Array.isArray(v.affected) || !v.affected.some((a: Obj) => a?.package?.ecosystem === eco && typeof a.package.name === 'string' && normName(eco, a.package.name) === normName(eco, name)))
      throw new Error('advisory package identity mismatch');
    if (v.withdrawn) continue;
    let versionEvidence = 'OSV query match';
    if (version) {
      const coverage = v.affected.filter((a: Obj) => a?.package?.ecosystem === eco && typeof a.package.name === 'string' && normName(eco, a.package.name) === normName(eco, name))
        .map((a: Obj) => affectedRelease(a, version, eco));
      if (coverage.includes(true)) versionEvidence = 'locally confirmed version range';
      else if (coverage.includes(null)) versionEvidence = 'OSV matched this version; local range interpretation unavailable';
      else throw new Error('advisory does not explicitly cover requested release');
    }
    const published = Date.parse(v.published), modified = Date.parse(v.modified);
    if (!Number.isFinite(published) || !Number.isFinite(modified) || published > Date.now() + 300_000 || modified > Date.now() + 300_000)
      throw new Error('invalid advisory publication time');
    const severity = typeof v.database_specific?.severity === 'string' ? v.database_specific.severity.toUpperCase() : 'UNSPECIFIED';
    const aliases = Array.isArray(v.aliases) ? v.aliases.filter((x: unknown): x is string => typeof x === 'string' && OSV_ID_RE.test(x)) : [];
    records.set(v.id, { id: v.id, severity, aliases, versionEvidence });
  }
  return [...records.values()].sort((a,b) => (SEVERITY[b.severity] ?? 0) - (SEVERITY[a.severity] ?? 0) || a.id.localeCompare(b.id));
}
export type TargetShape = 'npm' | 'pypi' | 'cve' | 'ghsa' | 'url' | 'domain' | 'other';
export type SecurityTarget =
  | { kind: 'package'; ecosystems: Eco[]; name: string; version: string; shape: 'npm' | 'pypi' | 'other'; product?: string }
  | { kind: 'multi'; targets: ProseCoordinate[] }
  | { kind: 'id'; id: string; shape: 'cve' | 'ghsa'; free_text?: true }
  | { kind: 'unsupported'; shape: 'url' | 'domain' | 'other'; purlType?: string }
  | { kind: 'text'; text: string };
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const PYPI_VERSION = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))*(?:(?:a|b|rc)(0|[1-9]\d*))?(?:\.post(0|[1-9]\d*))?(?:\.dev(0|[1-9]\d*))?$/;
const NPM_PREFIX = /^npm:/i, PYPI_PREFIX = /^(?:pip|pypi):/i;
/** purl (package URL) types this module can measure, mapped explicitly onto the ecosystem OSV is queried with. The map
 * is closed on purpose: a type that is not listed is a named gap, because substituting the nearest ecosystem would
 * answer about a package the question never named. */
const PURL_ECO: Record<string, Eco> = { npm: 'npm', pypi: 'PyPI', gem: 'RubyGems', cargo: 'crates.io', golang: 'Go', nuget: 'NuGet', maven: 'Maven', composer: 'Packagist' };
const PURL_TYPES = Object.keys(PURL_ECO);
/** Ecosystems whose registry this module reads for a current version. */
const LATEST_READABLE: Eco[] = ['npm', 'PyPI', 'RubyGems'];
/** A package URL states its own type, namespace and exact version, so nothing is guessed: pkg:maven/org.yaml/snakeyaml@2.7
 * is Maven's org.yaml:snakeyaml at 2.7 and nothing else. The version comes from the purl and never from a registry. */
export function parsePurl(target: string): { ecosystems: Eco[]; name: string; version: string } | { unsupportedType: string } | null {
  const m = /^pkg:([a-z0-9.+-]+)\/([^?#\s]+)(?:\?[^#\s]*)?(?:#\S*)?$/i.exec(target);
  if (!m) return null;
  const type = m[1].toLowerCase();
  const eco = PURL_ECO[type];
  if (!eco) return { unsupportedType: type };
  let decoded: string;
  try { decoded = decodeURIComponent(m[2]); } catch { return null; }
  const at = decoded.lastIndexOf('@');
  let name = at > 0 ? decoded.slice(0, at) : decoded;
  const version = at > 0 ? decoded.slice(at + 1) : '';
  // Maven's identity is group:artifact. npm keeps a scope, Go and Packagist keep their path; for the rest a namespace
  // is not part of the package identity, so it is dropped rather than glued onto the name.
  if (eco === 'Maven') name = name.replace('/', ':');
  else if (eco !== 'npm' && eco !== 'Go' && eco !== 'Packagist') name = name.slice(name.lastIndexOf('/') + 1);
  const nameOk = eco === 'npm'
    ? /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)
    : /^[A-Za-z0-9][A-Za-z0-9._+:/@-]{0,199}$/.test(name);
  if (!nameOk) return null;
  if (version && !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) return null;
  return { ecosystems: [eco], name, version };
}
/** Classify without logging or echoing the value. Malformed input throws 400 INVALID_TARGET. */
/**
 * A URL that unambiguously names one published package: an npm or PyPI registry page. Anything else
 * stays an unsupported target — a repository or article URL is not a package identity, and a page is
 * never crawled to guess what package it might describe. The version is taken from the URL when it
 * carries one; a URL without a version is resolved through the registry, never guessed.
 */
export function parseSecurityUrl(target: string): { ecosystems: Eco[]; name: string; version?: string } | null {
  // The module-level `URL` constant shadows the global constructor, so it is reached explicitly.
  const UrlCtor = (globalThis as unknown as { URL: { new (input: string): { hostname: string; pathname: string } } }).URL;
  let url: { hostname: string; pathname: string };
  try { url = new UrlCtor(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let parts: string[];
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  const semver = (v: string | undefined) => (v && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) ? v : undefined);
  if (host === 'registry.npmjs.org' && parts.length >= 1) {
    const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const rest = parts[0].startsWith('@') ? parts.slice(2) : parts.slice(1);
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) return null;
    return { ecosystems: ['npm'], name, version: semver(rest[0]) };
  }
  if (host === 'npmjs.com' && parts[0] === 'package' && parts[1]) {
    const name = parts[1].startsWith('@') ? parts.slice(1, 3).join('/') : parts[1];
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) return null;
    const i = parts.indexOf('v');
    return { ecosystems: ['npm'], name, version: semver(i > 0 ? parts[i + 1] : undefined) };
  }
  if (host === 'pypi.org' && parts[0] === 'project' && parts[1]) {
    if (!PYPI_NAME.test(parts[1])) return null;
    return { ecosystems: ['PyPI'], name: parts[1], version: semver(parts[2]) };
  }
  return null;
}

/** The newest version the registry itself publishes, or null when the registry does not know the
 * name. Used only to turn a version-less URL into an exact package/version; nothing is guessed. */
/** The registry's current version for a package a URL named without one, with the moment the registry said so. The
 * version is read out of the body, never assumed, and the answer has to be able to name the version it measured and when
 * that version was current: a version-less target is a moving target. */
type LatestLookup =
  | { ok: true; version: string; url: string; fetchedAt: string }
  // The three ways a version-less target can fail are three different facts and get three different
  // answers: the registry does not know the name, the registry knows it but its current version is not
  // a plain x.y.z to pin, or the registry could not be read at all.
  | { ok: false; reason: 'not_published' | 'unpinnable' | 'unreadable' | 'unreachable'; registryVersion?: string };

async function latestPublishedVersion(eco: Eco, name: string): Promise<LatestLookup> {
  const url = eco === 'npm'
    ? `https://registry.npmjs.org/${name.startsWith('@') ? name.replace('/', '%2F') : name}/latest`
    : eco === 'RubyGems'
      ? `https://rubygems.org/api/v1/versions/${encodeURIComponent(name)}/latest.json`
      : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
  let obs: { url: string; raw: string; fetchedAt: string };
  try {
    obs = await idCache.get(`latest:${eco}:${name}`, async () => {
      const abort = new AbortController(); const timer = setTimeout(() => abort.abort(), 4000);
      try {
        const r = await fetch(url, { redirect: 'error', signal: abort.signal, headers: { accept: 'application/json', 'user-agent': 'VeriReceipt/2.0 package advisory observer' } });
        if (!r.ok) { try { await r.body?.cancel(); } catch { /* body already closed */ } throw new Error(`registry HTTP ${r.status}`); }
        return { url, raw: await r.text(), fetchedAt: new Date().toISOString() };
      } finally { clearTimeout(timer); }
    });
  } catch (err) {
    // A 404 is the registry saying it does not publish the name; anything else is a read that failed.
    const m = err instanceof Error ? err.message : '';
    return { ok: false, reason: /HTTP 404\b/.test(m) ? 'not_published' : 'unreachable' };
  }
  try {
    const j = JSON.parse(obs.raw);
    const v = eco === 'npm' ? j?.version : eco === 'RubyGems' ? j?.version : j?.info?.version;
    // A 200 body that carries no version string is not the registry saying it does not publish the name.
    if (typeof v !== 'string' || !v) return { ok: false, reason: 'unreadable' };
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)) return { ok: false, reason: 'unpinnable', registryVersion: v };
    return { ok: true, version: v, url: obs.url, fetchedAt: obs.fetchedAt };
  } catch { return { ok: false, reason: 'unreachable' }; }
}

/** A package coordinate lifted out of a sentence, with the ecosystems the sentence's own wording points at. */
export interface ProseCoordinate { ecosystems: Eco[]; name: string; version: string; product?: string }
/** Products whose package identity has been verified against the registry, so a question that names the product can be
 * measured. Deliberately small: an entry exists only where the registry name matches exactly and the entry's own
 * description or publisher is consistent with the product. Anything else refuses by name rather than guessing, because
 * the registries carry placeholder packages under exactly the generic names these questions use (npm openssh@1.1.0 is
 * not OpenSSH, and PyPI openemr is a third-party API connector, not the OpenEMR application). */
const PRODUCT_PACKAGES: { match: RegExp; product: string; ecosystems: Eco[]; name: string; verified: string }[] = [
  { match: /\bclaude[- ]code\b/i, product: 'Claude Code', ecosystems: ['npm'], name: '@anthropic-ai/claude-code', verified: 'registry.npmjs.org/@anthropic-ai/claude-code, description names Anthropic\'s own assistant CLI' },
];
/** Words that are never a package name even when a version follows them. */
const NOT_A_PACKAGE = new Set(['cve', 'ghsa', 'pysec', 'osv', 'python', 'npm', 'node', 'ruby', 'pip', 'java', 'php', 'go', 'cargo', 'maven', 'nuget', 'composer', 'version', 'the', 'and', 'for', 'with', 'from', 'this', 'that', 'section', 'page', 'step']);
/** The package coordinates a sentence names. Explicit versions only: a version nobody stated is never invented here, and
 * a product name reaches a registry only through the verified map. An empty result means the sentence names nothing this
 * intent can measure, which the caller answers as a named refusal. */
export function extractProseTargets(prose: string): ProseCoordinate[] {
  const hint = (index: number): Eco[] => {
    const window = prose.slice(Math.max(0, index - 140), index + 140);
    if (/\bnpm\b|\bnode(?:\.js)?\b|package\.json/i.test(window)) return ['npm'];
    if (/\bpypi\b|\bpip\b|\bpython\b|requirements\.txt/i.test(window)) return ['PyPI'];
    if (/\brubygems?\b|\bgem\b|\bruby\b/i.test(window)) return ['RubyGems'];
    return ['npm', 'PyPI'];
  };
  const found = new Map<string, ProseCoordinate>();
  const add = (rawName: string, rawVersion: string, index: number) => {
    const name = rawName.replace(/^[\s"'([{]+|[\s"')\]},.:;]+$/g, '');
    const version = rawVersion.replace(/[.,;:)\]]+$/, '');
    if (!name || name.length > 100 || NOT_A_PACKAGE.has(name.toLowerCase())) return;
    if (!/^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,99}$/.test(name)) return;
    if (!/^[0-9][0-9A-Za-z.+_-]{0,63}$/.test(version)) return;
    const key = `${name}@${version}`.toLowerCase();
    if (!found.has(key)) found.set(key, { ecosystems: hint(index), name, version });
  };
  for (const m of prose.matchAll(/(?<![\w/@-])((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+)(?!\w|\.\d)/gi)) add(m[1], m[2], m.index ?? 0);
  for (const m of prose.matchAll(/(?<![\w/])([a-z0-9][a-z0-9._-]*)==(\d+(?:\.\d+)+)/gi)) add(m[1], m[2], m.index ?? 0);
  // A scoped npm name is one token: without the optional @scope/ prefix the engine rejects "claude-code" after the slash
  // and matches "code" after the hyphen, answering about a package the question never named. The lookbehind excludes a
  // hyphen so no fragment of a hyphenated name is ever taken for a name.
  for (const m of prose.matchAll(/(?<![\w/@-])((?:@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z][A-Za-z0-9._-]*)\s+(?:version\s+|v)?(\d+\.\d+(?:\.\d+)?(?:[a-z]\d*)?)(?!\w|\.\d)/g)) add(m[1], m[2], m.index ?? 0);
  // The map runs even when a coordinate was found. A question can name the product and a package that only points at it
  // ("claude-code 1.0.0" next to the official @anthropic-ai/claude-code), and answering only the pointer while the bare
  // name resolves to the official package is the same product getting two targets with nothing in the answer saying so.
  const mapped = PRODUCT_PACKAGES.find((entry) => entry.match.test(prose));
  if (mapped) {
    const existing = [...found.values()].find((c) => c.name.toLowerCase() === mapped.name.toLowerCase());
    if (existing) existing.product = mapped.product;
    else found.set(`${mapped.name}@`, { ecosystems: mapped.ecosystems, name: mapped.name, version: '', product: mapped.product });
  }
  return [...found.values()];
}
export function parseSecurityTarget(target: string | undefined): SecurityTarget {
  const bad = () => badRequest('INVALID_TARGET', 'target must be npm:name@x.y.z, pip:name@version, PyPI:name@version, name@x.y.z, or a CVE-/GHSA- id');
  if (!target || target.length > 256 || target !== target.trim()) throw bad();
  const cve = /^CVE-(\d{4})-(\d{4,19})$/i.exec(target);
  if (cve) return { kind: 'id', id: `CVE-${cve[1]}-${cve[2]}`, shape: 'cve' };
  const ghsa = /^GHSA-([23456789cfghjmpqrvwx]{4})-([23456789cfghjmpqrvwx]{4})-([23456789cfghjmpqrvwx]{4})$/i.exec(target);
  if (ghsa) return { kind: 'id', id: `GHSA-${ghsa[1]}-${ghsa[2]}-${ghsa[3]}`.toLowerCase().replace('ghsa-', 'GHSA-'), shape: 'ghsa' };
  // A package URL is a package identity in its own vocabulary: it names the ecosystem and the exact version, so it is
  // parsed before the URL branch and never resolved through a registry lookup.
  const purl = parsePurl(target);
  if (purl) {
    if ('unsupportedType' in purl) return { kind: 'unsupported', shape: 'other', purlType: purl.unsupportedType };
    return { kind: 'package', ecosystems: purl.ecosystems, name: purl.name, version: purl.version, shape: 'other' };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^www\./i.test(target)) {
    const resolved = parseSecurityUrl(target);
    if (!resolved) return { kind: 'unsupported', shape: 'url' };
    return { kind: 'package', ecosystems: resolved.ecosystems, name: resolved.name, version: resolved.version ?? '', shape: 'other' };
  }
  // A prefixed name with no version is the same version-less shape as a bare name: the registry's
  // current version is resolved and named in the answer, not refused for want of a version.
  if (NPM_PREFIX.test(target) && target.slice(4).indexOf("@", 1) === -1) {
    const name = target.slice(4);
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw bad();
    return { kind: 'package', ecosystems: ['npm'], name, version: '', shape: 'npm' };
  }
  if (NPM_PREFIX.test(target)) { const p = parsePackageTarget(target); return { kind: 'package', ecosystems: ['npm'], ...p, shape: 'npm' }; }
  if (PYPI_PREFIX.test(target) && !/@/.test(target.slice(target.indexOf(':') + 1))) {
    const name = target.slice(target.indexOf(':') + 1);
    if (!PYPI_NAME.test(name)) throw bad();
    return { kind: 'package', ecosystems: ['PyPI'], name, version: '', shape: 'pypi' };
  }
  if (PYPI_PREFIX.test(target)) {
    const m = /^[^:]+:([^@]+)@([^@]+)$/.exec(target);
    if (!m || !PYPI_NAME.test(m[1]) || !PYPI_VERSION.test(m[2])) throw bad();
    return { kind: 'package', ecosystems: ['PyPI'], name: m[1], version: m[2], shape: 'pypi' };
  }
  // "Ecosystem:package@version" for every ecosystem OSV covers. The name may itself contain a
  // colon (Maven's group:artifact), so the package part is greedy up to the last @.
  const prefixed = /^([A-Za-z][A-Za-z0-9.+_-]{1,15}):(.+)@(\S+)$/.exec(target);
  if (prefixed) {
    const eco = OSV_PREFIX[prefixed[1].toLowerCase()];
    if (eco) {
      const name = prefixed[2], version = prefixed[3];
      if (!/^[A-Za-z0-9][A-Za-z0-9._+:/@-]{0,199}$/.test(name) || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) throw bad();
      return { kind: 'package', ecosystems: [eco], name, version, shape: 'other' };
    }
  }
  const eco = /^([a-z][a-z0-9+._-]{0,30}):[^@\s]+@\S+$/i.exec(target);
  if (eco) return { kind: 'unsupported', shape: 'other' };
  // Free text that names exactly one advisory id is an id lookup, not a malformed target: the
  // question "is GHSA-xxxx applicable to this package" is answered by the advisory record itself.
  if (/\s/.test(target)) {
    // Solidity source is code, and a line like "pragma solidity 0.8.28" would otherwise be read as a package named
    // solidity at version 0.8.28. It is routed to the text path, which refuses it by name because none of the six
    // checks covers Solidity.
    if (isSolidity(target)) return { kind: 'text', text: target };
    const ids = [...target.matchAll(/\b(GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}|CVE-\d{4}-\d{4,19})\b/gi)].map(m => m[1].toUpperCase());
    // Same canonical form the id parser uses: GHSA- prefix upper, the rest lower; CVE upper.
    const canon = (id: string) => id.toUpperCase().startsWith('GHSA-') ? 'GHSA-' + id.slice(5).toLowerCase() : id.toUpperCase();
    const unique = [...new Set(ids.map(canon))];
    if (unique.length > 1) throw badRequest('INVALID_TARGET', 'the target names more than one advisory id; send exactly one CVE- or GHSA- id');
    if (unique.length === 1) {
      const id = unique[0];
      return { kind: 'id', id, shape: id.startsWith('GHSA-') ? 'ghsa' : 'cve', free_text: true };
    }
    // A sentence that names package coordinates, or a product the verified map carries, is measurable. More than one
    // coordinate is answered package by package rather than by picking one and hiding the rest.
    const prose = extractProseTargets(target);
    if (prose.length === 1) return { kind: 'package', ...prose[0], shape: 'other' };
    if (prose.length > 1) return { kind: 'multi', targets: prose };
    // Free text that carries a code construct and names no package and no advisory id is code to check, not a malformed
    // target. A sentence that names nothing measurable never reaches this branch, because looksLikeCode requires an
    // actual construct, so the prose refusals keep their shape.
    if (looksLikeCode(target)) return { kind: 'text', text: target };
  }
  // A bare domain names a website. This intent reviews package advisories and advisory ids, not websites, so the shape
  // is recognised and answered with that limitation rather than with a wrong-shape message about package@version.
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i.test(target)) return { kind: 'unsupported', shape: 'domain' };
  // A bare package name is a package with no version. The version-less path resolves the registry's current version and
  // discloses that it did, so this is a real lookup rather than a refusal of a shape callers actually send.
  if (target.length <= 214 && !/^(?:cve|ghsa|pysec|osv)-/i.test(target) && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(target)) {
    const bare: Eco[] = ['npm'];
    if (PYPI_NAME.test(target)) bare.push('PyPI');
    return { kind: 'package', ecosystems: bare, name: target, version: '', shape: 'other' };
  }
  const m = /^([^@]+)@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(target);
  if (!m) throw bad();
  const version = `${m[2]}.${m[3]}.${m[4]}`;
  const ecosystems: Eco[] = [];
  if (/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(m[1])) ecosystems.push('npm');
  if (PYPI_NAME.test(m[1])) ecosystems.push('PyPI');
  if (!ecosystems.length) throw bad();
  return { kind: 'package', ecosystems, name: m[1], version, shape: 'other' };
}
const QUERY_URL = URL;
const VULN_URL = 'https://api.osv.dev/v1/vulns/';
async function fetchOsv(url: string, init: RequestInit, allow404 = false): Promise<{ url: string; raw: string; fetchedAt: string; status: number }> {
  if (!budget.take()) throw new Error('OSV source rate budget exhausted');
  const abort = new AbortController(); const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const r = await fetch(url, { ...init, redirect: 'error', signal: abort.signal,
      headers: { accept: 'application/json', 'user-agent': 'VeriReceipt/2.0 package advisory observer', ...(init.method === 'POST' ? { 'content-type': 'application/json' } : {}) } });
    if (!r.ok && !(allow404 && r.status === 404)) { try { await r.body?.cancel(); } catch { /* body already closed */ } throw new Error(`OSV HTTP ${r.status}`); }
    const reader = r.body?.getReader(); if (!reader) throw new Error('OSV body missing');
    const parts: Uint8Array[] = []; let bytes = 0;
    try { while (true) { const p = await reader.read(); if (p.done) break; bytes += p.value.byteLength;
      if (bytes > 1_000_000) { await reader.cancel(); throw new Error('OSV body limit'); } parts.push(p.value); }
    } finally { reader.releaseLock(); }
    return { url, raw: Buffer.concat(parts).toString('utf8'), fetchedAt: new Date().toISOString(), status: r.status };
  } finally { clearTimeout(timer); }
}
async function query(name: string, version: string, eco: Eco = 'npm') {
  const o = await fetchOsv(QUERY_URL, { method: 'POST', body: JSON.stringify({ package: { name, ecosystem: OSV_ECOSYSTEM[eco] }, version }) });
  parsePackageAdvisories(o.raw, name, version, eco, { unclassified: 0 });
  return { url: QUERY_URL, raw: o.raw, fetchedAt: o.fetchedAt };
}
export interface VulnRecord { id: string; aliases: string[]; severity: string; cvss: string[]; packages: string[]; references: string[]; summary: string | null; published: string | null; modified: string | null; withdrawn: boolean }
/** Parse an OSV /v1/vulns/{id} body; refuses a record that is not the requested id or one of its aliases. */
export function parseVulnRecord(raw: string, requested: string): VulnRecord {
  const v = JSON.parse(raw) as Obj;
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.id !== 'string') throw new Error('malformed OSV vulnerability');
  const aliases = Array.isArray(v.aliases) ? v.aliases.filter((x: unknown): x is string => typeof x === 'string' && OSV_ID_RE.test(x)) : [];
  if (!OSV_ID_RE.test(v.id)) throw new Error('unexpected OSV id');
  if (v.id.toUpperCase() !== requested.toUpperCase() && !aliases.some(a => a.toUpperCase() === requested.toUpperCase())) throw new Error('OSV record identity mismatch');
  const packages = [...new Set((Array.isArray(v.affected) ? v.affected : []).map((a: Obj) => typeof a?.package?.name === 'string' && typeof a.package.ecosystem === 'string' ? `${a.package.ecosystem}:${a.package.name}` : '').filter(Boolean))] as string[];
  const cvss = (Array.isArray(v.severity) ? v.severity : []).filter((s: Obj) => typeof s?.type === 'string' && typeof s.score === 'string').map((s: Obj) => `${s.type}: ${s.score}`);
  const references = [...new Set((Array.isArray(v.references) ? v.references : []).map((r: Obj) => r?.url).filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u)))].slice(0, 20) as string[];
  const label = typeof v.database_specific?.severity === 'string' ? v.database_specific.severity.toUpperCase() : 'UNSPECIFIED';
  return { id: v.id, aliases, severity: label, cvss, packages, references, summary: typeof v.summary === 'string' ? v.summary.slice(0, 300) : null,
    published: typeof v.published === 'string' ? v.published : null, modified: typeof v.modified === 'string' ? v.modified : null, withdrawn: !!v.withdrawn };
}
let idCache = new PublicBodyCache(64, 5 * 60_000);
export function resetPackageSecurityForTests(): void { cache = new PublicBodyCache(64, 5 * 60_000); idCache = new PublicBodyCache(64, 5 * 60_000); budget = new StartBudget(30, 60_000); }
async function persist(receipt: ReturnType<typeof makeReceipt>, evidence: string) {
  try { await saveReceipt(receipt, evidence); }
  catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'receipt evidence could not be stored; answer unavailable'); }
}
const NOT_AUDIT = 'This is a known-advisory lookup, not a source-code audit, exploitability assessment or complete security review.';
function refuseUnsupported(t: Extract<SecurityTarget, { kind: 'unsupported' }>): never {
  if (t.purlType) throw unprocessable('ECOSYSTEM_NOT_COVERED', `the purl type "${t.purlType}" is not one this intent carries; carried purl types are ${PURL_TYPES.join(', ')}, as pkg:type/name@version. No lookup ran, so no vulnerability count or verdict is issued`);
  throw unprocessable('ECOSYSTEM_NOT_COVERED', `${t.shape === 'url' ? 'URL targets are' : 'this ecosystem is'} not covered; covered: npm, PyPI and RubyGems name@exact-version, and CVE-/GHSA- ids via OSV. No lookup ran, so no vulnerability count or verdict is issued`);
}
async function handleIdLookup(t: Extract<SecurityTarget, { kind: 'id' }>): Promise<Record<string, unknown>> {
  let obs;
  try { obs = await idCache.get(t.id, async () => { const o = await fetchOsv(VULN_URL + encodeURIComponent(t.id), { method: 'GET' }, true);
    if (o.status !== 404) parseVulnRecord(o.raw, t.id); else { const j = JSON.parse(o.raw); if (j?.code !== 5) throw new Error('unexpected OSV 404'); }
    return { url: VULN_URL + t.id, raw: o.raw, fetchedAt: o.fetchedAt }; }); }
  catch (error) {
    // A sentence that named an advisory is a limitation, not an error, when OSV cannot answer.
    if (t.free_text) return sourceUnavailable('ADVISORY_SOURCE_UNAVAILABLE', 'the advisory id is a valid lookup target but OSV did not answer; no vulnerability count is issued, and absence of a result is not evidence of security');
    throw error instanceof ApiError ? error : upstreamUnavailable('OSV_UNAVAILABLE', 'complete OSV vulnerability record unavailable');
  }
  const source = VULN_URL + t.id;
  const found = typeof JSON.parse(obs.raw)?.id === 'string';
  const rec = found ? parseVulnRecord(obs.raw, t.id) : null;
  if (!rec || rec.withdrawn) throw unprocessable('NO_ADVISORY_COVERAGE', rec ? 'OSV marks this record withdrawn, so there is no active advisory to rate; no verdict is issued' : 'OSV has no record for this id; absence from one database is not proof the id is harmless, and no verdict is issued');
  const evidence = JSON.stringify({ target: t.id, request: { method: 'GET', path: `/v1/vulns/${t.id}` }, source_url: source, fetched_at: obs.fetchedAt, record: rec, source_raw_body: obs.raw,
    scope: 'OSV lookup by id; one database; a record lookup, not a statement that any dependency is affected' });
  const receipt = makeReceipt('SECURITY_REVIEW_GENERAL', source, evidence, 'OSV single database, lookup by advisory id'); receipt.fetched_at = obs.fetchedAt;
  await persist(receipt, evidence);
  const sev = rec.cvss.length ? `${rec.severity}; ${rec.cvss.join('; ')}` : rec.severity;
  const summary = `OSV has a record for ${rec.id}${rec.aliases.length ? ` (aliases ${rec.aliases.join(', ')})` : ''}: severity ${sev}; OSV lists ${rec.packages.length ? rec.packages.join(', ') : 'no package'} as affected.${rec.summary ? ` ${rec.summary}` : ''} This is a record lookup by id only. It does not say whether your dependency, at the version you use, is affected. ${NOT_AUDIT}`;
  return envelope('SECURITY_REVIEW_GENERAL', { target: t.id, target_shape: t.shape, vulnerability_count: 1, count_kind: 'active_advisory_records',
    issues: [`${rec.id}${rec.aliases.length ? ` (${rec.aliases.join(', ')})` : ''}; severity ${sev}`],
    aliases: rec.aliases, affected_packages: rec.packages, severity_scores: rec.cvss, references: rec.references, published: rec.published, modified: rec.modified,
    summary, observed_at: obs.fetchedAt }, receipt,
    { answer: summary, verdict: 'Needs changes', confidence: 0.85,
      source: `${source}; lookup by id; retrieved ${obs.fetchedAt}; cached at most 5 minutes; not a safety guarantee` });
}
async function observePackage(eco: Eco, name: string, version: string) {
  try { return await cache.get(`${eco}:${name}@${version}`, () => query(name, version, eco)); }
  catch { throw upstreamUnavailable('OSV_UNAVAILABLE', 'complete identity-matching package advisory evidence unavailable'); }
}
export function targetShapeOf(target: unknown): TargetShape {
  try { if (typeof target !== 'string') return 'other'; const t = parseSecurityTarget(target);
    return t.kind === 'package' ? (t.shape === 'other' ? 'other' : t.shape) : t.kind === 'multi' ? 'other' : t.kind === 'text' ? 'other' : t.shape; } catch { return 'other'; }
}
const TARGET_LEN_EDGES: [number, string][] = [[0, '0'], [15, '1-15'], [31, '16-31'], [32, '32'], [39, '33-39'], [40, '40'], [63, '41-63'], [64, '64'], [127, '65-127'], [128, '128'], [256, '129-256']];
/** Closed-vocabulary labels for a target whose shape is "other", for the INVALID_TARGET refusal log only. Never the value or any part of it. */
export function targetOtherClass(target: unknown): Record<string, unknown> {
  const v = typeof target === 'string' ? target : '';
  const len_bucket = TARGET_LEN_EDGES.find(([max]) => v.length <= max)?.[1] ?? '>256';
  const ats = (v.match(/@/g) ?? []).length, lastAt = v.lastIndexOf('@');
  const ver = ats > 0 && lastAt > 0 ? v.slice(lastAt + 1) : null;
  const version_shape = ver === null ? 'none' : /^\d+\.\d+\.\d+$/.test(ver) ? 'x.y.z' : /^\d+\.\d+$/.test(ver) ? 'x.y' : /^\d+$/.test(ver) ? 'x'
    : /[\^~<>=*|,]/.test(ver) || / - /.test(ver) ? 'range_char' : /^[A-Za-z][A-Za-z0-9._-]*$/.test(ver) ? 'tag_word' : 'other';
  const prefix_class = /^cve-/i.test(v) ? 'cve' : /^ghsa-/i.test(v) ? 'ghsa' : /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? 'scheme' : /^npm:/i.test(v) ? 'npm' : /^pip:/i.test(v) ? 'pip' : /^pypi:/i.test(v) ? 'pypi' : 'other';
  return { len_bucket, has_at: ats > 0, at_count: ats === 0 ? '0' : ats === 1 ? '1' : '2+', has_colon: v.includes(':'), prefix_class, version_shape, has_slash: v.includes('/'), has_whitespace: /\s/.test(v) };
}
/** A target we do not cover: every value is null, no lookup ran, no receipt is written,
 * the receipt's vote slot stays empty, and the caller's string is not echoed. */
/**
 * A covered target whose source was queried and did not answer. This is evidence of an attempt,
 * so unlike a request that could not be read it stores a receipt: attempted source named, nothing
 * measured, absence of a result explicitly not evidence of security.
 */
async function sourceUnavailable(code: string, reason: string): Promise<Record<string, unknown>> {
  const evidence = JSON.stringify({
    reason_code: code, reason, attempted_source: 'OSV query endpoint (https://api.osv.dev/v1/query)',
    fetched_at: null, measured: false, vulnerability_count: null,
    scope: 'the target parsed and OSV was queried; the source did not answer, so nothing was measured, and absence of a result is not evidence of security',
  });
  const receipt = makeReceipt('SECURITY_REVIEW_GENERAL', 'https://api.osv.dev/v1/query', evidence, 'OSV query attempted; source did not answer; nothing measured');
  try { await saveReceipt(receipt, evidence); }
  catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'evidence of the attempted source could not be stored; answer unavailable'); }
  return envelope('SECURITY_REVIEW_GENERAL', {
    target: null, target_shape: null, vulnerability_count: null, count_kind: null, issues: [], summary: null, observed_at: null,
    measured: false, reason_code: code, reason, receipt_stored: true,
  }, receipt, { answer: `No value was measured: ${reason}`, verdict: 'unverified', confidence: 0, source: 'OSV query attempted; no response received' });
}
async function securityUnmeasured(code: string, reason: string): Promise<Record<string, unknown>> {
  // Nothing the caller typed is echoed back: the limitation names the accepted formats and
  // the ecosystem class only, so a target never leaves the service inside an answer.
  const answer = await unmeasuredAnswer('SECURITY_REVIEW_GENERAL', code, reason, {
    target: null, target_shape: null, vulnerability_count: null, count_kind: null, issues: [], summary: null, observed_at: null,
  });
  const receipt = answer.receipt as Record<string, unknown> | undefined;
  if (receipt) receipt.quorum_votes = null;
  return answer;
}
/** Whether the registry itself publishes this exact version, read out of the registry's own answer.
 * true and false are the registry's answers; null is a registry we could not reach, an answer we could not read, or an
 * ecosystem whose registry this handler does not query.
 *
 * A status code is not that fact. PyPI answers 200 for a version string it does not publish and returns its nearest
 * published version instead: pypi.org/pypi/six/1.16.0.0/json answers 200 with info.version 1.16.0. So every ecosystem
 * whose answer carries the version is compared against the requested version exactly, and a body that cannot be read or
 * parsed is a null, which keeps the refusal. RubyGems' versions/<v>.json is keyed by the exact version and answers 404
 * for anything else, so a 2xx there is the fact itself. */
async function publishedExactVersion(eco: Eco, name: string, version: string): Promise<boolean | null> {
  const npmName = name.startsWith('@') ? name.replace('/', '%2F') : name;
  const lower = (v: string) => v.toLowerCase();
  // Two shapes of answer: a registry endpoint whose path carries the exact version (a 2xx is the registry publishing
  // it, a 404 is the registry saying it does not), and a document whose body names the version it answered for.
  const binary = eco === 'Maven'
    ? `https://repo1.maven.org/maven2/${name.split(':')[0].split('.').join('/')}/${name.split(':')[1] ?? name}/${version}/${name.split(':')[1] ?? name}-${version}.pom`
    : eco === 'NuGet'
      ? `https://api.nuget.org/v3-flatcontainer/${lower(name)}/${lower(version)}/${lower(name)}.${lower(version)}.nupkg`
      : null;
  const url = binary ?? (eco === 'npm'
    ? `https://registry.npmjs.org/${npmName}/${version}`
    : eco === 'RubyGems'
      ? `https://rubygems.org/api/v2/rubygems/${encodeURIComponent(name)}/versions/${version}.json`
      : eco === 'PyPI'
        ? `https://pypi.org/pypi/${encodeURIComponent(name)}/${version}/json`
        : eco === 'crates.io'
          ? `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
          : eco === 'Go'
            ? `https://proxy.golang.org/${name}/@v/${/^v/.test(version) ? version : `v${version}`}.info`
            : eco === 'Packagist'
              ? `https://repo.packagist.org/p2/${name}.json`
              : null);
  if (!url) return null;
  const abort = new AbortController(); const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const r = await fetch(url, { redirect: 'error', signal: abort.signal, headers: { accept: 'application/json', 'user-agent': 'VeriReceipt/2.0 package advisory observer' } });
    if (r.status === 404) { try { await r.body?.cancel(); } catch { /* body already closed */ } return false; }
    if (!r.ok) { try { await r.body?.cancel(); } catch { /* body already closed */ } return null; }
    if (binary) { try { await r.body?.cancel(); } catch { /* body already closed */ } return true; }
    let body: string;
    try { body = await r.text(); } catch { return null; }
    if (body.length > 262144) return null;
    // The versions endpoint is the exact version in its own path: a 2xx is the registry publishing it.
    if (eco === 'RubyGems') return true;
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return null; }
    const o = (parsed ?? {}) as Record<string, any>;
    if (eco === 'Packagist') {
      const rows = o?.packages?.[name];
      if (!Array.isArray(rows)) return null;
      return rows.some((row: any) => row?.version === version || row?.version_normalized === version);
    }
    // The Go module proxy always writes the version with a leading v; that prefix is syntax, not a different release.
    const same = (published: string) => eco === 'Go'
      ? published.replace(/^v/, '') === version.replace(/^v/, '')
      : published === version;
    const published = eco === 'PyPI' ? o?.info?.version
      : eco === 'crates.io' ? o?.version?.num
        : eco === 'Go' ? o?.Version
          : o?.version;
    if (typeof published !== 'string') return null;
    return same(published);
  } catch { return null; } finally { clearTimeout(timer); }
}

/** A completed OSV query that returned zero active advisories for a version the registry publishes. The verdict is the
 * field's own enum value; the answer states what was measured, against which database, at which timestamp, and what it
 * is not. This is a measurement of OSV's record for a real key, never a claim that the code is safe. */
interface VersionResolution { resolved_from: string; ecosystem: Eco; version: string; resolved_at: string; registry_url: string }
async function secureReview(eco: Eco, name: string, version: string, observation: { raw: string; fetchedAt: string }, resolved?: VersionResolution, product?: string): Promise<Record<string, unknown>> {
  const target = `${name}@${version}`;
  // A version-less target resolves to a version nobody chose, so the answer names the version and the moment it was
  // current: a measurement of a moving target must not read like a claim about a fixed one.
  const resolvedSentence = resolved
    ? ` The target named no version: this answer resolved the registry's current version ${version} at ${resolved.resolved_at}, and zero active advisories in OSV is that exact version's record, not whatever the registry publishes later.`
    : '';
  // A question that named a product rather than a package says which package the product was taken to mean, so a wrong
  // mapping is visible in the answer instead of silent.
  const productSentence = product ? ` The question named ${product}, which this intent resolves to ${eco} ${name}; that mapping is stated so it can be checked.` : '';
  const summary = `OSV reports no active known advisory record for ${eco} ${target} as of ${observation.fetchedAt}.${resolvedSentence}${productSentence} One database's record for this exact version, not a guarantee of safety, and not a source-code audit, exploitability assessment or complete security review.`;
  const evidence = JSON.stringify({ target, request: { package: { name, ecosystem: eco }, version }, source_url: URL,
    fetched_at: observation.fetchedAt, advisories: [], vulnerability_count: 0, source_raw_body: observation.raw,
    scope: `OSV query membership for exact ${eco} package/version, completed with zero active matching advisory records; the registry confirms this exact version is published, so the empty answer is about a real key; no transitive dependency scan${resolved ? `; the version was resolved from the registry's current version at ${resolved.resolved_at}, so the answer is about that version and not about later ones` : ''}`,
    registry_confirms_version: true, version_resolution: resolved ?? null });
  const receipt = makeReceipt('SECURITY_REVIEW_GENERAL', URL, evidence, `OSV single database, exact ${eco} package/version, zero active advisories; registry-confirmed version; known-advisory coverage only`);
  receipt.fetched_at = observation.fetchedAt;
  await persist(receipt, evidence);
  return envelope('SECURITY_REVIEW_GENERAL', { target, ecosystem: eco, vulnerability_count: 0, count_kind: 'active_advisory_records', issues: [], summary,
    observed_at: observation.fetchedAt }, receipt, { answer: summary, verdict: 'Secure', confidence: 0.85,
      source: `${URL}; exact ${eco} package/version; retrieved ${observation.fetchedAt}; zero active advisories in one database is not a safety guarantee` });
}

export async function handlePackageSecurity(q: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await securityReview(q); }
  catch (error) {
    if (error instanceof ApiError && (error.code === 'INVALID_TARGET' || error.code === 'ECOSYSTEM_NOT_COVERED' || error.code === 'CURRENT_VERSION_NOT_PINNABLE' || error.code === 'REGISTRY_UNREACHABLE' || error.code === 'REGISTRY_BODY_UNREADABLE')) {
      return securityUnmeasured(error.code, error.message);
    }
    throw error;
  }
}
/** A sentence that names several packages is answered package by package. The reported count is the worst of them,
 * because that is the one a reader has to act on, and every package is named with its own count so nothing is hidden.
 * A package that could not be resolved is named with its refusal rather than dropped. */
async function handleMultiTargets(t: Extract<SecurityTarget, { kind: 'multi' }>): Promise<Record<string, unknown>> {
  const rows: { label: string; out?: Record<string, any>; refusal?: string; product?: string }[] = [];
  for (const c of t.targets) {
    const label = c.version ? `${c.name}@${c.version}` : c.name;
    // A mapped product states no version, so its target is the name alone and the registry's current version is resolved
    // and disclosed by the single-target path; a stated version is passed through untouched.
    const target = c.version
      ? (c.ecosystems.length === 2 ? `${c.name}@${c.version}` : `${c.ecosystems[0]}:${c.name}@${c.version}`)
      : (c.ecosystems.length === 2 ? c.name : `${c.ecosystems[0]}:${c.name}`);
    try {
      rows.push({ label, out: (await securityReview({ target })) as Record<string, any>, product: c.product });
    } catch (error) {
      if (error instanceof ApiError) rows.push({ label, refusal: error.code, product: c.product });
      else throw error;
    }
  }
  const answered = rows.filter((r): r is { label: string; out: Record<string, any>; product?: string } => !!r.out);
  const refused = rows.filter((r) => !r.out);
  // A question about a product is not answered by measuring a different package. If the product's own target did not
  // run, the fields are unverified with no count, and the packages that did run stay in the listing so nothing measured
  // is thrown away.
  const productRow = rows.find((r) => r.product);
  const productUnmeasured = !!productRow && !productRow.out;
  const listing = rows.map((r) => r.out
    ? `${r.label}: ${r.out.vulnerability_count} active known advisory record(s), verdict ${r.out.verdict}`
    : `${r.label}: not resolved (${r.refusal})`).join('; ');
  if (!answered.length) {
    throw unprocessable('NO_ADVISORY_COVERAGE', `none of the ${rows.length} package versions this question names could be measured: ${listing}. No vulnerability count and no verdict is issued`);
  }
  // On a tie the product target is named, never the pointer package that happens to be listed first.
  const worstCount = Math.max(...answered.map((r) => Number(r.out.vulnerability_count ?? 0)));
  const tied = answered.filter((r) => Number(r.out.vulnerability_count ?? 0) === worstCount);
  const worst = tied.find((r) => r.product) ?? tied[0];
  const worstLabel = tied.length > 1 ? tied.map((r) => r.label).join(' and ') : worst.label;
  const productTargets = t.targets.filter((c) => c.product);
  const productNote = productTargets.length
    ? ` The question named ${productTargets.map((c) => c.product).join(', ')}, which this intent resolves to ${productTargets.map((c) => `${c.ecosystems[0]} ${c.name}`).join(', ')}; that package is measured alongside anything else the question named, so the two targets are visible side by side.`
    : '';
  const unmeasuredNote = productUnmeasured
    ? ` The product this question names could not be measured (${productRow.refusal}), so the reported verdict and count are unverified and null rather than the pointer package's numbers; the measured packages are listed above and nothing measured is discarded.`
    : '';
  const summary = productUnmeasured
    ? `The question names ${rows.length} package versions. ${listing}.${productNote}${unmeasuredNote} This is a package-version advisory lookup, not a source-code audit, exploitability assessment or complete security review.`
    : `The question names ${rows.length} package versions. ${listing}. The count reported is the worst of those packages: ${worst.out.vulnerability_count} active known advisory record(s) for ${worstLabel}, verdict ${worst.out.verdict}.${productNote} This is a package-version advisory lookup, not a source-code audit, exploitability assessment or complete security review.`;
  return {
    ...worst.out,
    count_kind: productUnmeasured ? null : 'active_advisory_records',
    target: rows.map((r) => r.label).join(', '),
    vulnerability_count: productUnmeasured ? null : worst.out.vulnerability_count,
    verdict: productUnmeasured ? 'unverified' : worst.out.verdict,
    confidence: productUnmeasured ? 0 : worst.out.confidence,
    summary,
    answer: summary,
    issues: answered.flatMap((r) => (Array.isArray(r.out.issues) ? r.out.issues : [])),
    packages: rows.map((r) => ({ package: r.label, vulnerability_count: r.out?.vulnerability_count ?? null, verdict: r.out?.verdict ?? 'unverified', refusal: r.refusal ?? null, product: r.product ?? null })),
    worst_package: productUnmeasured ? null : worstLabel,
    refused_packages: refused.map((r) => r.label),
  };
}
/** A code snippet the caller supplied, answered by the six declared pattern checks. The count is a count of matched
 * patterns and the answer says so in count_kind: it is not an advisory count, no dependency is resolved, and nothing in
 * the text is executed. Each finding quotes the line that matched, so the reader can check the match rather than trust
 * a number. A text carrying no code keeps the shape refusal, and Solidity is refused by name because none of the six
 * checks covers it. */
const TEXT_CHECK_SOURCE = 'urn:verireceipt:security-review:pattern-checks';
async function handleTextReview(t: Extract<SecurityTarget, { kind: 'text' }>): Promise<Record<string, unknown>> {
  const result = runTextChecks(t.text);
  if (result.kind === 'solidity') {
    return securityUnmeasured('SOLIDITY_NOT_CHECKED', 'the target is Solidity source, and the six checks this intent runs do not cover Solidity: a SQL string built by concatenation, a shell command built from a value, a weak password hash, unsafe deserialisation, HTML injection and path traversal. No vulnerability count and no verdict is issued');
  }
  if (result.kind === 'not_code') {
    return securityUnmeasured('INVALID_TARGET', 'target must be npm:name@x.y.z, pip:name@version, PyPI:name@version, name@x.y.z, a CVE-/GHSA- id, or a code snippet for the six pattern checks');
  }
  const count = result.findings.length;
  const issues = [...new Set(result.findings.map((f) => f.cwe))];
  const checked = result.checks_run.length;
  const notRun = result.checks_not_run;
  // A zero is only worth reading if every applicable check ran. When one could not follow the value reaching the call,
  // the answer is unverified with that check named rather than clean: a snippet this cannot follow never comes back
  // Secure, and a count of 0 always means the checks ran and found nothing.
  if (!count && notRun.length) {
    return unmeasuredAnswer('SECURITY_REVIEW_GENERAL', 'CHECKS_NOT_RUN',
      `the code was not followed far enough to run ${notRun.join(' and ')}: the value reaching the call is not a constant in the text and is not one assignment this check can resolve, so a count of 0 would claim a check that never ran`,
      { target: null, target_shape: 'code_text', vulnerability_count: null, count_kind: null, issues: [], summary: null,
        observed_at: null, checks_run: result.checks_run, checks_not_run: notRun, findings: [] });
  }
  const verdict = count ? 'Needs changes' : 'Secure';
  const notRunNote = notRun.length ? ` ${notRun.join(' and ')} did not run on this text: the value reaching the call could not be resolved.` : '';
  const summary = count
    ? `${count} of ${checked} pattern checks matched the code supplied: ${result.findings.map((f) => `${f.check} at line ${f.line} (${f.cwe})`).join(', ')}. Each match is a pattern present in the text and is quoted in findings; this is a pattern check on the text supplied, not a vulnerability in any dependency and not a statement about a running system. No package advisory lookup ran for this answer.${notRunNote}`
    : `None of the ${checked} pattern checks matched the code supplied: a SQL string built by concatenation, a shell command built from a value, a weak password hash, unsafe deserialisation, HTML injection and path traversal. That is the absence of those six patterns in this text, not a clean bill of health, and no package advisory lookup ran for this answer.`;
  const observedAt = new Date().toISOString();
  const evidence = JSON.stringify({
    target_shape: 'code_text', checks_run: result.checks_run, checks_not_run: result.checks_not_run, findings: result.findings,
    vulnerability_count: count, count_kind: 'pattern_matches', observed_at: observedAt,
    scope: 'six declared pattern checks over the text the caller supplied; no upstream call, no dependency resolution, no execution of the text',
  });
  const receipt = makeReceipt('SECURITY_REVIEW_GENERAL', TEXT_CHECK_SOURCE, evidence, 'six local pattern checks over the supplied text; no upstream source');
  receipt.fetched_at = observedAt;
  await persist(receipt, evidence);
  return envelope('SECURITY_REVIEW_GENERAL', {
    target: null, target_shape: 'code_text', vulnerability_count: count, issues, summary, observed_at: observedAt,
    count_kind: 'pattern_matches', checks_run: result.checks_run, checks_not_run: result.checks_not_run, findings: result.findings,
  }, receipt, { answer: summary, verdict, confidence: count ? 0.9 : 0.8,
    source: 'no upstream: six declared pattern checks over the text supplied; the count is matched patterns, not active advisory records' });
}
async function securityReview(q: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const t = parseSecurityTarget(q.target);
  if (t.kind === 'text') return handleTextReview(t);
  if (t.kind === 'unsupported') {
    if (t.shape === 'domain') {
      // Recognised shape, nothing measurable here: a named limitation with the accepted forms, not a wrong-shape error.
      return securityUnmeasured('DOMAIN_NOT_A_REVIEW_TARGET', 'a bare domain names a website, and this intent reviews package advisories and advisory ids, not websites; send npm:name@x.y.z, pip:name@version, PyPI:name@version, name@x.y.z (a bare name, or npm:name or pip:name with no version, resolves the registry current version), or a CVE-/GHSA- id');
    }
    return refuseUnsupported(t);
  }
  if (t.kind === 'id') return handleIdLookup(t);
  if (t.kind === 'multi') return handleMultiTargets(t);
  let pkg = t;
  let versionResolution: VersionResolution | undefined;
  if (!pkg.version) {
    // A target that states no version is resolved only where this module actually reads the registry. Everywhere else the
    // gap is named, because a version nobody stated must not be invented for an ecosystem we do not query.
    if (!pkg.ecosystems.some((e) => LATEST_READABLE.includes(e))) {
      const type = Object.entries(PURL_ECO).find(([, v]) => v === pkg.ecosystems[0])?.[0] ?? pkg.ecosystems[0];
      throw unprocessable('CURRENT_VERSION_NOT_PINNABLE', `${pkg.name} was named in ${pkg.ecosystems[0]} with no version, and this module reads the npm, PyPI and RubyGems registries for a current version only, so no version was pinned and no advisory lookup ran; no vulnerability count or verdict is issued. Pass the exact version, pkg:${type}/${pkg.name.replace(':', '/')}@version`);
    }
    // A URL that names a package but no version: ask the registry which version is current. A name
    // the registry does not publish resolves to nothing and keeps the refusal.
    let found: { eco: Eco; version: string; url: string; fetchedAt: string } | null = null;
    // Every registry's own outcome is kept. The answer is chosen by the strength of the fact, not by the
    // order the ecosystems happen to be listed in: a package npm published with an unpinnable version must
    // not be reported as unpublished just because PyPI answered 404 afterwards.
    const outcomes: { eco: Eco; result: Exclude<LatestLookup, { ok: true }> }[] = [];
    for (const candidate of pkg.ecosystems.filter((e) => LATEST_READABLE.includes(e))) {
      const latest = await latestPublishedVersion(candidate, pkg.name);
      if (latest.ok) { found = { eco: candidate, ...latest }; break; }
      outcomes.push({ eco: candidate, result: latest });
    }
    if (!found) {
      const byReason = (r: string) => outcomes.find((o) => o.result.reason === r);
      const unpinnable = byReason('unpinnable');
      const unreadable = byReason('unreadable');
      const unreachable = byReason('unreachable');
      // A published package whose current version cannot be pinned is never reported as unpublished, and each
      // sentence names only the registry that actually answered. No version string reaches the refusal.
      if (unpinnable) {
        throw unprocessable('CURRENT_VERSION_NOT_PINNABLE', `${pkg.name} is published in ${unpinnable.eco}, but its current version is not a plain major.minor.patch release, so no exact version could be pinned and no advisory lookup ran; no vulnerability count or verdict is issued. Pass an exact version, ${unpinnable.eco === 'npm' ? 'npm:name@x.y.z' : 'pip:name@version'}, to review a release`);
      }
      if (unreadable) {
        throw upstreamUnavailable('REGISTRY_BODY_UNREADABLE', `${unreadable.eco} answered a body for ${pkg.name} that carries no current version, so no version was pinned and no advisory lookup ran; no vulnerability count or verdict is issued`);
      }
      if (unreachable) {
        throw upstreamUnavailable('REGISTRY_UNREACHABLE', `${unreachable.eco} could not be read to resolve the current version of ${pkg.name}, so no version was pinned and no advisory lookup ran; no vulnerability count or verdict is issued`);
      }
      throw unprocessable('ECOSYSTEM_NOT_COVERED', `${pkg.name} is not published in ${outcomes.map((o) => o.eco).join(' or ')}; no lookup ran, so no vulnerability count or verdict is issued`);
    }
    pkg = { ...pkg, ecosystems: [found.eco], version: found.version };
    versionResolution = { resolved_from: 'registry_latest', ecosystem: found.eco, version: found.version, resolved_at: found.fetchedAt, registry_url: found.url };
  }
  const t2 = pkg;
  let eco: Eco | undefined, observation, advisories: ReturnType<typeof parsePackageAdvisories> = [];
  // One OSV answer per candidate ecosystem, kept rather than overwritten: a bare name is queried in more than one
  // ecosystem, and the receipt has to carry the answer of the ecosystem it names.
  const observations = new Map<Eco, { raw: string; fetchedAt: string }>();
  // Counted, not silently dropped: a record in a family this intent does not classify is skipped and the number is
  // served, because a skip nothing reports is indistinguishable from OSV never having answered.
  const unclassified = { unclassified: 0 };
  for (const candidate of t2.ecosystems) {
    try {
      observation = await observePackage(candidate, t2.name, t2.version);
      observations.set(candidate, observation);
      advisories = parsePackageAdvisories(observation.raw, t2.name, t2.version, candidate, unclassified);
    } catch (error) {
      // npm and PyPI keep their 502 on a genuine OSV outage. An ecosystem that was uncovered
      // before this change can only move from a limitation to an answer, never to an error.
      if (candidate === 'npm' || candidate === 'PyPI') throw error;
      return sourceUnavailable('ADVISORY_SOURCE_UNAVAILABLE', `${candidate} is a covered ecosystem but OSV did not answer; no vulnerability count is issued, and absence of a result is not evidence of security`);
    }
    if (advisories.length) { eco = candidate; break; }
  }
  if (!advisories.length || !eco || !observation) {
    // This check runs FIRST, before the registry is asked anything. Otherwise a version the registry confirms is
    // published reaches secureReview with an empty list and serves "Secure" while every record OSV returned was skipped
    // as an unclassified family - the one outcome this intent must never produce. A distinct code, because
    // NO_ADVISORY_COVERAGE reads as "this ecosystem is not covered", which is the opposite of what happened.
    if (unclassified.unclassified > 0) {
      throw unprocessable('UNCLASSIFIED_ADVISORY_IDS', `OSV returned ${unclassified.unclassified} record(s) for ${t2.name}@${t2.version} in families this intent does not classify, so none was counted and no Secure verdict is issued; this is a gap in our id coverage, not evidence that no advisory exists and not a statement about whether the release is published`);
    }
    // A zero from OSV is only a measurement when the key is real: OSV answers an empty list for a package version it
    // has never seen too. So the registry is asked whether it publishes this exact version, and only its yes turns the
    // zero into a verdict. Its no, or a registry that cannot be reached, keeps the refusal: there is no key to answer
    // about, and "no row" is not "no advisory".
    let notPublished: Eco | null = null;
    for (const candidate of t2.ecosystems) {
      const answered = observations.get(candidate);
      if (!answered) continue;
      const published = await publishedExactVersion(candidate, t2.name, t2.version);
      if (published === true) return secureReview(candidate, t2.name, t2.version, answered, versionResolution, t2.product);
      if (published === false) notPublished = candidate;
    }
    if (notPublished) {
      // The registry answered, and its answer was no: the version is not a released one, so an empty OSV list is not a
      // clean record for a real key. Named for what it is rather than reported as an absence of advisories.
      throw unprocessable('NO_ADVISORY_COVERAGE', `${notPublished} does not publish ${t2.name}@${t2.version}, so the empty OSV answer is not about a released version; no vulnerability count and no Secure verdict is issued. Check the version against the releases ${notPublished} publishes`);
    }
    throw unprocessable('NO_ADVISORY_COVERAGE', `OSV returned no active matching advisories${t2.ecosystems.length > 1 ? ` in ${t2.ecosystems.join(' or ')}` : ''} and the registry does not confirm ${t2.name}@${t2.version} is published there, so the empty answer is not about a known key; no vulnerability count and no Secure verdict is issued`);
  }
  const target = `${t2.name}@${t2.version}`;
  const fallbackCount = advisories.filter(a => a.versionEvidence.includes('unavailable')).length;
  const fallbackDisclosure = fallbackCount ? ` For ${fallbackCount} record(s), OSV matched this version but local range interpretation is unavailable.` : '';
  const resolvedNote = versionResolution ? ` The target named no version: this answer resolved the registry's current version ${t2.version} at ${versionResolution.resolved_at}.` : '';
  const productNote = t2.product ? ` The question named ${t2.product}, which this intent resolves to ${eco} ${t2.name}; that mapping is stated so it can be checked.` : '';
  const unclassifiedNote = unclassified.unclassified ? ` OSV also returned ${unclassified.unclassified} record(s) in families this intent does not classify; they are not counted.` : '';
  const summary = `OSV reports ${advisories.length} active known advisory record(s) for ${eco} ${target}.${resolvedNote}${productNote}${unclassifiedNote} This is a package-version advisory lookup, not a source-code audit, exploitability assessment or complete security review.${fallbackDisclosure}`;
  const evidence = JSON.stringify({ target, request: { package: { name: t2.name, ecosystem: eco }, version: t2.version }, source_url: URL,
    ecosystems_tried: t2.ecosystems.slice(0, t2.ecosystems.indexOf(eco) + 1), fetched_at: observation.fetchedAt, advisories, source_raw_body: observation.raw,
    scope: `OSV query membership for exact ${eco} package/version; count is unique active OSV record IDs, not alias count or distinct root-cause count; no transitive dependency scan`,
    version_resolution: versionResolution ?? null, unclassified_records: unclassified.unclassified });
  const receipt = makeReceipt('SECURITY_REVIEW_GENERAL', URL, evidence, `OSV single database, exact ${eco} package/version; known-advisory coverage only`);
  receipt.fetched_at = observation.fetchedAt;
  await persist(receipt, evidence);
  return envelope('SECURITY_REVIEW_GENERAL', { target, ecosystem: eco, vulnerability_count: advisories.length, count_kind: 'active_advisory_records', unclassified_records: unclassified.unclassified,
    issues: advisories.map(a => `${a.id}${a.aliases.length ? ` (${a.aliases.join(', ')})` : ''}; severity ${a.severity}; ${a.versionEvidence}`), summary,
    observed_at: observation.fetchedAt }, receipt, { answer: `${summary} Needs changes: review the listed advisories and applicable fixes.`,
      verdict: 'Needs changes', confidence: 0.85, source: `${URL}; exact ${eco} package/version; retrieved ${observation.fetchedAt}; cached at most 5 minutes; advisory count is not a safety guarantee` });
}
