#!/usr/bin/env node
// Audit the answerClass `keys` map against the intent names the code actually declares.
//
// WHY THIS EXISTS: on 2026-12-15 the map listed weather_unmeasured_reason under
// WEATHER_CHECK_TEMPERATURE_GENERAL, a name no route declares (the route declares
// WEATHER_CHECK_TEMPERATURE, src/handlers/weatherCheck.ts:52). sanitizeAnswerClass found no key
// list for the real intent, dropped the class, and the completion row carried no reason_code -
// so a MISSING_LOCATION answer and a provider outage still looked identical in the log, which is
// exactly what the field had been added to fix. A field that is written and silently dropped is
// worse than an absent field, because it reads as coverage.
//
// WHAT THIS PROVES: that every `keys` name either matches an intent literal in src, or is
// reported as unmatched. It exits non-zero on the two shapes that hide a drop:
//   A. a `_GENERAL` name whose bare form IS a live intent and which has no exact key (the
//      2026-12-15 defect), and
//   B. a live intent that has only a `_GENERAL` key.
//
// WHY A SINGLE-QUOTED INTENT DECLARATION DOES NOT SILENCE IT: `used` is collected from several places, including the
// route-to-intent table in src/core/requestMetrics.ts ("/v1/fx": "CURRENCY_EXCHANGE_CONVERT", ...). Changing
// `export const INTENT = "..."` to single quotes was tried as an evasion and the audit still found the intent, because
// the route table names it independently. That table is load-bearing here: do not "simplify" it out of `used`.
//
// COMPOSITE QUOTED KEYS: the map holds one quoted key, "FX_NOW_EUR/CAD/SEK", which names three intents at once. Quoted
// keys are parsed and reported like any other; a key that names several intents cannot match one literal, so it is
// listed as unmatched with the intents it expands to.
//
// WHAT IT CANNOT PROVE - do not read a clean run as "the map is correct":
//   - It compares NAMES only. A key list that is correctly named and lists the wrong fields
//     passes this audit and still drops the field at sanitize time.
//   - It covers the `keys` map only, not the `allowed` vocabulary beside it. A field absent from
//     `allowed` is dropped by the sanitizer too, and that is invisible here.
//   - It reads literals. An intent name built at runtime is invisible; FX_NOW_CAD, FX_NOW_EUR and
//     FX_NOW_SEK are exactly that case and are expected in the unmatched list: currencyConvert.ts
//     composes `FX_NOW_${currency}` from the reviewed set {EUR, CAD, SEK}, so all three are
//     reachable and none of them is dead. Judge any other unmatched name the same way - find its
//     composition site before treating it as a defect.
//
// Usage: node scripts/audit-answer-class-keys.mjs [--src <dir>]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const srcArg = process.argv.indexOf('--src');
const SRC = srcArg > -1 ? process.argv[srcArg + 1] : 'src';

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const files = walk(SRC);
const answerClassPath = files.find((f) => f.endsWith(join('core', 'answerClass.ts')));
if (!answerClassPath) {
  console.error(`could not find core/answerClass.ts under ${SRC}`);
  process.exit(2);
}
const answerClass = readFileSync(answerClassPath, 'utf8');

