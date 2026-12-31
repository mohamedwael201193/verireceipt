import { afterEach, it, expect, vi } from 'vitest';
vi.mock('../src/core/evmRpc', async original => ({ ...await original<typeof import('../src/core/evmRpc')>(), rpcCall: vi.fn() }));
import { rpcCall } from '../src/core/evmRpc';
import { aaveYieldSource, liquidityRateRayToApyBps, type AaveRpcLeg } from '../src/handlers/aaveYieldSource';
import {
    SPARKLEND_ETHEREUM_RESERVES, YIELD_RESERVES, AAVE_V3_RESERVES,
    yieldRefusalGap, isBoundYieldQuery, resolveYieldChain,
} from '../src/handlers/financeWired';

const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-23T00:00:00Z', commercialUse: true as const, redistribution: true as const };
const legs: AaveRpcLeg[] = [{ rpcUrl: 'https://rpc-a.example', evidenceUrl: 'https://rpc-a.example' }, { rpcUrl: 'https://rpc-b.example', evidenceUrl: 'https://rpc-b.example' }];
const BLOCK_HASH = '0x' + 'ab'.repeat(32);
function reserveReturn(rateRay: bigint, lastUpdate: number): string {
    const words = Array(12).fill(0n);
    words[5] = rateRay;
    words[11] = BigInt(lastUpdate);
    return '0x' + words.map(w => w.toString(16).padStart(64, '0')).join('');
}
function scriptLeg(rateRay: bigint) {
    const now = Math.floor(Date.now() / 1000);
    const blockTs = now - 120;
    const lastUpdate = blockTs - 60;
    const block = { number: '0x10', hash: BLOCK_HASH, timestamp: '0x' + blockTs.toString(16) };
    (rpcCall as any).mockImplementation(async (u: string, method: string) => {
        if (!legs.some(l => l.rpcUrl === u)) throw new Error('unexpected leg url');
        if (method === 'eth_chainId') return { result: '0x1', rawText: '{"result":"0x1"}' };
        if (method === 'eth_getBlockByNumber') return { result: block, rawText: '{"result":{}}' };
        if (method === 'eth_call') return { result: reserveReturn(rateRay, lastUpdate), rawText: '{"result":"0x"}' };
        throw new Error('unexpected method ' + method);
    });
    return blockTs;
}
afterEach(() => vi.clearAllMocks());

