import { afterEach, it, expect, vi } from 'vitest';
vi.mock('../src/core/evmRpc', async original => ({ ...await original<typeof import('../src/core/evmRpc')>(), rpcCall: vi.fn() }));
import { rpcCall } from '../src/core/evmRpc';
import { aaveYieldSource, liquidityRateRayToApyBps, type AaveReserveBinding, type AaveRpcLeg } from '../src/handlers/aaveYieldSource';

const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-23T00:00:00Z', commercialUse: true as const, redistribution: true as const };
const binding: AaveReserveBinding = { project: 'aave-v3', symbol: 'USDC', chain: 'ethereum', chainId: '1', underlying: '0x' + '11'.repeat(20), dataProvider: '0x' + '22'.repeat(20), registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' };
const legs: AaveRpcLeg[] = [
    { rpcUrl: 'https://leg-a.example', evidenceUrl: 'https://leg-a.example' },
    { rpcUrl: 'https://leg-b.example', evidenceUrl: 'https://leg-b.example' },
    { rpcUrl: 'https://leg-c.example', evidenceUrl: 'https://leg-c.example' },
];
function reserveReturn(rateRay: bigint, lastUpdate: number): string {
    const words = Array(12).fill(0n);
    words[5] = rateRay;
    words[11] = BigInt(lastUpdate);
    return '0x' + words.map(w => w.toString(16).padStart(64, '0')).join('');
}
const now = Math.floor(Date.now() / 1000);
const PIN_NUMBER = 99;
const PIN_HASH = '0x' + 'cd'.repeat(32);
const PIN_TS = now - 300;
const block = (n: number, hash: string, ts: number) => ({ number: '0x' + n.toString(16), hash, timestamp: '0x' + ts.toString(16) });
type LegScript = { head: number; headHash: string; rateRay?: bigint; fail?: boolean; delayMs?: number; rawOverride?: string; stallHeadMs?: number };
const RATE = 40000000000000000000000000n;
function script(scripts: Record<string, LegScript>, calls: { url: string; method: string; at: number }[] = []) {
    (rpcCall as any).mockImplementation(async (u: string, method: string, params: any[]) => {
        const s = scripts[u];
        if (!s) throw new Error('unexpected leg url');
        calls.push({ url: u, method, at: Date.now() });
        if (s.fail) throw new Error('leg rpc down');
        if (method === 'eth_chainId') return { result: '0x1', rawText: '{"result":"0x1"}' };
        if (method === 'eth_getBlockByNumber') {
            if (s.stallHeadMs) await new Promise(r => setTimeout(r, s.stallHeadMs));
            const tag = params[0];
            if (tag === 'safe') return { result: block(s.head, s.headHash, PIN_TS), rawText: '{"result":{}}' };
            return { result: block(PIN_NUMBER, PIN_HASH, PIN_TS), rawText: '{"result":{}}' };
        }
        if (method === 'eth_call') {
            if (s.delayMs) await new Promise(r => setTimeout(r, s.delayMs));
            return { result: s.rawOverride ?? reserveReturn(s.rateRay ?? RATE, PIN_TS - 60), rawText: '{"result":"0x"}' };
        }
        throw new Error('unexpected method ' + method);
    });
    return calls;
}
afterEach(() => vi.clearAllMocks());
const ask = { project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' };

it('three legs that agree give the same answer, with the pin at the lowest head and two reads in evidence', async () => {
    script({
        'https://leg-a.example': { head: 100, headHash: PIN_HASH },
        'https://leg-b.example': { head: 103, headHash: PIN_HASH },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH },
    });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    // the pin is the minimum head across the legs, not the first leg's head and not the highest
    expect(JSON.parse(obs.rawBody).block_number).toBe('99');
    expect(JSON.parse(obs.rawBody).rpc_quorum).toBe(2);
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.length).toBe(2);
});

it('a mismatch still falls through to the third leg: the two that agree are the ones used', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH, rateRay: RATE },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, rateRay: 50000000000000000000000000n },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, rateRay: RATE },
    });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    const evidence = JSON.parse(obs.rawBody).raw_rpc_evidence.map((e: any) => e.source_url).sort();
    expect(evidence).toEqual(['https://leg-a.example', 'https://leg-c.example']);
});

