import { describe, expect, it } from 'vitest';
import { DEMO, clientKey, demoInput } from '../src/demo/contracts';

describe('visitor demo input contract', () => {
  it('accepts a canonical name and one declared record type, lowercased', () => {
    expect(demoInput({ name: 'Example.ORG', record_type: 'a' })).toEqual({ name: 'example.org', record_type: 'A' });
    expect(demoInput({ name: '  www.example.co.uk.  ', record_type: 'AAAA' })).toEqual({ name: 'www.example.co.uk', record_type: 'AAAA' });
  });

  it('refuses anything that is not exactly a name and a record type', () => {
    for (const bad of [
      null,
      'example.org',
      [],
      {},
      { name: 'example.org' },
      { record_type: 'A' },
      { name: 'example.org', record_type: 'A', miner: '1' },
      { name: 'example.org', record_type: 'A', url: 'https://outside.invalid' },
      { name: 42, record_type: 'A' },
    ]) {
      expect(() => demoInput(bad)).toThrow();
    }
  });

  it('refuses names that are not hostnames', () => {
    for (const name of [
      'localhost',
      'exa mple.org',
      'example.org/path',
      'https://example.org',
      '-example.org',
      'example-.org',
      'example..org',
      '.example.org',
      'example.123',
      'exa_mple.org',
      '1.2.3.4',
      'a'.repeat(64) + '.org',
      'x.' + 'a'.repeat(64),
    ]) {
      expect(() => demoInput({ name, record_type: 'A' }), name).toThrow();
    }
  });

  it('refuses a record type the miner does not declare', () => {
    for (const record_type of ['AXFR', 'ANY', '', 'a a']) {
      expect(() => demoInput({ name: 'example.org', record_type })).toThrow();
    }
    for (const record_type of DEMO.recordTypes) {
      expect(demoInput({ name: 'example.org', record_type }).record_type).toBe(record_type);
    }
  });

  it('prices one call at the protocol minimum and caps the day inside the funded wallet', () => {
    expect(DEMO.callUusdc).toBe('10000');
    expect(Number(DEMO.dailyUusdc)).toBeGreaterThanOrEqual(Number(DEMO.callUusdc));
    // 2.00 test USDC a day: 200 calls, and still under the 5 USDC the demo
    // wallet holds, so one UTC day can never spend the wallet dry.
    expect(Number(DEMO.dailyUusdc)).toBeLessThanOrEqual(200 * Number(DEMO.callUusdc));
    expect(Number(DEMO.dailyUusdc)).toBeLessThanOrEqual(5_000_000);
    expect(DEMO.network).toBe('eip155:11155111');
  });

  it('salts the rate-limit key so a stored key cannot be matched to an address', () => {
    expect(clientKey('203.0.113.7', '0xabc')).not.toContain('203.0.113.7');
    expect(clientKey('203.0.113.7', '0xabc')).toBe(clientKey('203.0.113.7', '0xabc'));
    expect(clientKey('203.0.113.7', '0xabc')).not.toBe(clientKey('203.0.113.7', '0xdef'));
  });
});