// Anchor on the DECLARATION, not on the word "keys" appearing somewhere in the file. A bare indexOf('keys') can land
// on a comment or another identifier: renaming the map so no lowercase "keys" precedes it made an earlier version of
// this script print "keys map entries: 1", find no shapes and EXIT 0 - it audited nothing and reported a clean run.
const DECLARATION = /const\s+keys\s*:\s*Record<string,\s*string\[\]>\s*=\s*\{/;
const decl = answerClass.match(DECLARATION);
if (!decl) {
  console.error('AUDIT COULD NOT RUN (exit 2, not a defect finding): the declaration anchor `const keys:Record<string,string[]>={` was not found in answerClass.ts. The map may have been renamed or retyped. Restore that declaration text, or update DECLARATION here in the same change. No conclusion about the map was reached.');
  process.exit(2);
}
const keysBody = answerClass.slice(decl.index + decl[0].length);
const keys = new Set([
  ...keysBody.matchAll(/([A-Z][A-Z0-9_]{3,}):\s*\[/g),
  ...keysBody.matchAll(/["']([A-Z][A-Z0-9_/]{3,})["']\s*:\s*\[/g),
].map((m) => m[1]));

// A FLOOR, because the quiet failure is a parse that lands on the wrong text and finds almost nothing. The map holds 36
// entries today; 20 is a tripwire chosen to be far below any real map and far above a stray match, not a claim that 20
// is meaningful. If the map legitimately shrinks below this, lower it deliberately in the same commit that shrinks it.
//
// THE FLOOR IS NOT A SHAPE CHECK. It catches one thing only: a parse that found almost nothing. A map that legitimately
// grows or shrinks stays above the floor and is none of this script's business, which is why there is deliberately NO
// upper bound - growth is not a defect, and an upper bound would fail a correct map that added intents. Do not tighten
// this into a size assertion; if you want to know the map's size, print it, which the first line already does.
//
// THE FLOOR IS NOW HARD TO REACH ON PURPOSE, and it needs no fixture. Once the anchor is explicit, the reviewer could
// not construct a natural small-parse case: the only ways to get under 20 are to move the anchor (which exits 2 on the
// anchor check first) or to truncate the map. Do not add an artificial fixture to exercise it - a test for a guard that
// cannot fire in practice proves the fixture, not the guard.
const MIN_ENTRIES = 20;
if (keys.size < MIN_ENTRIES) {
  console.error(`AUDIT COULD NOT RUN (exit 2, not a defect finding): parsed only ${keys.size} entries from the keys map, below the floor of ${MIN_ENTRIES} (36 on 2026-12-15). That is far more likely a bad parse than a shrunken map. No conclusion about the map was reached.`);
  process.exit(2);
}

const used = new Set();
const dynamic = new Set();
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/INTENT\s*=\s*"([A-Z0-9_]+)"/g)) used.add(m[1]);
  for (const m of text.matchAll(/"(\/v1\/[a-z0-9\-/]+)"\s*:\s*"([A-Z0-9_]+)"/g)) used.add(m[2]);
  for (const m of text.matchAll(/intent:\s*['"]([A-Z0-9_]+)['"]/g)) used.add(m[1]);
  for (const m of text.matchAll(/routeIntent\s*=\s*['"]([A-Z0-9_]+)['"]/g)) used.add(m[1]);
  for (const m of text.matchAll(/['"`]([A-Z][A-Z0-9_]*_)\$\{/g)) dynamic.add(m[1]);
}

const shapeA = [...keys].filter((k) => k.endsWith('_GENERAL') && used.has(k.slice(0, -8)) && !used.has(k));
const shapeB = [...used].filter((u) => keys.has(`${u}_GENERAL`) && !keys.has(u));
const unmatched = [...keys].filter((k) => !used.has(k));

console.log(`keys map entries: ${keys.size}   intent literals: ${used.size}   files scanned: ${files.length}`);
console.log(`runtime-composed intent prefixes seen in src: ${[...dynamic].join(', ') || 'none'}`);

let failed = false;
if (shapeA.length) {
  failed = true;
  console.log('\nA. _GENERAL name whose bare form IS a live intent, with no exact key (the class is dropped):');
  for (const k of shapeA) console.log(`   ${k}  ->  live intent is ${k.slice(0, -8)}`);
} else console.log('\nA. no _GENERAL name shadows a live intent.');

if (shapeB.length) {
  failed = true;
  console.log('\nB. live intent with only a _GENERAL key (the class is dropped):');
  for (const u of shapeB) console.log(`   ${u}  ->  only ${u}_GENERAL exists`);
} else console.log('B. no live intent is keyed only by a _GENERAL name.');

if (unmatched.length) {
  console.log('\nNames in the map with no literal match. NOT automatically defects - check the composition site first:');
  for (const k of unmatched) console.log(`   ${k}`);
  console.log('   (FX_NOW_CAD/EUR/SEK are expected here: composed as FX_NOW_${currency} from the reviewed set {EUR,CAD,SEK}.');
  console.log('    "FX_NOW_EUR/CAD/SEK" is a composite quoted key naming those three intents at once, so it cannot match one literal.)');
} else console.log('\nEvery map name matches an intent literal.');

console.log('\nNames only. A correctly named key list holding the wrong fields, and any field missing from `allowed`, both pass this audit.');
console.log(failed
  ? 'AUDIT FOUND A DEFECT (exit 1): a keys-map name cannot reach the intent it is meant for, so the class is dropped.'
  : 'AUDIT RAN AND FOUND NOTHING (exit 0). Exit 2 would mean the audit could not run at all.');
process.exit(failed ? 1 : 0);