it('every sparklend row carries the address-book provenance the four aave rows carry', () => {
    expect(SPARKLEND_ETHEREUM_RESERVES.map(b => `${b.project} ${b.symbol} ${b.chain}`)).toEqual([
        'sparklend USDC ethereum', 'sparklend USDT ethereum', 'sparklend DAI ethereum', 'sparklend WETH ethereum',
    ]);
    for (const b of SPARKLEND_ETHEREUM_RESERVES) {
        expect(b.chainId).toBe('1');
        expect(b.dataProvider).toBe('0xFc21d6d146E6086B8359705C8b28512a983db0cb');
        expect(b.registryUrl).toBe('https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol');
        expect(/^0x[0-9a-fA-F]{40}$/.test(b.underlying)).toBe(true);
        // the underlying is the same canonical token the aave binding for that symbol already carries
        const aave = AAVE_V3_RESERVES.find(a => a.symbol === b.symbol)!;
        expect(b.underlying.toLowerCase()).toBe(aave.underlying.toLowerCase());
    }
    expect(SPARKLEND_ETHEREUM_RESERVES.find(b => b.symbol === 'USDC')!.underlying).toBe('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
});

it('a sparklend reserve read answers a number at its pinned block with its components named', async () => {
    const binding = SPARKLEND_ETHEREUM_RESERVES.find(b => b.symbol === 'USDC')!;
    const rateRay = 40000000000000000000000000n;
    const blockTs = scriptLeg(rateRay);
    const src = aaveYieldSource([binding], legs, approval);
    const obs = await src.read({ project: 'sparklend', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(rateRay));
    expect(typeof obs.value.supplyApyBps).toBe('number');
    expect(obs.value.components).toContain('incentives');
    // the block the answer is pinned to is the block's own timestamp, not the wall clock
    expect(obs.observedAt).toBe(new Date(blockTs * 1000).toISOString());
    expect(obs.identity).toBe(JSON.stringify(['sparklend', 'usdc', 'ethereum']));
    // the quorum field is the number of legs that answered, not a literal: a single-leg read would report 1 here
    expect(JSON.parse(obs.rawBody).rpc_quorum).toBe(2);
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.length).toBe(2);
    expect(JSON.parse(obs.rawBody).raw_rpc_evidence.map((r: any) => r.source_url)).toEqual(legs.map(l => l.evidenceUrl));
});

it('a sparklend read with one leg down refuses instead of answering from a single source', async () => {
    const binding = SPARKLEND_ETHEREUM_RESERVES.find(b => b.symbol === 'USDC')!;
    const now = Math.floor(Date.now() / 1000);
    const blockTs = now - 120;
    const block = { number: '0x10', hash: BLOCK_HASH, timestamp: '0x' + blockTs.toString(16) };
    (rpcCall as any).mockImplementation(async (u: string, method: string) => {
        if (u === legs[1].rpcUrl) throw new Error('leg rpc down');
        if (method === 'eth_chainId') return { result: '0x1', rawText: '{"result":"0x1"}' };
        if (method === 'eth_getBlockByNumber') return { result: block, rawText: '{"result":{}}' };
        if (method === 'eth_call') return { result: reserveReturn(40000000000000000000000000n, blockTs - 60), rawText: '{"result":"0x"}' };
        throw new Error('unexpected method ' + method);
    });
    const src = aaveYieldSource([binding], legs, approval);
    await expect(src.read({ project: 'sparklend', symbol: 'USDC', chain: 'ethereum' }, new AbortController().signal)).rejects.toThrow('no two-leg pinned quorum');
});

it('the aave-v3 binding is unmoved: the same stub still answers USDT on ethereum', async () => {
    const binding = AAVE_V3_RESERVES.find(b => b.symbol === 'USDT')!;
    const rateRay = 38000000000000000000000000n;
    scriptLeg(rateRay);
    const src = aaveYieldSource([binding], legs, approval);
    const obs = await src.read({ project: 'aave-v3', symbol: 'USDT', chain: 'ethereum' }, new AbortController().signal);
    expect(obs.value.supplyApyBps).toBe(liquidityRateRayToApyBps(rateRay));
    expect(obs.identity).toBe(JSON.stringify(['aave-v3', 'usdt', 'ethereum']));
});

it('the wired list carries both protocols and answers a chainless sparklend ask on ethereum', () => {
    // the shape that fails if sparklend rows are dropped from the wired list: no chain, no reading, no health attribution
    expect(YIELD_RESERVES.filter(b => b.project === 'sparklend').length).toBe(4);
    expect(YIELD_RESERVES.filter(b => b.project === 'aave-v3').length).toBe(4);
    expect(resolveYieldChain(YIELD_RESERVES, 'sparklend', 'USDC')).toEqual({ chain: 'ethereum' });
    expect(resolveYieldChain(YIELD_RESERVES, 'aave-v3', 'USDT')).toEqual({ chain: 'ethereum' });
    expect(isBoundYieldQuery({ project: 'sparklend', symbol: 'USDC', chain: 'ethereum' })).toBe(true);
    expect(isBoundYieldQuery({ project: 'sparklend', symbol: 'USDC', chain: 'arbitrum' })).toBe(false);
});

it('a pair we cannot read names the missing part instead of listing what we hold', () => {
    expect(yieldRefusalGap(YIELD_RESERVES, 'compound', 'USDC', 'ethereum')).toEqual({
        missing: 'protocol',
        reason: 'the missing part is the protocol: no reviewed reading covers compound, and the reviewed protocols are aave-v3, sparklend',
    });
    expect(yieldRefusalGap(YIELD_RESERVES, 'sparklend', 'USDC', 'arbitrum')).toEqual({
        missing: 'chain',
        reason: 'the missing part is the chain: sparklend is reviewed on ethereum and not on arbitrum',
    });
    expect(yieldRefusalGap(YIELD_RESERVES, 'sparklend', 'WBTC', 'ethereum')).toEqual({
        missing: 'symbol',
        reason: 'the missing part is the asset: sparklend on ethereum has no reviewed WBTC reading, and the reviewed assets there are USDC, USDT, DAI, WETH',
    });
    expect(yieldRefusalGap(YIELD_RESERVES, 'aave-v3', 'WBTC', 'ethereum').missing).toBe('symbol');
    expect(yieldRefusalGap(YIELD_RESERVES, 'marinade', 'MSOL', null).missing).toBe('protocol');
});
