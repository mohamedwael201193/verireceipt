// Parse every test file before the suite runs. A test file that fails to parse makes vitest report the file as failed to
// collect and run ZERO of its tests, which has already produced one reported green count that excluded a whole file.
// tsc --noEmit does not catch this either, because the tsconfig program does not include tests.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync } from 'esbuild';

const dir = 'tests';
const files = readdirSync(dir).filter((f) => f.endsWith('.test.ts')).sort();
let failed = 0;
for (const f of files) {
  const path = join(dir, f);
  try {
    transformSync(readFileSync(path, 'utf8'), { loader: 'ts' });
  } catch (error) {
    failed += 1;
    console.error(`PARSE FAIL ${path}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
}
console.log(`parse-tests: ${files.length} files checked, ${failed} failed`);
process.exit(failed ? 1 : 0);
