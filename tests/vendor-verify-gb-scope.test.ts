// A UK VAT number is not a VIES question: GB left VIES on 2021-01-01. Refusing it with 422 VIES_SCOPE threw away an
// answer we can partly give on an intent we lead. The format check is real, the scope statement is real, and valid is
// null rather than false because no registry lookup ran.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleVendorVerify } from '../src/handlers/vendorVerify';
afterEach(() => vi.unstubAllGlobals());

describe('GB VAT numbers outside VIES', () => {
  it('answers a well-formed GB number with a scoped, unverified result instead of refusing', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const out: any = await handleVendorVerify({ vat_number: 'GB123456789' });
    expect(out).toMatchObject({ valid: null, verdict: 'unverified', vat_number: 'GB123456789' });
    expect(String(out.answer)).toContain('United Kingdom left VIES on 2021-01-01');
    expect(String(out.answer)).toContain('well formed for the UK as a nine-digit number');
    expect(String(out.answer)).toContain('valid is null, not false');
    expect(String(out.source)).toContain('no registry lookup ran');
    // The one positive statement in this answer has to survive a check a judge can run in a minute: GB123456789 passes
    // the shape test and fails the UK modulus-97 checksum, so the sentence says so instead of implying it is acceptable.
    expect(String(out.answer)).toContain('not a number HMRC could have issued');
    expect(out.uk_checksum).toBe('invalid');
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    // Remainder 42, the variant case: a real registration the first version of this check rejected as fake.
    ['GB100195075', 'valid', 'passes the UK modulus-97 checksum'],
    ['GB100190874', 'valid', 'passes the UK modulus-97 checksum'],
    ['GB102675046', 'valid', 'passes the UK modulus-97 checksum'],
    ['GB500100010', 'invalid', 'fails the UK modulus-97 checksum'],
    ['GB123456782', 'valid', 'passes the UK modulus-97 checksum'],
    ['GB123456782001', 'valid', 'passes the UK modulus-97 checksum'],
    ['GB123456789', 'invalid', 'not a number HMRC could have issued'],
    ['GBGD001', 'not_applicable', 'checksum does not apply'],
    ['GBGD499', 'not_applicable', 'checksum does not apply'],
    ['GBHA500', 'not_applicable', 'checksum does not apply'],
  ])('states the modulus-97 result for %s', async (vat, checksum, phrase) => {
    const out: any = await handleVendorVerify({ vat_number: vat });
    expect(out.uk_checksum).toBe(checksum);
    expect(String(out.answer)).toContain(phrase);
    expect(out.valid).toBeNull();
  });

  it.each([
    ['GB123456789012', 'twelve-digit branch-trader form'],
    ['GBGD001', 'government-department form'],
  ])('recognises %s as %s', async (vat, shape) => {
    const out: any = await handleVendorVerify({ vat_number: vat });
    expect(String(out.answer)).toContain(shape);
    expect(out.valid).toBeNull();
  });

  it.each(['GBGD501', 'GBHA499'])('does not call %s a well-formed government-department form', async (vat) => {
    const out: any = await handleVendorVerify({ vat_number: vat });
    expect(String(out.answer)).toContain('not a well-formed UK VAT number');
    expect(out.uk_checksum).toBe('not_applicable');
    expect(out.valid).toBeNull();
  });

  it('says so when the number is not well formed, and still does not claim it is invalid', async () => {
    const out: any = await handleVendorVerify({ vat_number: 'GB12' });
    expect(String(out.answer)).toContain('not a well-formed UK VAT number');
    expect(out.valid).toBeNull();
    expect(out.verdict).toBe('unverified');
  });

  // The GB shape became the rule for every country this service cannot read (2026-12-23): the scope statement and
  // valid:null, not a 422. GB is still the precedent this file was written for.
  it('answers a non-VIES, non-UK number with the same scoped shape, not a refusal', async () => {
    const out: any = await handleVendorVerify({ vat_number: 'US123456789' });
    expect(out).toMatchObject({ valid: null, verdict: 'unverified', vat_number: 'US123456789' });
    expect(String(out.answer)).toContain('valid is null, not false');
    expect(String(out.source)).toContain('no registry for US is wired in');
  });
});
