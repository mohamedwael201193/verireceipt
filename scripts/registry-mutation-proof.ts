// One registry mutation, both surfaces. Run it with the registry expired (chronologically valid) and again
// restored: the handler must abstain for EVERY reviewed binding when expired and serve when not, and the build
// must fail and pass respectively. This is the check that catches a second clock.
import {readFileSync} from 'node:fs';
import {handleReturnPolicy, REVIEWED_KEYS, REVIEW_VALID_UNTIL} from '../src/handlers/returnPolicy';

// It asserts, so it can run unattended: with the registry lapsed every reviewed binding must abstain, and the
// script exits non-zero if any of them serves. Printing a table needs a reader; this does not.

const FIXTURES: Record<string, string> = {
  apple: 'tests/fixtures/return-policy/apple.html',
  costco: 'tests/fixtures/return-policy/costco.html',
  ikea: 'tests/fixtures/return-policy/ikea.html',
  target: 'tests/fixtures/return-policy/target.html',
  etsy: 'tests/fixtures/return-expanded/etsy.html',
  ebay: 'tests/fixtures/return-expanded/ebay.html',
  purism: 'tests/fixtures/return-expanded/purism.html',
  framework: 'tests/fixtures/return-expanded/framework.html',
  samsung: 'tests/fixtures/return-expanded/samsung.html',
  gamestop: 'tests/fixtures/return-expanded/gamestop.html',
  walgreens: 'tests/fixtures/return-expanded/walgreens.html',
};

(async () => {
  const lapsed = Date.now() > Date.parse(REVIEW_VALID_UNTIL);
  console.log(`registry valid_until=${REVIEW_VALID_UNTIL} lapsed=${lapsed} reviewed=${[...REVIEWED_KEYS].length}`);
  const served: string[] = [];
  for (const key of REVIEWED_KEYS) {
    const body = FIXTURES[key] ? readFileSync(FIXTURES[key], 'utf8') : '';
    (globalThis as any).fetch = async () => new Response(body);
    const out: any = await handleReturnPolicy({retailer: key});
    const state = out.verified ? 'SERVES ' : 'abstain';
    if (out.verified) served.push(key);
    console.log(`  ${key.padEnd(11)} ${state} days=${String(out.return_window_days).padEnd(5)} reason=${out.reason_code ?? '-'}`);
  }
  if (lapsed && served.length) {
    console.error(`\nFAIL: the registry has lapsed and ${served.length} binding(s) still served: ${served.join(', ')}`);
    process.exit(1);
  }
  if (!lapsed && !served.length) {
    console.error('\nFAIL: the registry is valid and no binding served');
    process.exit(1);
  }
  console.log(`\nOK: ${lapsed ? 'lapsed registry, every binding abstained' : `${served.length} binding(s) served on a valid registry`}`);
})();
