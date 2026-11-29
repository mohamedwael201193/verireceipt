// Fails if a retired registration/bond figure or a hard-coded intent count creeps back into frontend/src.
// Figures must come from lib/minerBond.ts, lib/minerRegistration.ts and lib/minerManifest.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(__dirname);
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const sources = walk(root).filter((p) => !/\.(test|spec)\.[tj]sx?$/.test(p) && !/\/(__tests__|__snapshots__)\//.test(p) && p !== __filename);
const BANNED = [/minerBond\(6160\)/i, /1,500,000/, /six intents/i];

it("scans a real set of non-test frontend source files", () => {
  expect(sources.length).toBeGreaterThan(50);
});
it("no non-test frontend/src file carries a stale bond, registration or intent-count claim", () => {
  const hits: string[] = [];
  for (const p of sources) {
    const text = readFileSync(p, "utf8");
    for (const re of BANNED) if (re.test(text)) hits.push(`${p.slice(root.length + 1)}: ${re}`);
  }
  expect(hits).toEqual([]);
});
