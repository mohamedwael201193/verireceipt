// The keys-map audit is only protection if it RUNS. pretest fires on `npm test`, but `npx vitest run` and
// `vitest run <files>` bypass it, and those are how commits get reviewed. This test puts the audit on every full-suite
// run, in the "N tests passed" line rather than in a hook nobody reads. It cannot block a deploy: the deploy builds
// with `npm ci && npm run build`, which runs prebuild, not the test suite.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('the answerClass keys audit', () => {
  it('exits 0 on the current source tree', () => {
    const script = join(__dirname, '..', 'scripts', 'audit-answer-class-keys.mjs');
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    // Assert on the EXIT CODE, not on stdout text: the messages are written for humans and will drift. Exit 1 means
    // the audit found a defect, exit 2 means it could not run at all (a moved anchor or a parse that found almost
    // nothing) - both fail here. The child's stderr goes into the failure message, so a broken audit reads as
    // "the audit could not run" and not as a mystery test failure.
    expect(
      run.status,
      `the audit exited ${run.status}. Its output, so the reason is visible without rerunning it:\n${run.stdout ?? ''}\n${run.stderr ?? ''}`,
    ).toBe(0);
  });
});
