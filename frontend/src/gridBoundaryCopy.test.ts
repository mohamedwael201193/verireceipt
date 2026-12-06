import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The grid handler answers an instant that is not on a settlement boundary from
// the window that contains it (interval_substitution containing_window). No
// judge-facing text may still call that a refusal.
describe('off-boundary grid interval copy', () => {
  it.each(['src/pages/Docs.tsx', 'src/pages/Receipts.tsx', '../README.md', '../JUDGE.md'])(
    '%s does not claim an off-boundary refusal', (file) => {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toContain('OFF_BOUNDARY_INTERVAL');
      expect(source).not.toContain('past interval on a settlement boundary');
    },
  );
  it.each(['src/pages/Docs.tsx', '../README.md', '../JUDGE.md'])(
    '%s names the containing_window answer', (file) => {
      expect(readFileSync(file, 'utf8')).toContain('containing_window');
    },
  );
});
