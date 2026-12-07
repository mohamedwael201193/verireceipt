// The risk the parent flagged on this branch: MALWARE_DETECTION_HASH keeps a "not proof the file is clean" style
// sentence on the record-based negative too, and if that phrase matched the disclaimer pattern a measurement that
// actually happened would be served with a null verdict. It does not match: the two paths use different sentences.
import { describe, expect, it } from 'vitest';
import { envelope, makeReceipt, disclaimsMeasurement } from '../src/core/receipt';

const rec = makeReceipt('MALWARE_DETECTION_HASH', 'https://hashlookup.circl.lu/lookup/sha256/x', '{}', 'CIRCL single source');
const known = 'No malicious record for e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 as of 2026-12-07T13:51:08.387Z: present in the CIRCL hashlookup known-file database WITHOUT a malicious flag; presence does not establish that the file is legitimate or safe';
const unknown = 'No malicious record for e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 as of 2026-12-07T13:51:08.387Z: unknown to the CIRCL hashlookup database — no record flags it, which is NOT proof the file is clean';

describe('a verdict is nulled only where nothing was measured', () => {
  it('keeps verified on the record-based negative, which is a measurement', () => {
    expect(disclaimsMeasurement(known)).toBe(false);
    const out = envelope('MALWARE_DETECTION_HASH', { malicious: false }, rec, { answer: known, verdict: 'verified', confidence: 0.9, source: 'CIRCL' });
    expect(out.verdict).toBe('verified');
  });

  it('nulls verified on the unknown-hash sentence, which disclaims measurement', () => {
    expect(disclaimsMeasurement(unknown)).toBe(true);
    const out = envelope('MALWARE_DETECTION_HASH', { malicious: null }, rec, { answer: unknown, verdict: 'verified', confidence: 0.9, source: 'CIRCL' });
    expect(out.verdict).toBeNull();
  });

  it('leaves the unmeasured words alone', () => {
    const out = envelope('X', {}, rec, { answer: unknown, verdict: 'unverified', confidence: 0, source: 'none' });
    expect(out.verdict).toBe('unverified');
  });
});
