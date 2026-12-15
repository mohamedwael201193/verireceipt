// Constant tables that must agree with each other, and the relation each pair actually has (2026-12-15).
//
// A scan of every constant collection in src found ten pairs that carry the same fact twice. Nothing compared any of
// them: the WMO vocabulary drifted the same way earlier today, and the intent-name map dropped a reason code, and both
// were invisible until someone read the code by hand. This file names the relation per pair so the next person cannot
// delete it as noise, and so that a real disagreement fails on the pair that broke rather than on a total count.
//
// WHAT EACH RELATION PREVENTS, in the order they appear below:
//   1. a served chain with no gas symbol (and a symbol for a chain we do not serve): a fee line that silently falls back
//   2. a supply answer that discovers a chain in a different order than the token tables publish
//   3. a jurisdiction the refusal log calls US and the corporate registry does not, or the reverse
//   4. a chain we publish in an answer class that the log cannot name, so the row logs "other" and answers nothing
//   5. a wallet chain with no native symbol, so a balance is described with a guessed ticker
//   6. a screening alias that resolves to a chain the probe cannot read, so a real hit is reported as an absence
//   7. the same alias resolving to two different chains in two handlers, so one ask means two things
//   8. a legal suffix one path recognises and the other does not, so a name is a company in one answer and not the other
//   9. a supply route and a lookup route disagreeing about which chains exist (a tripwire, not a prohibition - see 9)
//  10. a query key the refusal classifier knows that the log never counts, so param_keys quietly loses it
//
// HOW THE CONSTANTS ARE READ: most of these are module-private and stay that way. Rather than export nine symbols for
// tests, this file reads the source text of the named constant and extracts its literals, exactly as
// scripts/audit-answer-class-keys.mjs does for the intent map. That is a SOURCE assertion, not a runtime one: it proves
// the two declarations agree today and says nothing about what a caller does with them. Two of the ten pairs have at
// least one exported side (SUPPLY_DISCOVERY_CHAINS, NATIVE_SYMBOL, PROBE_CHAINS) and are read through the import where
// that exists, so a change in the exported half fails here even if the text parse would have drifted with it.
//
// THE RULE FOR A RELATION THAT IS BROKEN: pin it to what is true NOW, with the divergence named - never skip it and never
// assert equality over a known difference. A skipped test protects nothing, and an equality assertion on a divergence
// lies. Relation 8 is pinned that way: the two legal-suffix lists serve different jobs, so the divergence is asserted by
// name rather than merged away. Relation 10 was a real gap and was FIXED (the eight missing keys are in
// KNOWN_QUERY_KEYS now, a log gain with no value exposed), so it asserts equality.
//
// RELATION 1 WAS ALSO SUSPECTED AND IS NOT BROKEN: GAS_TOKEN carries all fourteen served chains. A first reading that
// stopped at the wrong line made base-sepolia look served-without-a-symbol, and this line records that mistake so the next
// reader does not inherit it. A header that records the error it nearly made is worth more than one that only states the
// rule.
//
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SUPPLY_DISCOVERY_CHAINS } from '../src/handlers/tokenChainDiscovery';
import { NATIVE_SYMBOL } from '../src/handlers/tokenContracts';
import { PROBE_CHAINS } from '../src/handlers/transactionRisk';

