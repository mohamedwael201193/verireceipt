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

describe('docs claims measured live 2026-12-06', () => {
  const docs = () => readFileSync('src/pages/Docs.tsx', 'utf8');
  it('names the 60-minute markets CAISO, MISO and ERCOT', () => {
    expect(docs()).toContain('60 minutes for CAISO, MISO and ERCOT');
  });
  it('does not say /v1/route ignores every undeclared parameter', () => {
    expect(docs()).toContain('UNKNOWN_PARAM');
    expect(docs()).not.toContain('/v1/filings and\n          /v1/route ignore them');
  });
});
