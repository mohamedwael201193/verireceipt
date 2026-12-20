import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => {}) }));
import { handleValidator, normaliseValidatorIndex, resetValidatorCachesForTests, validatorIndexRefusalShape } from '../src/handlers/validator';
import { answerDiagnostics } from '../src/core/answerClass';
const raw = readFileSync('tests/fixtures/validator-finalized-record.json', 'utf8');
const root = '0x' + 'ac'.repeat(32);
beforeEach(() => { resetValidatorCachesForTests(); vi.clearAllMocks(); });

// 2026-12-20: three of ten asks in one scoring pass were refused INVALID_VALIDATOR_INDEX at 0.7 ms. The value is not
// logged by design, so the shape of the refusal is what gets recorded, and the forms that cannot be misread for one
// another are accepted rather than refused.

const PUBKEY = 'ab'.repeat(48); // 96 hex chars, no 0x

function transport(seen: string[]): typeof fetch {
  return async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith('/root')) return new Response(JSON.stringify({ data: { root }, finalized: true, execution_optimistic: false }));
    if (url.includes('/validators/')) return new Response(raw);
    throw new Error('no captured enrichment');
  };
}

describe('forms that cannot be misread are accepted', () => {
  // The behaviour under test is the identifier the handler accepts and the lookup it issues, so each case asserts the
  // URL fetched. The quorum stage behind it is stubbed to a single answering host and is not what these tests are about.
  async function lookup(value: string): Promise<string[]> {
    const seen: string[] = [];
    await handleValidator({ validator_index: value }, { fetchImpl: transport(seen) }).catch(() => undefined);
    return seen;
  }
  it('accepts a bare 96-hex BLS key with no 0x and looks it up as a pubkey', async () => {
    const seen = await lookup(PUBKEY);
    expect(seen.some((u) => u.includes('/validators/0x' + PUBKEY))).toBe(true);
    expect(seen.some((u) => u.includes('/validators/' + PUBKEY + '/'))).toBe(false);
  });
  it('accepts a thousands-grouped integer as that integer', async () => {
    const seen = await lookup('1,234,567');
    expect(seen.some((u) => u.includes('/validators/1234567'))).toBe(true);
  });
  it('accepts surrounding whitespace', async () => {
    const seen = await lookup(' 42 ');
    expect(seen.some((u) => u.includes('/validators/42'))).toBe(true);
  });
  it('a refused form never reaches a source', async () => {
    const seen = await lookup('not-a-validator');
    expect(seen).toEqual([]);
  });
  it('normalises only the three safe forms and nothing else', () => {
    expect(normaliseValidatorIndex(' 42 ')).toBe('42');
    expect(normaliseValidatorIndex('1,234,567')).toBe('1234567');
    expect(normaliseValidatorIndex('12,34')).toBe('12,34');
    expect(normaliseValidatorIndex('-1')).toBe('-1');
    expect(normaliseValidatorIndex('1.5')).toBe('1.5');
  });
});

describe('everything else still refuses, and says what shape it was', () => {
  it.each([
    ['not-a-validator', { has_0x: false, has_comma: false, has_space: false, is_negative: false, is_hex96: false, index_len_bucket: '1-16' }],
    ['-7', { has_0x: false, has_comma: false, has_space: false, is_negative: true, is_hex96: false, index_len_bucket: '1-16' }],
    ['1.5', { has_0x: false, has_comma: false, has_space: false, is_negative: false, is_hex96: false, index_len_bucket: '1-16' }],
  ])('refuses %s with INVALID_VALIDATOR_INDEX and logs only its shape', async (value, shape) => {
    const error = await handleValidator({ validator_index: value }, { fetchImpl: transport([]) }).catch((e) => e);
    expect(error).toMatchObject({ code: 'INVALID_VALIDATOR_INDEX', status: 400 });
    expect(answerDiagnostics('VALIDATOR_PERFORMANCE_VERIFY_GENERAL', error).answerClass).toEqual({ validator_outcome: 'refused', ...shape });
    expect(JSON.stringify(error)).not.toContain(value);
  });
  it('the fingerprint never carries the value', () => {
    const s = JSON.stringify(validatorIndexRefusalShape('0x' + 'ab'.repeat(48)));
    expect(s).toContain('"has_0x":true');
    expect(s).toContain('"is_hex96":false');
    expect(s).not.toContain('abab');
  });
});

describe('reviewer findings, 20 Dec', () => {
  it('a 96-digit number is not a public key: no a-f means it refuses rather than looking one up', async () => {
    const seen: string[] = [];
    const error = await handleValidator({ validator_index: '9'.repeat(96) }, { fetchImpl: transport(seen) }).catch((e) => e);
    expect(seen).toEqual([]);
    expect(error).toMatchObject({ code: 'INVALID_VALIDATOR_INDEX', status: 400 });
  });
  it('a pubkey-shaped value with one a-f is still accepted', async () => {
    const seen: string[] = [];
    await handleValidator({ validator_index: 'a' + '9'.repeat(95) }, { fetchImpl: transport(seen) }).catch(() => undefined);
    expect(seen.some((u) => u.includes('/validators/0xa' + '9'.repeat(95)))).toBe(true);
  });
  it('an out-of-range integer carries its shape too, so the next one is diagnosable', async () => {
    const error = await handleValidator({ validator_index: '1234567890' }, { fetchImpl: transport([]) }).catch((e) => e);
    expect(error).toMatchObject({ code: 'MAX_PARAM_VALUE' });
    expect(answerDiagnostics('VALIDATOR_PERFORMANCE_VERIFY_GENERAL', error).answerClass).toMatchObject({
      validator_outcome: 'refused', index_len_bucket: '1-16', is_hex96: false,
    });
  });
});

it('a pubkey-only ask carries no index shape, whatever it fails with', async () => {
  // The MAX_PARAM_VALUE branch keys on the index being PRESENT, so a value with no index never produces an
  // empty-string shape. That branch is unreachable today (MAX_PARAM_VALUE only fires from the index grammar), so no
  // mutation can fail this test - it is a guard proven by inspection, and saying so is better than implying cover.
  const error = await handleValidator({ validator_pubkey: '0x' + 'ab'.repeat(48) }, { fetchImpl: transport([]) }).catch((e) => e);
  expect(answerDiagnostics('VALIDATOR_PERFORMANCE_VERIFY_GENERAL', error).answerClass?.index_len_bucket).toBeUndefined();
});