const SRC = join(__dirname, '..', 'src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

/** The source text of `const NAME = <literal>` with its brackets matched, so a nested object or array is taken whole. */
function declaration(file: string, name: string): string {
  const text = read(file);
  const start = text.search(new RegExp(`const\\s+${name}\\b`));
  expect(start, `could not find const ${name} in ${file}`).toBeGreaterThanOrEqual(0);
  // Anchor on the ASSIGNMENT, not on the first bracket after the name: a type annotation can carry brackets of its own -
  // tokenFromText declares `const CHAIN_WORDS: Array<[string, string]> = [`, and starting at that `[` matched the TYPE
  // `[string, string]` and returned zero entries. The floor caught it; this is the fix it pointed at.
  const equals = text.indexOf('=', start);
  expect(equals, `could not find the assignment of ${name} in ${file}`).toBeGreaterThanOrEqual(0);
  const open = text.slice(equals).search(/[[{]/);
  const from = equals + open;
  const opener = text[from];
  const closer = opener === '[' ? ']' : '}';
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === opener) depth++;
    else if (text[i] === closer) {
      depth--;
      if (depth === 0) return text.slice(from, i + 1);
    }
  }
  throw new Error(`unbalanced ${opener} in const ${name} (${file})`);
}
/** Every quoted string in a declaration. */
const strings = (file: string, name: string): string[] => [...declaration(file, name).matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
/** Object-literal keys, quoted or bare. */
function objectKeys(file: string, name: string): string[] {
  const body = declaration(file, name).slice(1, -1);
  return [...body.matchAll(/(?:^|,|\{)\s*["']?([A-Za-z0-9_.\-/]+)["']?\s*:/g)].map((m) => m[1]);
}
/** Object-literal entries as [key, value] pairs of strings. */
function objectEntries(file: string, name: string): [string, string][] {
  const body = declaration(file, name).slice(1, -1);
  return [...body.matchAll(/["']?([A-Za-z0-9_.\-/]+)["']?\s*:\s*["']([^"']+)["']/g)].map((m) => [m[1], m[2]] as [string, string]);
}
/** Array-of-pairs form, `[["eth", "ethereum"], ...]`, used by tokenFromText's CHAIN_WORDS. */
function pairEntries(file: string, name: string): [string, string][] {
  const body = declaration(file, name);
  return [...body.matchAll(/\[\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\]/g)].map((m) => [m[1], m[2]] as [string, string]);
}
/**
 * A FLOOR ON EVERY TABLE THIS FILE PARSES. Six of these relations assert filter(...).toEqual([]), which is also true of two
 * tables that parsed to nothing - the false-clean shape the audit script had, where a broken parse reported that two
 * vocabularies agreed while neither said anything. The floor is a PARSE TRIPWIRE, not a shape assertion and not a
 * completeness check: it catches a parse that found nothing or landed on the wrong declaration, and it says nothing about
 * whether the table is the right size. There is deliberately NO UPPER BOUND, because growth is not a defect and an upper
 * bound would fail a correct table that gained an entry. A legitimate shrink lowers the floor in the same commit that
 * shrinks the table, and says why. Third table guard today to need this: it is the house pattern, not a one-off.
 */
function floor(label: string, size: number, today: number, minimum: number): void {
  expect(size, `${label} parsed ${size} entries (floor ${minimum}, ${today} at 2026-12-15) - far more likely a bad parse than a shrunken table`).toBeGreaterThanOrEqual(minimum);
}
/** `new Set([...])` members. */
function setMembers(file: string, name: string): string[] {
  const body = declaration(file, name);
  return [...body.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

describe('1. gas: every served chain has a symbol, and every symbol belongs to a served chain', () => {
  it('is set-equal both ways', () => {
    const served = new Set(strings('handlers/gasPrice.ts', 'SUPPORTED_CHAINS'));
    const symbols = new Set(objectKeys('handlers/gasPrice.ts', 'GAS_TOKEN'));
    floor('SUPPORTED_CHAINS', served.size, 14, 8);
    floor('GAS_TOKEN keys', symbols.size, 14, 8);
    expect([...served].filter((c) => !symbols.has(c)), 'served chains with no GAS_TOKEN entry').toEqual([]);
    expect([...symbols].filter((c) => !served.has(c)), 'GAS_TOKEN entries for chains we do not serve').toEqual([]);
  });
});

describe('2. token supply discovery order matches the published canonical order', () => {
  it('is equal as an ARRAY, because the order is the answer', () => {
    const canonical = strings('handlers/tokenContracts.ts', 'CANONICAL_CHAIN_ORDER');
    floor('SUPPLY_DISCOVERY_CHAINS (imported)', SUPPLY_DISCOVERY_CHAINS.length, 7, 4);
    floor('CANONICAL_CHAIN_ORDER', canonical.length, 7, 4);
    expect([...SUPPLY_DISCOVERY_CHAINS]).toEqual(canonical);
  });
});

describe('3. the US jurisdiction vocabulary is one fact', () => {
  it('is set-equal', () => {
    const refusal = new Set(setMembers('core/refusalClass.ts', 'US_JURISDICTION_ALIASES'));
    const registry = new Set(setMembers('handlers/corporateRegistry.ts', 'US_JURISDICTIONS'));
    floor('US_JURISDICTION_ALIASES', refusal.size, 7, 4);
    floor('US_JURISDICTIONS', registry.size, 7, 4);
    expect([...refusal].filter((x) => !registry.has(x))).toEqual([]);
    expect([...registry].filter((x) => !refusal.has(x))).toEqual([]);
  });
});

describe('4. a chain we publish in an answer class is a chain the log can name', () => {
  it('is a SUBSET, one direction only', () => {
    // Not equality: the log enum is deliberately wider, and that width is what makes the log guard safe for any caller.
    const logged = new Set(strings('core/requestMetrics.ts', 'CHAINS'));
    // allowed.chain is the chain entry of the answer-class vocabulary; take it explicitly rather than by pattern luck.
    const chainEntry = /[^_a-z]chain:\[([^\]]*)\]/.exec(read('core/answerClass.ts'));
    expect(chainEntry, 'allowed.chain not found').toBeTruthy();
    const chains = new Set([...chainEntry![1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]));
    floor('allowed.chain', chains.size, 7, 4);
    floor('requestMetrics CHAINS', logged.size, 19, 8);
    expect([...chains].filter((c) => !logged.has(c)), 'answer-class chains the log would bucket to "other"').toEqual([]);
  });
});

describe('5. every wallet chain has a native symbol', () => {
  it('is a SUBSET, one direction only', () => {
    // NATIVE_SYMBOL is shared with other intents, so a symbol with no wallet server is not a bug.
    const wallet = strings('handlers/walletBalance.ts', 'SUPPORTED_CHAINS');
    const symbols = new Set(Object.keys(NATIVE_SYMBOL));
    floor('walletBalance SUPPORTED_CHAINS', wallet.length, 8, 4);
    // The imported side needs its own floor too: an empty NATIVE_SYMBOL would make the subset vacuously true.
    floor('NATIVE_SYMBOL (imported)', symbols.size, 8, 4);
    expect(wallet.filter((c) => !symbols.has(c))).toEqual([]);
  });
});

describe('6. every screening alias resolves to a chain we can probe', () => {
  it('maps VALUES into PROBE_CHAINS; the keys are aliases, so they are not compared', () => {
    const values = objectEntries('handlers/transactionRisk.ts', 'SCREEN_CHAIN_ALIASES').map(([, v]) => v);
    floor('SCREEN_CHAIN_ALIASES entries', values.length, 10, 4);
    floor('PROBE_CHAINS (imported)', PROBE_CHAINS.length, 5, 3);
    expect(values.filter((v) => !(PROBE_CHAINS as readonly string[]).includes(v))).toEqual([]);
  });
});

describe('7. the same chain alias means the same chain in every handler that reads one', () => {
  it('agrees per alias where two tables both hold it', () => {
    // tokenFromText holds its table as an ARRAY OF PAIRS, not a record: reading it with the record extractor returned an
    // empty map, so this relation was comparing two of its three tables and would have passed on that alone.
    const fromText = new Map(pairEntries('handlers/tokenFromText.ts', 'CHAIN_WORDS'));
    const pool = new Map(objectEntries('handlers/tokenPoolLiquidity.ts', 'CHAIN_WORDS'));
    const wash = new Map(objectEntries('handlers/washTrading.ts', 'CHAIN_WORDS'));
    floor('tokenFromText CHAIN_WORDS', fromText.size, 12, 6);
    floor('tokenPoolLiquidity CHAIN_WORDS', pool.size, 15, 6);
    floor('washTrading CHAIN_WORDS', wash.size, 12, 6);
    const tables: [string, Map<string, string>][] = [['tokenFromText', fromText], ['tokenPoolLiquidity', pool], ['washTrading', wash]];
    const disagreements: string[] = [];
    for (let i = 0; i < tables.length; i++) {
      for (let j = i + 1; j < tables.length; j++) {
        const [nameA, a] = tables[i];
        const [nameB, b] = tables[j];
        for (const [alias, chain] of a) if (b.has(alias) && b.get(alias) !== chain) disagreements.push(`${alias}: ${nameA}=${chain} but ${nameB}=${b.get(alias)}`);
      }
    }
    // They are NOT required to hold the same aliases - washTrading knows solana and bnb, the pool table knows arb/op/matic.
    expect(disagreements).toEqual([]);
  });
});

describe('8. a legal suffix one path recognises is a suffix the other recognises', () => {
  it('pins the KNOWN divergence by name, and holds every other suffix both ways', () => {
    // The two lists are used for DIFFERENT JOBS, so a union may be wrong for either and this test does not assert one:
    //   - refusalClass LEGAL_SUFFIX_TOKENS feeds companyShape(), which labels a refusal value 'has_legal_suffix' for the
    //     LOG. It tokenises on non-letters and asks whether any token is a legal form, so it can only hold single tokens.
    //   - gleifRegistry LEGAL_SUFFIXES feeds stripLegalSuffix(), which STRIPS a trailing legal form off a registered name
    //     so "Circle Internet Financial, LLC" can reach "CIRCLE INTERNET FINANCIAL". It must hold multi-token entries
    //     ('a s', 'a/s') because the stripping regex works on trailing words.
    // Both lists are incomplete rather than one being right, and the divergence below is pinned to what is TRUE NOW: a
    // change in either direction fails by name instead of the two silently agreeing. Unifying them is a behaviour change
    // with its own window, not a test edit.
    const tokens = new Set(setMembers('core/refusalClass.ts', 'LEGAL_SUFFIX_TOKENS'));
    const gleif = setMembers('handlers/gleifRegistry.ts', 'LEGAL_SUFFIXES');
    const multiToken = gleif.filter((s) => /[ /]/.test(s));
    // Multi-token entries are the stripping path's own business and cannot live in a token set.
    expect(multiToken.sort()).toEqual(['a s', 'a/s']);
    floor('LEGAL_SUFFIX_TOKENS', tokens.size, 28, 10);
    floor('LEGAL_SUFFIXES', gleif.length, 31, 10);
    const singleGleif = gleif.filter((s) => !/[ /]/.test(s));
    // KNOWN, PINNED: 'lc' and 'ug' are real limited-company forms that the classifier vocabulary lacks, and 'sarl' is a
    // real form the stripping vocabulary lacks. If either list is corrected, this expectation fails and the correction
    // is recorded here rather than the two lists quietly converging.
    expect(singleGleif.filter((s) => !tokens.has(s)).sort(), 'in gleif only').toEqual(['lc', 'ug']);
    expect([...tokens].filter((s) => !gleif.includes(s)).sort(), 'in the refusal vocabulary only').toEqual(['sarl']);
  });
});

describe('9. token supply and transaction lookup agree on which chains exist', () => {
  it('is set-equal, as a TRIPWIRE with a notice rather than a prohibition', () => {
    // They coincide today because both are gated by the same RPC availability. A deliberate divergence is plausible: if
    // you are deliberately adding a chain to one of these two, add it to the other here and say why in the commit.
    const supply = new Set(strings('handlers/tokenSupply.ts', 'SUPPORTED_CHAINS'));
    const lookup = new Set(strings('handlers/txLookup.ts', 'SUPPORTED_CHAINS'));
    floor('tokenSupply SUPPORTED_CHAINS', supply.size, 9, 4);
    floor('txLookup SUPPORTED_CHAINS', lookup.size, 9, 4);
    expect([...supply].filter((c) => !lookup.has(c))).toEqual([]);
    expect([...lookup].filter((c) => !supply.has(c))).toEqual([]);
  });
});

describe('10. the refusal classifier and the request log know the same query keys', () => {
  it('is set-equal: a classifier key the log cannot count vanishes from param_keys', () => {
    // WEAKER THAN IT LOOKS, and the header says why: the honest relation needs the keys the routes actually accept, which
    // is not statically available. What can be checked is that the two vocabularies name the same keys, because a key in
    // one and not the other is either a key the log never counts (under-reported ask) or a key the classifier cannot
    // classify. The eight that were missing - currency, cve_id, from_currency, name, pool, project, subject, to_currency -
    // are added to KNOWN_QUERY_KEYS, which logs the key NAME only (param_keys filters that list by presence and never
    // reads a value), so the change is a log gain with no value exposed.
    const classifier = new Set(setMembers('core/refusalClass.ts', 'REQUEST_SHAPE_KEYS'));
    const logged = new Set(strings('core/requestMetrics.ts', 'KNOWN_QUERY_KEYS'));
    floor('REQUEST_SHAPE_KEYS', classifier.size, 67, 40);
    floor('KNOWN_QUERY_KEYS', logged.size, 67, 40);
    expect([...classifier].filter((k) => !logged.has(k)), 'classifier keys the log cannot count').toEqual([]);
    expect([...logged].filter((k) => !classifier.has(k)), 'log keys the classifier does not know').toEqual([]);
  });
});

// WHERE DERIVATION SHOULD REPLACE ASSERTION, for a window that already touches these files: pairs 1 and 2 are inside one
// layer each (1 is one file, 2 is a handler constant the token tables could import), and pair 3 is the same layer twice.
// A window that already edits those files should DELETE the duplicate and import the survivor rather than add a fourth
// assertion here - the weather reason-code guard proved that derivation beats assertion where it is possible. Nothing in
// this file deletes or refactors anything.

// The relation above is about the two vocabularies; this is about the row. The eight keys were absent from the log's
// list, so they vanished from param_keys and the row under-reported the ask. Driven through the real arrival path, the
// names must now appear - and only the NAMES: param_keys filters the list by presence and never reads a value.
describe('the added keys reach param_keys as names, never as values', () => {
  it('counts a newly listed key and does not print its value', async () => {
    const { recordRequestArrival } = await import('../src/core/requestMetrics');
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
    recordRequestArrival('/v1/fx', { from_currency: 'USD', to_currency: 'PRIVATE_VALUE_CANARY' });
    spy.mockRestore();
    const row = lines.map((l) => JSON.parse(l)).find((o) => o.event === 'request_start');
    expect(row.param_keys).toEqual(expect.arrayContaining(['from_currency', 'to_currency']));
    expect(JSON.stringify(row)).not.toContain('PRIVATE_VALUE_CANARY');
  });
});
