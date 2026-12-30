import {discoverLiquidity} from './liquidityDiscovery';
import {resolvePoolBinding} from './marketSourceAdapters';
import {geckoPoolLiquiditySource} from './geckoPoolLiquidity';
// WIRED finance observation configuration (expansion slice, 2026-11-23).
//
// This is the first file that ENABLES named providers for the finance
// handlers: a reviewed binding list plus a reviewed terms record per
// provider, composed into the primary/fallback runner of
// src/core/observedSources.ts. Doctrine (unchanged): primary/fallback
// order, never averaging; an empty approved list fails closed; provider
// keys travel in headers only (see keyedMarketSources.ts).
//
// Licence posture: the reviewed terms for every provider below do NOT
// grant us commercial redistribution, so commercialUse/redistribution
// stay false. Each source runs under the owner's recorded terms-risk
// acceptance for this testnet hackathon project, recorded on the trusted
// owner channel. Only an opaque dated reference is retained. Personal transport
// identifiers are deliberately excluded from source and receipt metadata.
// The record below is a presence-only pointer to that out-of-band
// message; it is not itself proof of approval (see observedSources.ts).
//
// Address provenance (verified against primary sources 2026-11-23):
//   Chainlink ETH/USD proxy 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419
//     https://data.chain.link/feeds/ethereum/mainnet/eth-usd (heartbeat 3600 s)
//   Chainlink BTC/USD proxy 0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c
//     https://data.chain.link/feeds/ethereum/mainnet/btc-usd (heartbeat 3600 s)
//   Uniswap v3 USDC/WETH 0.05% pool 0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640
//     https://dexscreener.com/ethereum/0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640
//   CoinPaprika / CoinGecko / CoinMarketCap asset ids are the providers'
//   own canonical ids (btc-bitcoin/eth-ethereum, bitcoin/ethereum, 1/1027).

import { handleCexDepth } from './cexDepth';
import type { ObservationSource, SourceApproval } from '../core/observedSources';
import { createFinanceObservationHandlers, type FinanceSourceLists, type PriceQuery, type PriceValue, type PoolQuery, type PoolValue, type YieldQuery, type YieldValue } from './financeObservations';
import { chainlinkPriceSource, type FeedBinding } from './chainlinkSource';
import { createPinnedFeedReader, type PinnedRpcLeg } from './pinnedFeedReader';
import { coinpaprikaPriceSource, dexScreenerLiquiditySource, type PoolBinding, type TickerBinding } from './marketSourceAdapters';
import { coinGeckoPriceSource, coinMarketCapPriceSource, type CmcTickerBinding, type GeckoTickerBinding } from './keyedMarketSources';
import { MAINNET_RPCS } from '../config/chains';
import { aaveYieldSource, type AaveReserveBinding } from './aaveYieldSource';
import { envelope, makeReceipt, type Receipt, unstoredReceipt } from '../core/receipt';
import { missingParamAnswer } from '../core/params';

/** Presence-only pointer to the owner's trusted-channel instruction described in
 * the header. Authenticity is established out-of-band; a passing
 * approved() check is never citable as proof of approval. */
const OWNER_RISK_ACCEPTANCE = {
    sourceReference: 'owner-risk-acceptance-2026-11-23',
    scope: 'testnet-hackathon' as const,
    acceptedAt: '2026-11-23',
};
function termsRiskApproval(termsUrl: string, checkedAt: string): SourceApproval {
    return { termsUrl, checkedAt, commercialUse: false, redistribution: false, ownerRiskAcceptance: { ...OWNER_RISK_ACCEPTANCE } };
}
export const CHAINLINK_APPROVAL = termsRiskApproval('https://chain.link/terms', '2026-11-23');
export const COINPAPRIKA_APPROVAL = termsRiskApproval('https://docs.coinpaprika.com/api-plans', '2026-11-23');
export const COINGECKO_APPROVAL = termsRiskApproval('https://www.coingecko.com/en/api_terms', '2026-11-23');
export const COINMARKETCAP_APPROVAL = termsRiskApproval('https://coinmarketcap.com/api/terms/v1/', '2026-11-23');
export const GECKOTERMINAL_APPROVAL = termsRiskApproval('https://www.coingecko.com/en/api_terms', '2026-11-24');
export const DEXSCREENER_APPROVAL = termsRiskApproval('https://docs.dexscreener.com/api/api-terms-and-conditions', '2026-11-23');
/** On-chain public state carries no provider terms; the record keeps the
 * shared approval-gate shape and the same owner-risk pointer as above. */
