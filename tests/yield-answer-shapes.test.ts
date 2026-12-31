// Yield callers name protocols we do not read, and name the one we do read several ways. A 400 or a 502 on
// those shapes is a guaranteed zero, so every shape is answered: a value only from the reviewed on-chain
// reading, and a disclosed limitation otherwise, with nothing inferred from one protocol for another.
import { afterEach, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => { }) }));
import { saveReceipt } from '../src/core/storage';
import { createWiredFinanceHandlers, AAVE_V3_RESERVES, AAVE_V3_APPROVAL, ethereumPinnedLegs } from '../src/handlers/financeWired';
import { aaveYieldSource } from '../src/handlers/aaveYieldSource';
import { createFinanceObservationHandlers } from '../src/handlers/financeObservations';
import type { ObservationSource } from '../src/core/observedSources';
const capture = JSON.parse(readFileSync(join(__dirname, 'fixtures/aave-yield/usdc-finalized-20261231.json'), 'utf8'));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
/** The real captured Aave reads, replayed, so a reviewed reading really answers. */
function stubCapture() {
    vi.useFakeTimers(); vi.setSystemTime(new Date(capture.replay_clock_at_safe));
    const f = vi.fn(async (url: unknown, init: RequestInit) => {
        const request = JSON.parse(String(init.body));
        const row = capture.rows.find((r: any) => r.endpoint === url && r.method === request.method && JSON.stringify(r.params) === JSON.stringify(request.params));
        if (!row) throw Error('uncaptured request');
        return new Response(row.body, { status: row.http_status });
    });
    vi.stubGlobal('fetch', f);
    return f;
}
it('the protocol name callers send is read as the reviewed name, and the answer says so', async () => {
    const f = stubCapture();
    const out: any = await createWiredFinanceHandlers({}).yield({ protocol: 'aave', asset: 'usdc', chain: 'ethereum' });
    expect(out.supply_apy).toBe(284);
    expect(out.project).toBe('aave-v3');
    expect(out.requested_project).toBe('aave');
    expect(String(out.answer)).toContain('Protocol name "aave" was read as the reviewed name aave-v3.');
    expect(f).toHaveBeenCalled();
    expect(saveReceipt).toHaveBeenCalledTimes(1);
});
it('a protocol we do not read answers with the limitation, no value, no source contact, no receipt', async () => {
    const f = stubCapture();
    const out: any = await createWiredFinanceHandlers({}).yield({ project: 'compound-v3', symbol: 'USDC', chain: 'ethereum' });
    expect(out.verdict).toBe('unverified');
    expect(out.supply_apy).toBeNull();
    expect(out.yield_components).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe('UNREVIEWED_POOL');
    expect(out.receipt_stored).toBe(false);
    expect((out.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect(String(out.answer)).toBe('No yield was measured: the missing part is the protocol: no reviewed reading covers compound-v3, and the reviewed protocols are aave-v3, sparklend. supply_apy is null (not zero), nothing was inferred from another protocol, and no receipt was written for this answer.');
    expect(out.reviewed_readings).toContain('aave-v3 USDC on ethereum');
    expect(f).not.toHaveBeenCalled();
    expect(saveReceipt).not.toHaveBeenCalled();
});
it('alias field names for a protocol we do not read answer the same way, never a 400', async () => {
    const out: any = await createWiredFinanceHandlers({}).yield({ protocol: 'jito', asset: 'JitoSOL', chain: 'solana' });
    expect(out.reason_code).toBe('UNREVIEWED_POOL');
    expect(out.supply_apy).toBeNull();
    expect(out.project).toBe('jito');
    expect(out.symbol).toBe('JITOSOL');
    expect(out.chain).toBe('solana');
});
it('a free-text-only request answers with the missing field named, not a 400', async () => {
    const out: any = await createWiredFinanceHandlers({}).yield({ query: 'current Ethereum staking yield rate and stETH APR' });
    expect(out.reason_code).toBe('MISSING_PARAM');
    expect(out.missing_field).toBe('project');
    expect(out.supply_apy).toBeNull();
    expect(out.receipt_stored).toBe(false);
    expect(String(out.answer)).toContain('the required field "project" was not supplied');
    expect(String(out.answer)).toContain('accepted names: project, protocol');
    expect(saveReceipt).not.toHaveBeenCalled();
});
it('an absent chain is read from the single reviewed deployment of that pool', async () => {
    stubCapture();
    const out: any = await createWiredFinanceHandlers({}).yield({ project: 'aave-v3', symbol: 'USDC' });
    expect(out.supply_apy).toBe(284);
    expect(out.chain).toBe('ethereum');
    expect(out.requested_project).toBeUndefined();
});
it('an absent chain on a protocol we do not read answers the limitation and names the missing protocol', async () => {
    const out: any = await createWiredFinanceHandlers({}).yield({ protocol: 'marinade', asset: 'mSOL' });
    expect(out.reason_code).toBe('UNREVIEWED_POOL');
    expect(out.missing).toBe('protocol');
    expect(out.supply_apy).toBeNull();
    expect(out.chain).toBeNull();
    expect(String(out.answer)).toContain('No yield was measured: the missing part is the protocol: no reviewed reading covers marinade, and the reviewed protocols are aave-v3, sparklend.');
});
it('a reviewed pool whose own source fails answers the limitation instead of refusing', async () => {
    const failing: ObservationSource<any, any> = {
        name: 'synthetic failing reading',
        approval: { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-22T00:00:00Z', commercialUse: true, redistribution: true },
        read: async () => { throw new Error('source outage'); },
    };
    const out: any = await createFinanceObservationHandlers({ price: [], liquidity: [], yield: [failing] }).yield({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' });
    expect(out.verdict).toBe('unverified');
    expect(out.supply_apy).toBeNull();
    expect(out.reason_code).toBe('NO_APPROVED_SOURCE_OBSERVATION');
    expect(out.receipt_stored).toBe(false);
    expect(out.sources_tried).toEqual(['synthetic failing reading:unavailable']);
    expect(saveReceipt).not.toHaveBeenCalled();
});

it('the replay clock chooses the side of the freshness boundary: 900 s answers, 901 s refuses', async () => {
    const headRow = capture.rows.find((r: any) => r.method === 'eth_getBlockByNumber' && String(r.params[0]) === String(capture.pins.safe));
    const blockMs = Number(JSON.parse(headRow.body).result.timestamp) * 1000;
    stubCapture();
    vi.setSystemTime(new Date(blockMs + 900 * 1000));
    const at = await createWiredFinanceHandlers({}).yield({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' });
    expect(at.supply_apy).toBe(284);
    vi.setSystemTime(new Date(blockMs + 901 * 1000));
    const past = await createWiredFinanceHandlers({}).yield({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' });
    expect(past.supply_apy).toBeNull();
    expect(String(past.reason_code)).toBe('NO_APPROVED_SOURCE_OBSERVATION');
});
