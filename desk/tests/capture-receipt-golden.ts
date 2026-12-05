// Regenerate fixtures/receipt-level-golden.json from the buy path's own verdicts.
//
//   npx tsx desk/tests/capture-receipt-golden.ts [output.json]
//
// The committed fixture was produced by running this against commit 7bea618, before the
// receipt-level checks moved into src/research.ts. To check that claim yourself: check out
// 7bea618, copy this file and receipt-golden.cases.ts into desk/tests/, run it, and diff.
import { writeFileSync } from "node:fs";
import { captureAll } from "./receipt-golden.cases";

async function main() {
  const out = process.argv[2] ?? "desk/tests/fixtures/receipt-level-golden.json";
  writeFileSync(out, JSON.stringify(await captureAll(), null, 2) + "\n");
  console.log(`wrote ${out}`);
}
void main();
