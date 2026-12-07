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
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ['GB123456789012', 'twelve-digit branch-trader form'],
    ['GBGD001', 'government-department form'],
  ])('recognises %s as %s', async (vat, shape) => {
    const out: any = await handleVendorVerify({ vat_number: vat });
    expect(String(out.answer)).toContain(shape);
    expect(out.valid).toBeNull();
  });

  it('says so when the number is not well formed, and still does not claim it is invalid', async () => {
    const out: any = await handleVendorVerify({ vat_number: 'GB12' });
    expect(String(out.answer)).toContain('not a well-formed UK VAT number');
    expect(out.valid).toBeNull();
    expect(out.verdict).toBe('unverified');
  });

  it('leaves a non-VIES, non-UK number as the existing scope refusal', async () => {
    await expect(handleVendorVerify({ vat_number: 'US123456789' })).rejects.toMatchObject({ status: 422, code: 'VIES_SCOPE' });
  });
});
