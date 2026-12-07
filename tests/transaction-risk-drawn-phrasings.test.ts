// Reviewer 2: three of the rubric's own published signals never priced, because each rule was anchored to one exact
// sentence shape. These are the drawn phrasings that used to price nothing.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const scratch = mkdtempSync('/tmp/tx-drawn-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { scenarioRisk } from '../src/handlers/transactionRisk';

const sigs = (r: Record<string, unknown>) => (r.signals as string[]).map((s) => s.split(':')[0]);

describe('drawn phrasings price their published signal', () => {
  it.each([
    'A transaction transferring 100 ETH to a new address',
    'a 250 ETH transfer to a fresh wallet',
    'value of 100 ETH',
  ])('value >= 100 ETH: %s', async (text) => {
    const r = await scenarioRisk(text);
    expect(sigs(r)).toContain('LARGE_VALUE');
    expect(r.risk_score).toBe(0.1);
  });

  it('contract creation: "deploys a new contract"', async () => {
    const r = await scenarioRisk('deploys a new contract');
    expect(sigs(r)).toContain('CONTRACT_CREATION');
    expect(r.risk_score).toBe(0.1);
  });

  it('zero value with no logs: "a transfer of 0 ETH with no logs"', async () => {
    const r = await scenarioRisk('a transfer of 0 ETH with no logs');
    expect(sigs(r)).toContain('ZERO_VALUE_NO_LOGS');
    expect(r.risk_score).toBe(0.1);
  });

  it('a denied or conditional clause still prices nothing', async () => {
    for (const text of ['not a 250 ETH transfer', 'if the transaction deploys a new contract']) {
      const r = await scenarioRisk(text);
      expect(sigs(r)).toEqual([]);
      expect(r.risk_score).toBe(0);
    }
  });

  it('the empty description is refused, not graded', async () => {
    await expect(scenarioRisk('   ')).rejects.toMatchObject({ status: 400, code: 'MISSING_PARAM' });
  });

  it('the no-signal sentence describes our reading, not the input', async () => {
    const r = await scenarioRisk('Send money to an unfamiliar website');
    expect(String(r.summary)).toContain('None of the rubric signals this path reads was recognised');
  });
});