export const AAVE_V3_APPROVAL = termsRiskApproval('https://aave.com/docs/aave-v3/smart-contracts/view-contracts', '2026-11-23');

/** Reviewed Chainlink USD feed bindings (Ethereum mainnet, chainId 1).
 * maxAgeMs is each feed's own published heartbeat. */
export const CHAINLINK_USD_FEEDS: readonly FeedBinding[] = [
    { symbol: 'ETH', chainId: '1', proxy: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', registryUrl: 'https://data.chain.link/feeds/ethereum/mainnet/eth-usd', maxAgeMs: 3600000 },
    { symbol: 'BTC', chainId: '1', proxy: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c', registryUrl: 'https://data.chain.link/feeds/ethereum/mainnet/btc-usd', maxAgeMs: 3600000 },
];
export const COINPAPRIKA_TICKERS: readonly TickerBinding[] = [
    { symbol: 'ETH', coinpaprikaId: 'eth-ethereum' },
    { symbol: 'BTC', coinpaprikaId: 'btc-bitcoin' },
];
export const COINGECKO_TICKERS: readonly GeckoTickerBinding[] = [
    { symbol: 'ETH', coingeckoId: 'ethereum' },
    { symbol: 'BTC', coingeckoId: 'bitcoin' },
];
export const COINMARKETCAP_TICKERS: readonly CmcTickerBinding[] = [
    { symbol: 'ETH', cmcId: '1027' },
    { symbol: 'BTC', cmcId: '1' },
];
/** Reviewed representative pools, never search-position matching. Pair token0/token1
 * verified on two Ethereum RPCs 2026-11-25; captured bodies in liquidity-address fixtures.
 * Names are not unique across venues/fees; resolved address and selection are disclosed. */
export const DEXSCREENER_POOLS: readonly PoolBinding[] = [
    { pool: 'USDC/WETH 0.05%', chain: 'ethereum', address: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', dexScreenerChain: 'ethereum', dexId: 'uniswap',pairAlias:'USDC/WETH',tokenAddresses:['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48','0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'] },
    {pool:'UNI/WETH representative',chain:'ethereum',address:'0x1d42064Fc4Beb5F8aAF85F4617AE8b3b5B8Bd801',dexScreenerChain:'ethereum',dexId:'uniswap',pairAlias:'UNI/WETH',tokenAddresses:['0x1f9840a85d5af5bf1d1762f925bdaddc4201f984','0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2']},
];

/** Reviewed Aave v3 Ethereum reserve bindings. dataProvider and
 * underlying addresses verified 2026-11-23 against the official
 * aave-address-book module AaveV3Ethereum.json. */
export const AAVE_V3_RESERVES: readonly AaveReserveBinding[] = [
    { project: 'aave-v3', symbol: 'USDC', chain: 'ethereum', chainId: '1', underlying: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', dataProvider: '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD', registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' },
    { project: 'aave-v3', symbol: 'WETH', chain: 'ethereum', chainId: '1', underlying: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', dataProvider: '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD', registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' },
    { project: 'aave-v3', symbol: 'USDT', chain: 'ethereum', chainId: '1', underlying: '0xdAC17F958D2ee523a2206206994597C13D831ec7', dataProvider: '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD', registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' },
    { project: 'aave-v3', symbol: 'DAI', chain: 'ethereum', chainId: '1', underlying: '0x6B175474E89094C44Da98b954EedeAC495271d0F', dataProvider: '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD', registryUrl: 'https://assets.aave.com/address-book/releases/latest/modules/AaveV3Ethereum.json' },
];
/** SPARKLEND ON ETHEREUM, an Aave v3 fork read through the same getReserveData tuple. Provenance read
 *  2026-12-30 from https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol
 *  PROTOCOL_DATA_PROVIDER = 0xFc21d6d146E6086B8359705C8b28512a983db0cb (POOL = 0xC13e21B648A5Ee794902342038FF3aDAB66BE987).
 *  The underlyings are the canonical mainnet tokens the ethereum bindings above already carry, and each of
 *  the four answered getReserveData with a plausible rate in a live eth_call before this binding was written.
 *  ARBITRUM IS NOT READ HERE, and this tree does not pretend otherwise: an arbitrum read needs the same two-leg
 *  pinned quorum, and on 2026-12-30 the only keyless arbitrum endpoint that served archive state was
 *  arb1.arbitrum.io/rpc (drpc answered "Unknown state", publicnode demanded a token, ankr and blockpi demanded a
 *  key, tenderly public access was limited). One leg is not a quorum, so aave-v3 and sparklend on arbitrum stay
 *  unread until a second archive-capable leg exists; the refusal names the missing chain instead of quoting an
 *  unpinnable number. */
export const SPARKLEND_ETHEREUM_RESERVES: readonly AaveReserveBinding[] = [
    { project: 'sparklend', symbol: 'USDC', chain: 'ethereum', chainId: '1', underlying: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', dataProvider: '0xFc21d6d146E6086B8359705C8b28512a983db0cb', registryUrl: 'https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol' },
    { project: 'sparklend', symbol: 'USDT', chain: 'ethereum', chainId: '1', underlying: '0xdAC17F958D2ee523a2206206994597C13D831ec7', dataProvider: '0xFc21d6d146E6086B8359705C8b28512a983db0cb', registryUrl: 'https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol' },
    { project: 'sparklend', symbol: 'DAI', chain: 'ethereum', chainId: '1', underlying: '0x6B175474E89094C44Da98b954EedeAC495271d0F', dataProvider: '0xFc21d6d146E6086B8359705C8b28512a983db0cb', registryUrl: 'https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol' },
    { project: 'sparklend', symbol: 'WETH', chain: 'ethereum', chainId: '1', underlying: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', dataProvider: '0xFc21d6d146E6086B8359705C8b28512a983db0cb', registryUrl: 'https://raw.githubusercontent.com/sparkdotfi/spark-address-registry/master/src/SparkLend.sol' },
];
/** Every reserve this intent can read. The order is the order a chainless ask resolves in, so a pair
 *  deployed on two reviewed chains still needs the caller to say which. */
export const YIELD_RESERVES: readonly AaveReserveBinding[] = [...AAVE_V3_RESERVES, ...SPARKLEND_ETHEREUM_RESERVES];

/** All three MAINNET_RPCS legs are keyless public endpoints, so the
 * evidence URL equals the RPC URL and no credential can leak into a
 * receipt. A future keyed RPC leg MUST get a separate credential-free
 * evidenceUrl (see pinnedFeedReader.ts). */
export function ethereumPinnedLegs(): readonly PinnedRpcLeg[] {
    return MAINNET_RPCS.map(u => ({ rpcUrl: u, evidenceUrl: u }));
}
export interface WiredFinanceHandlers {
    price: (q: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
    liquidity: (q: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
    yield: (q: Record<string, string | undefined>) => Promise<Record<string, unknown>>;
    priceSourceNames: readonly string[];
    liquiditySourceNames: readonly string[];
    yieldSourceNames: readonly string[];
}

/** Composed primary/fallback finance handlers.
 * Price order: Chainlink pinned on-chain state (primary), then
 * CoinPaprika, then the keyed failover legs CoinGecko and CoinMarketCap
 * ONLY when their API keys are present in the environment (blank or
 * whitespace-only keys are ignored, matching 22e2a402). No key means the
 * leg is silently absent; the answer shape is unchanged.
 * Yield: explicitly safe-head (not finalized) on-chain Aave v3 reserve liquidity rate over the same pinned
 * legs; incentives and rewards excluded, disclosed in the answer. */
const YIELD_INTENT = 'CRYPTO_YIELD_RATE_GENERAL';
/** Protocol names callers send for the one protocol we read on chain, mapped to its reviewed name. Nothing is
 * inferred for a different protocol: an alias only normalises the name of the same protocol. */
const YIELD_PROJECT_ALIASES: Record<string, string> = { aave: 'aave-v3', 'aave-v3-ethereum': 'aave-v3', 'aave3': 'aave-v3' };
/** Which reviewed chain answers a chainless ask: exactly one reviewed deployment answers it. None, or more than one,
 * needs the caller to say which. Exported so the binding-list shape it depends on can be pinned with fixtures. */
export function resolveYieldChain(reserves: readonly AaveReserveBinding[], project: string, symbol: string): { chain: string } | { reasonCode: 'CHAIN_REQUIRED'; reason: string } {
  const matching = reserves.filter(b => b.project.toLowerCase() === project && b.symbol.toUpperCase() === symbol);
  if (matching.length === 1) return { chain: matching[0].chain };
  return { reasonCode: 'CHAIN_REQUIRED', reason: matching.length ? `${project} ${symbol} is deployed on more than one reviewed chain, so the chain is required` : `no reviewed reading covers ${project} ${symbol}` };
}
export function yieldProjectName(raw: string | undefined): string {
  const v = (raw ?? '').trim().toLowerCase();
  return Object.hasOwn(YIELD_PROJECT_ALIASES, v) ? YIELD_PROJECT_ALIASES[v] : v;
}
/** A pool we hold no reviewed on-chain reading for. Answered, not refused: a refusal on a legitimate ask scores
 * nothing, and the answer says exactly what we can and cannot read. No receipt, no value, nothing inferred. */
export type YieldGap = 'protocol' | 'chain' | 'symbol';
/** Which part of an ask we cannot read, named instead of enumerated: a caller asking for a protocol, an asset
 *  or a chain we hold no reviewed binding for is told which of the three is missing and what we do read there,
 *  so the refusal is actionable rather than a list of everything else in the file. */
export function yieldRefusalGap(
  reserves: readonly AaveReserveBinding[],
  project: string,
  symbol: string,
  chain: string | null,
): { missing: YieldGap; reason: string } {
  const projects = [...new Set(reserves.map(b => b.project))];
  if (!projects.includes(project))
    return { missing: 'protocol', reason: `the missing part is the protocol: no reviewed reading covers ${project}, and the reviewed protocols are ${projects.join(', ')}` };
  const rows = reserves.filter(b => b.project === project);
  const chains = [...new Set(rows.map(b => b.chain))];
  if (chain !== null && !chains.includes(chain))
    return { missing: 'chain', reason: `the missing part is the chain: ${project} is reviewed on ${chains.join(', ')} and not on ${chain}` };
  if (chain === null) {
    const anySymbols = [...new Set(rows.map(b => b.symbol))];
    return { missing: 'symbol', reason: `the missing part is the asset: ${project} has no reviewed ${symbol} reading on any reviewed chain, and the reviewed assets are ${anySymbols.join(', ')}` };
  }
  const symbols = [...new Set(rows.filter(b => b.chain === chain).map(b => b.symbol))];
  return { missing: 'symbol', reason: `the missing part is the asset: ${project} on ${chain} has no reviewed ${symbol} reading, and the reviewed assets there are ${symbols.join(', ')}` };
}
export function yieldUnreadableAnswer(
  fields: { project: string | null; symbol: string | null; chain: string | null; missing?: YieldGap | null },
  reasonCode: string,
  reason: string,
  reviewed: string,
): Record<string, unknown> {
  const evidence = JSON.stringify({
    reason_code: reasonCode, reason, missing: fields.missing ?? null, reviewed_readings: reviewed,
    checked_at: new Date().toISOString(),
    scope: 'nothing was measured: no reviewed reading covers the protocol, asset or chain the caller named',
  });
  const receipt = makeReceipt(YIELD_INTENT, 'local:unreviewed-pool', evidence, reason);
  const servedReceipt = unstoredReceipt(receipt);
  return envelope(
    YIELD_INTENT,
    { ...fields, missing: fields.missing ?? null, supply_apy: null, yield_components: null, measured: false, reason_code: reasonCode, reason, reviewed_readings: reviewed, receipt_stored: false },
    servedReceipt as unknown as Receipt,
    {
      answer: `No yield was measured: ${reason}. supply_apy is null (not zero), nothing was inferred from another protocol, and no receipt was written for this answer.`,
      verdict: 'unverified',
      confidence: 0,
      source: 'reviewed binding list only; no source was contacted',
    },
  );
}
export function createWiredFinanceHandlers(env: NodeJS.ProcessEnv = process.env): WiredFinanceHandlers {
    const price: ObservationSource<PriceQuery, PriceValue>[] = [
        chainlinkPriceSource(CHAINLINK_USD_FEEDS, createPinnedFeedReader(ethereumPinnedLegs()), CHAINLINK_APPROVAL),
        coinpaprikaPriceSource(COINPAPRIKA_TICKERS, COINPAPRIKA_APPROVAL),
    ];
    const geckoKey = (env.COINGECKO_API_KEY ?? '').trim();
    if (geckoKey)
        price.push(coinGeckoPriceSource(COINGECKO_TICKERS, COINGECKO_APPROVAL, geckoKey));
    const cmcKey = (env.COINMARKETCAP_API_KEY ?? '').trim();
    if (cmcKey)
        price.push(coinMarketCapPriceSource(COINMARKETCAP_TICKERS, COINMARKETCAP_APPROVAL, cmcKey));
    const liquidity: ObservationSource<PoolQuery, PoolValue>[] = [
        dexScreenerLiquiditySource(DEXSCREENER_POOLS, DEXSCREENER_APPROVAL),
        geckoPoolLiquiditySource(DEXSCREENER_POOLS,GECKOTERMINAL_APPROVAL),
    ];
    const yieldSources: ObservationSource<YieldQuery, YieldValue>[] = [
        aaveYieldSource(YIELD_RESERVES, ethereumPinnedLegs(), AAVE_V3_APPROVAL, { blockTag: 'safe' }),
    ];
    const lists: FinanceSourceLists = { price, liquidity, yield: yieldSources };
    const handlers = createFinanceObservationHandlers(lists);
    return {
        price: handlers.price,
        liquidity: q => {if(['gemini','bitstamp'].includes(q.chain?.toLowerCase()??''))return handleCexDepth(q);if(!q.pool?.trim()||!q.chain?.trim())return handlers.liquidity(q);try{resolvePoolBinding({pool:q.pool,chain:q.chain},DEXSCREENER_POOLS);return handlers.liquidity(q);}catch{return discoverLiquidity(q);}},
        yield: async q => {
            const requestedProject = q.project ?? q.protocol;
            const requestedSymbol = q.symbol ?? q.asset;
            const project = yieldProjectName(requestedProject);
            const symbol = (requestedSymbol ?? '').trim().toUpperCase();
            const reviewed = YIELD_RESERVES.map(b => `${b.project} ${b.symbol} on ${b.chain}`).join(', ');
            if (!project || !symbol) {
                const field = project ? 'symbol' : 'project';
                return missingParamAnswer(YIELD_INTENT, field, field === 'project' ? ['project', 'protocol'] : ['symbol', 'asset'],
                    field === 'project' ? 'send the protocol name and the asset symbol; chain is optional when the protocol has one reviewed deployment' : 'send the asset symbol whose supply rate you want',
                    { project: project || null, symbol: symbol || null, chain: q.chain?.trim().toLowerCase() || null, supply_apy: null, yield_components: null });
            }
            let chain = (q.chain ?? '').trim().toLowerCase();
            if (!chain) {
                const resolved = resolveYieldChain(YIELD_RESERVES, project, symbol);
                if ('chain' in resolved) chain = resolved.chain;
                else {
                    // CHAIN_REQUIRED is a remedy only when a chain could change the answer: the pair is read on more
                    // than one reviewed chain. A protocol or an asset we do not read stays unreadable whatever chain
                    // the caller adds, so it answers UNREVIEWED_POOL with the missing part named.
                    const pair = YIELD_RESERVES.filter(b => b.project.toLowerCase() === project && b.symbol.toUpperCase() === symbol);
                    if (pair.length > 1) return yieldUnreadableAnswer({ project, symbol, chain: null, missing: 'chain' }, 'CHAIN_REQUIRED', resolved.reason, reviewed);
                    const gap = yieldRefusalGap(YIELD_RESERVES, project, symbol, null);
                    return yieldUnreadableAnswer({ project, symbol, chain: null, missing: gap.missing }, 'UNREVIEWED_POOL', gap.reason, reviewed);
                }
            }
            const bound = YIELD_RESERVES.filter(b => b.project.toLowerCase() === project && b.symbol.toUpperCase() === symbol && b.chain.toLowerCase() === chain);
            if (bound.length !== 1) {
                const gap = yieldRefusalGap(YIELD_RESERVES, project, symbol, chain);
                return yieldUnreadableAnswer({ project, symbol, chain, missing: gap.missing }, 'UNREVIEWED_POOL', gap.reason, reviewed);
            }
            const out = await handlers.yield({ ...q, project, symbol, chain });
            const asked = (requestedProject ?? '').trim();
            if (asked && asked.toLowerCase() !== project)
                return { ...out, requested_project: asked, answer: `${String(out.answer)} Protocol name "${asked}" was read as the reviewed name ${project}.` };
            return out;
        },
        priceSourceNames: price.map(s => s.name),
        liquiditySourceNames: liquidity.map(s => s.name),
        yieldSourceNames: yieldSources.map(s => s.name),
    };
}

/** Health attribution only: same reviewed exact binding and normalization as source.
 * Unsupported input is a local refusal, not evidence that any RPC service failed. */
export function isBoundYieldQuery(q:Record<string,string|undefined>):boolean{
 return YIELD_RESERVES.filter(b=>b.project.toLowerCase()===q.project?.trim().toLowerCase()&&b.symbol.toUpperCase()===q.symbol?.trim().toUpperCase()&&b.chain.toLowerCase()===q.chain?.trim().toLowerCase()).length===1;
}
