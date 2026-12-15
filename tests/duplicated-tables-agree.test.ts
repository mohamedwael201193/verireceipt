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
// TWO OF THESE RELATIONS ARE ALREADY BROKEN AT THIS TIP. They are asserted as specified rather than softened, because a
// broken relation is a finding: 8 (gleif has 'lc' and 'ug' that the refusal vocabulary lacks, and the refusal vocabulary
// has 'sarl' that gleif lacks) and 10 (eight classifier keys are absent from KNOWN_QUERY_KEYS). Nothing was changed to
// make them pass. Relation 1 was also suspected and is NOT broken: GAS_TOKEN carries all fourteen served chains, a first
// reading that stopped at the wrong line said otherwise.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
  const open = text.slice(start).search(/[[{]/);
  const from = start + open;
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
/** `new Set([...])` members. */
function setMembers(file: string, name: string): string[] {
  const body = declaration(file, name);
  return [...body.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

describe('1. gas: every served chain has a symbol, and every symbol belongs to a served chain', () => {
  it('is set-equal both ways', () => {
    const served = new Set(strings('handlers/gasPrice.ts', 'SUPPORTED_CHAINS'));
    const symbols = new Set(objectKeys('handlers/gasPrice.ts', 'GAS_TOKEN'));
    expect([...served].filter((c) => !symbols.has(c)), 'served chains with no GAS_TOKEN entry').toEqual([]);
    expect([...symbols].filter((c) => !served.has(c)), 'GAS_TOKEN entries for chains we do not serve').toEqual([]);
  });
});

describe('2. token supply discovery order matches the published canonical order', () => {
  it('is equal as an ARRAY, because the order is the answer', () => {
    const canonical = strings('handlers/tokenContracts.ts', 'CANONICAL_CHAIN_ORDER');
    expect([...SUPPLY_DISCOVERY_CHAINS]).toEqual(canonical);
  });
});

describe('3. the US jurisdiction vocabulary is one fact', () => {
  it('is set-equal', () => {
    const refusal = new Set(setMembers('core/refusalClass.ts', 'US_JURISDICTION_ALIASES'));
    const registry = new Set(setMembers('handlers/corporateRegistry.ts', 'US_JURISDICTIONS'));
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
    expect(chains.size).toBeGreaterThan(0);
    expect([...chains].filter((c) => !logged.has(c)), 'answer-class chains the log would bucket to "other"').toEqual([]);
  });
});

describe('5. every wallet chain has a native symbol', () => {
  it('is a SUBSET, one direction only', () => {
    // NATIVE_SYMBOL is shared with other intents, so a symbol with no wallet server is not a bug.
    const wallet = strings('handlers/walletBalance.ts', 'SUPPORTED_CHAINS');
    const symbols = new Set(Object.keys(NATIVE_SYMBOL));
    expect(wallet.filter((c) => !symbols.has(c))).toEqual([]);
  });
});

describe('6. every screening alias resolves to a chain we can probe', () => {
  it('maps VALUES into PROBE_CHAINS; the keys are aliases, so they are not compared', () => {
    const values = objectEntries('handlers/transactionRisk.ts', 'SCREEN_CHAIN_ALIASES').map(([, v]) => v);
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((v) => !(PROBE_CHAINS as readonly string[]).includes(v))).toEqual([]);
  });
});

describe('7. the same chain alias means the same chain in every handler that reads one', () => {
  it('agrees per alias where two tables both hold it', () => {
    const fromText = new Map(objectEntries('handlers/tokenFromText.ts', 'CHAIN_WORDS'));
    const pool = new Map(objectEntries('handlers/tokenPoolLiquidity.ts', 'CHAIN_WORDS'));
    const wash = new Map(objectEntries('handlers/washTrading.ts', 'CHAIN_WORDS'));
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
  it('holds every single-token suffix both ways, and names the multi-token entries as the deliberate difference', () => {
    const tokens = new Set(setMembers('core/refusalClass.ts', 'LEGAL_SUFFIX_TOKENS'));
    const gleif = setMembers('handlers/gleifRegistry.ts', 'LEGAL_SUFFIXES');
    // The gleif set is a SUFFIX set and legitimately carries multi-token entries a token set cannot hold.
    const multiToken = gleif.filter((s) => /[ /]/.test(s));
    expect(multiToken.sort()).toEqual(['a s', 'a/s']);
    const single = gleif.filter((s) => !/[ /]/.test(s));
    expect(single.filter((s) => !tokens.has(s)), 'gleif single-token suffixes the refusal vocabulary lacks').toEqual([]);
    expect([...tokens].filter((s) => !gleif.includes(s)), 'refusal suffixes gleif lacks').toEqual([]);
  });
});

describe('9. token supply and transaction lookup agree on which chains exist', () => {
  it('is set-equal, as a TRIPWIRE with a notice rather than a prohibition', () => {
    // They coincide today because both are gated by the same RPC availability. A deliberate divergence is plausible: if
    // you are deliberately adding a chain to one of these two, add it to the other here and say why in the commit.
    const supply = new Set(strings('handlers/tokenSupply.ts', 'SUPPORTED_CHAINS'));
    const lookup = new Set(strings('handlers/txLookup.ts', 'SUPPORTED_CHAINS'));
    expect([...supply].filter((c) => !lookup.has(c))).toEqual([]);
    expect([...lookup].filter((c) => !supply.has(c))).toEqual([]);
  });
});

describe('10. the refusal classifier and the request log know the same query keys', () => {
  it('agrees on every key they share, and names the classifier keys the log would drop', () => {
    // WEAKER THAN THE REST, and deliberately: the honest relation needs the keys the routes actually accept, which is not
    // statically available. What can be checked is that a key the refusal classifier recognises is a key the log counts -
    // a key missing from KNOWN_QUERY_KEYS silently vanishes from param_keys, so the row under-reports the ask.
    const classifier = new Set(setMembers('core/refusalClass.ts', 'REQUEST_SHAPE_KEYS'));
    const logged = new Set(strings('core/requestMetrics.ts', 'KNOWN_QUERY_KEYS'));
    const shared = [...classifier].filter((k) => logged.has(k));
    expect(shared.length).toBeGreaterThan(50);
    for (const key of shared) expect(classifier.has(key) && logged.has(key)).toBe(true);
    expect([...classifier].filter((k) => !logged.has(k)), 'classifier keys the log cannot count').toEqual([]);
  });
});

// WHERE DERIVATION SHOULD REPLACE ASSERTION, for a window that already touches these files: pairs 1 and 2 are inside one
// layer each (1 is one file, 2 is a handler constant the token tables could import), and pair 3 is the same layer twice.
// A window that already edits those files should DELETE the duplicate and import the survivor rather than add a fourth
// assertion here - the weather reason-code guard proved that derivation beats assertion where it is possible. Nothing in
// this file deletes or refactors anything.
