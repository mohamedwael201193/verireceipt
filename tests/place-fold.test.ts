// One fold for place names, and the characters that belong inside a name (2026-12-15).
//
// The okina and the apostrophe family were being turned into WORD BREAKS: "Hawaiʻi" folded to "hawai i" against "Hawaii"
// folding to "hawaii". That is the stroked-letter defect in another alphabet, and it is live rather than theoretical - a
// real query "Hawaii" returns "Hawaiʻi Kai", US, 30,620, spelled with an okina. The route path had its own fold with no
// stroked map and no punctuation sweep at all, so a route ask could not match a place a weather ask matched.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

process.env.SQLITE_PATH = join(mkdtempSync('/tmp/place-fold-'), 'r.sqlite');

import { foldPlace } from '../src/core/placeFold';
import { foldPlaceName } from '../src/handlers/routeGeocoder';

describe('the fold', () => {
  it('joins a name across the okina and the apostrophe family instead of splitting it', () => {
    const pairs: [string, string][] = [
      ['Hawai\u02bbi', 'Hawaii'],          // okina U+02BB
      ['O\u02bbahu', 'Oahu'],
      ['Nuku\u02bcalofa', 'Nukualofa'],    // modifier letter apostrophe U+02BC
      ["Coeur d'Alene", 'Coeur dAlene'],   // straight apostrophe U+0027
      ['Coeur d\u2019Alene', 'Coeur dAlene'], // right single quotation mark U+2019
    ];
    for (const [a, b] of pairs) {
      expect(foldPlace(a), `${a} vs ${b}`).toBe(foldPlace(b));
    }
  });

  it('still treats a period and a hyphen as breaks, so St. Louis keeps matching St Louis', () => {
    // The other half of the rule: if the punctuation sweep stopped breaking on these, an apostrophe fix that also
    // stopped breaking on periods would silently stop "St. Louis" matching "St Louis".
    expect(foldPlace('St. Louis')).toBe('st louis');
    expect(foldPlace('St Louis')).toBe('st louis');
    expect(foldPlace('St-Louis')).toBe('st louis');
    expect(foldPlace('St. Louis')).toBe(foldPlace('St Louis'));
  });

  it('folds a stroked letter to its base letter, and does not truncate it into a collision', () => {
    expect(foldPlace('Bod\u00f8')).toBe('bodo');
    expect(foldPlace('Bodo')).toBe('bodo');
    expect(foldPlace('Bod')).toBe('bod');
    expect(foldPlace('Bod\u00f8')).not.toBe(foldPlace('Bod'));
  });

  it('gives the route path the same fold as the forecast path', () => {
    // The route path used to keep its own copy, behind on stroked letters and punctuation. Delegation is the fix; this
    // is the assertion that they cannot drift apart again.
    for (const name of ['Bod\u00f8', 'St. Louis', 'Hawai\u02bbi', 'Nuku\u02bcalofa', '  Port au Prince  ']) {
      expect(foldPlaceName(name), name).toBe(foldPlace(name));
    }
  });
});
