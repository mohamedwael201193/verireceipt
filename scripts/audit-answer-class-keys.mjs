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

// The keys map is a single long object literal; take everything from its `=` to the end of the file
// and cut at the last `}` so a formatting change does not silently shrink the map.
const keysStart = answerClass.indexOf('keys');
if (keysStart < 0) {
  console.error('could not find the `keys` map in answerClass.ts');
  process.exit(2);
}
const keysBody = answerClass.slice(keysStart);
const keys = new Set([...keysBody.matchAll(/([A-Z][A-Z0-9_]{3,}):\s*\[/g)].map((m) => m[1]));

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
  console.log('   (FX_NOW_CAD/EUR/SEK are expected here: composed as FX_NOW_${currency} from the reviewed set {EUR,CAD,SEK}.)');
} else console.log('\nEvery map name matches an intent literal.');

console.log('\nNames only. A correctly named key list holding the wrong fields, and any field missing from `allowed`, both pass this audit.');
process.exit(failed ? 1 : 0);