it('a leg that disagrees with the only other answer is not a quorum: three legs, three readings, refuse', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH, rateRay: RATE },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, rateRay: 50000000000000000000000000n },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, rateRay: 60000000000000000000000000n },
    });
    await expect(aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal)).rejects.toThrow('no two-leg pinned quorum');
});

it('one dead leg leaves the other two to form the quorum', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, fail: true },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH },
    });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.length).toBe(2);
});

it('two dead legs cannot make a quorum from one reading', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, fail: true },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, fail: true },
    });
    await expect(aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal)).rejects.toThrow('no two-leg pinned quorum');
});

it('the state reads overlap: a slow first leg no longer delays the others behind it', async () => {
    const calls = script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH, delayMs: 120 },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH },
    });
    await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    const aCall = calls.find(c => c.url === 'https://leg-a.example' && c.method === 'eth_call')!;
    const bCall = calls.find(c => c.url === 'https://leg-b.example' && c.method === 'eth_call')!;
    // the second leg's state read starts while the first leg's is still in flight
    expect(bCall.at).toBeLessThan(aCall.at + 120);
});

it('a stalled third leg does not delay an answer the other two already agree on', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, delayMs: 400 },
    });
    const t0 = Date.now();
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    // the answer does not wait for the leg that has not answered: waiting for every leg is what spent the budget
    expect(Date.now() - t0).toBeLessThan(300);
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.length).toBe(2);
});

it('a leg that disagrees with the first responder does not block a quorum from the other two (X, Y, Y)', async () => {
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH, rateRay: RATE },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, rateRay: 50000000000000000000000000n },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, rateRay: 50000000000000000000000000n },
    });
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe' }).read(ask, new AbortController().signal);
    // the two that agree decide, even though the first leg to answer disagrees with both of them
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(50000000000000000000000000n));
    const evidence = JSON.parse(obs.rawBody).raw_rpc_evidence.map((e: any) => e.source_url).sort();
    expect(evidence).toEqual(['https://leg-b.example', 'https://leg-c.example']);
});

it('a leg that stalls on head discovery costs nothing: it is lost and the other two form the pin and the quorum', async () => {
    const calls = script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, stallHeadMs: 3000 },
    });
    const t0 = Date.now();
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe', headDeadlineMs: 150 }).read(ask, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    expect(Date.now() - t0).toBeLessThan(600);
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.length).toBe(2);
    // the lost leg is named in the evidence with the note that lost it
    const legsInEvidence = JSON.parse(obs.rawBody).block_pin.legs;
    const stalled = legsInEvidence.find((l: any) => l.source_url === 'https://leg-c.example');
    expect(stalled.head).toBeNull();
    expect(String(stalled.note)).toContain('head deadline');
    // and its state read is never issued: the leg is out of this read, not read and discarded
    expect(calls.filter(c => c.url === 'https://leg-c.example' && c.method === 'eth_call').length).toBe(0);
});

it('two slow but working heads are waited for rather than dropped: the row main answers is still won', async () => {
    // the shape main wins at ~1603 ms: A and B slow to report a head, C fast but with a rate that cannot quorum alone
    script({
        'https://leg-a.example': { head: 99, headHash: PIN_HASH, stallHeadMs: 300 },
        'https://leg-b.example': { head: 99, headHash: PIN_HASH, stallHeadMs: 300 },
        'https://leg-c.example': { head: 99, headHash: PIN_HASH, rateRay: 50000000000000000000000000n },
    });
    const t0 = Date.now();
    const obs = await aaveYieldSource([binding], legs, approval, { blockTag: 'safe', headDeadlineMs: 100 }).read(ask, new AbortController().signal);
    // the deadline fired at 100 ms with one head in hand, so the phase kept waiting for the other two
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(RATE));
    const evidence = JSON.parse(obs.rawBody).raw_rpc_evidence.map((e: any) => e.source_url).sort();
    expect(evidence).toEqual(['https://leg-a.example', 'https://leg-b.example']);
});
