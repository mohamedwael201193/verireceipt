import { afterEach, it, expect, vi } from 'vitest';
vi.mock('../src/core/evmRpc', async original => ({ ...await original<typeof import('../src/core/evmRpc')>(), rpcCall: vi.fn() }));
import { rpcCall } from '../src/core/evmRpc';
import { aaveYieldSource, liquidityRateRayToApyBps, type AaveReserveBinding, type AaveRpcLeg } from '../src/handlers/aaveYieldSource';

const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-23T00:00:00Z', commercialUse: true as const, redistribution: true as const };
const binding: AaveReserveBinding = { project: 'aave-v3', symbol: 'USDC', chain: 'ethereum', chainId: '1', underlying: '0x' + '11'.repeat(20), dataProvider: '0x' + '22'.repeat(20), registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' };
const legs: AaveRpcLeg[] = [
    { rpcUrl: 'https://rpc-a.example', evidenceUrl: 'https://rpc-a.example' },
    { rpcUrl: 'https://rpc-b.example', evidenceUrl: 'https://rpc-b.example' },
    { rpcUrl: 'https://rpc-c.example', evidenceUrl: 'https://rpc-c.example' },
];
const RATE = 30000000000000000000000000n;
function reserveReturn(rateRay: bigint, lastUpdate: number): string {
    const words = Array(12).fill(0n);
    words[5] = rateRay;
    words[11] = BigInt(lastUpdate);
    return '0x' + words.map(w => w.toString(16).padStart(64, '0')).join('');
}
/** Three legs on three different safe heads, as measured live on 1288f4a:
 * tenderly 26569867, drpc 26569806, mevblocker 26569837. Every leg can serve
 * the lowest of those heads; only that one is common to all three. */
const HEADS: { head: number; hash: string }[] = [
    { head: 26569867, hash: '0x' + 'a1'.repeat(32) },
    { head: 26569806, hash: '0x' + 'b2'.repeat(32) },
    { head: 26569837, hash: '0x' + 'c3'.repeat(32) },
];
const byNumber = new Map(HEADS.map(h => [h.head, h.hash]));
function scriptLegs(opts: { failLegs?: number[]; headlessLegs?: number[]; oddReturnLegs?: number[] } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const blockTs = now - 120;
    const lastUpdate = blockTs - 60;
    (rpcCall as any).mockImplementation(async (u: string, method: string, params: unknown[]) => {
        const index = legs.findIndex(l => l.rpcUrl === u);
        if (index < 0)
            throw new Error('unexpected leg url');
        if ((opts.failLegs ?? []).includes(index))
            throw new Error('leg rpc down');
        if (method === 'eth_chainId')
            return { result: '0x1', rawText: '{"result":"0x1"}' };
        if (method === 'eth_getBlockByNumber') {
            const tag = String((params as unknown[])[0]);
            if (tag === 'safe') {
                if ((opts.headlessLegs ?? []).includes(index))
                    throw new Error('leg has no safe head');
                return { result: { number: '0x' + HEADS[index].head.toString(16), hash: HEADS[index].hash, timestamp: '0x' + blockTs.toString(16) }, rawText: '{"result":{}}' };
            }
            const number = Number(BigInt(tag));
            const hash = byNumber.get(number);
            if (!hash)
                throw new Error('unknown block ' + tag);
            return { result: { number: tag, hash, timestamp: '0x' + blockTs.toString(16) }, rawText: '{"result":{}}' };
        }
        if (method === 'eth_call')
            return { result: reserveReturn((opts.oddReturnLegs ?? []).includes(index) ? RATE + 1n : RATE, lastUpdate), rawText: '{"result":"0x"}' };
        throw new Error('unexpected method ' + method);
    });
    return { blockTs };
}
afterEach(() => vi.clearAllMocks());

it('three legs on three different safe heads read the lowest head and agree there', async () => {
    const { blockTs } = scriptLegs();
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal);
    const raw = JSON.parse(obs.rawBody);
    expect(raw.block_number).toBe('26569806');
    expect(raw.rpc_quorum).toBe(2);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    expect(obs.value.components).toContain('pinned block 26569806');
    expect(raw.block_pin.pinned_block).toBe('26569806');
    expect(raw.block_pin.pinned_block_timestamp).toBe(new Date(blockTs * 1000).toISOString());
    expect(raw.block_pin.legs.map((l: any) => l.head)).toEqual(['26569867', '26569806', '26569837']);
    // Graded text carries the pinned number only: the block timestamp is already
    // stated as the observation time, and the per-leg heads live in the evidence.
    expect(obs.value.components.endsWith('; pinned block 26569806')).toBe(true);
    expect(obs.value.components).not.toContain(blockTs.toString());
    expect(obs.value.components).not.toContain('26569867');
});

it('a leg that cannot report a head is lost and the pin is the lowest reporting head', async () => {
    scriptLegs({ headlessLegs: [1] });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal);
    const raw = JSON.parse(obs.rawBody);
    expect(raw.block_number).toBe('26569837');
    expect(raw.rpc_quorum).toBe(2);
    expect(raw.block_pin.legs[1].head).toBeNull();
    expect(String(raw.block_pin.legs[1].note)).toContain('safe head');
    expect(obs.value.components.endsWith('; pinned block 26569837')).toBe(true);
});

it('a third leg disagreeing at the pinned block does not block the two-leg quorum', async () => {
    scriptLegs({ oddReturnLegs: [1] });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal);
    const raw = JSON.parse(obs.rawBody);
    expect(raw.block_number).toBe('26569806');
    expect(raw.rpc_quorum).toBe(2);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    expect(raw.raw_rpc_evidence.map((r: any) => r.source_url)).toEqual(['https://rpc-a.example', 'https://rpc-c.example']);
});

it('fewer than two legs able to read the pinned block refuses without a value', async () => {
    scriptLegs({ failLegs: [0, 1] });
    await expect(aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal))
        .rejects.toThrow(/no two-leg pinned quorum/);
});
