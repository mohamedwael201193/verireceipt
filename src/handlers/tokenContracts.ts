import issuerTokens from '../data/supplyIssuerTokens.json';
// Shared token contract registry + ERC-20 helpers for the wallet-balance
// and token-supply handlers (intent expansion, 2026-11-22).
//
// TOKEN_CONTRACTS is a CURATED map of well-known token contracts, keyed
// by chain then UPPERCASE symbol. Every entry was verified live on-chain
// 2026-11-22 by calling decimals() (0x313ce567) AND symbol() (0x95d89b41)
// at the "finalized" block tag on one of the chain's CHAIN_RPCS legs and
// checking the returned symbol matches the key (script output in the
// commit message / PR notes): e.g. ethereum USDC dec=6 symbol 'USDC',
// ethereum WBTC dec=8, base USDC dec=6, arbitrum USDT dec=6
// (on-chain symbol 'USD₮0' at the canonical USDT address), polygon
// WPOL dec=18. Base USDbC was tried and returned NO decimals at
// finalized, so it is NOT in the map.
//
// A symbol that is not in the map is REFUSED (422 UNSUPPORTED_TOKEN) —
// the handlers never guess a contract address. Callers may always pass
// a raw 0x contract address instead, which needs no registry entry.

import { badRequest } from "../core/errors";

/** balanceOf(address) — ERC-20 selector. */
export const SELECTOR_BALANCE_OF = "0x70a08231";
/** totalSupply() — ERC-20 selector. */
export const SELECTOR_TOTAL_SUPPLY = "0x18160ddd";
/** decimals() — ERC-20 selector. */
export const SELECTOR_DECIMALS = "0x313ce567";
/** symbol() — ERC-20 selector. */
export const SELECTOR_SYMBOL = "0x95d89b41";

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Native coin symbol per chain (polygon's native coin is POL since the
 * 2024 MATIC→POL migration). */
export const NATIVE_SYMBOL: Record<string, string> = {
  ethereum: "ETH",
  sepolia: "ETH",
  "base-sepolia": "ETH",
  base: "ETH",
  arbitrum: "ETH",
  optimism: "ETH",
  polygon: "POL",
  gnosis: "xDAI",
};

/** Verified token contracts per chain, keyed by UPPERCASE symbol. */
export const TOKEN_CONTRACTS: Record<string, Record<string, string>> = {
  ethereum: {
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    DAI: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    WBTC: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    UNI: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984",
    LINK: "0x514910771AF9Ca656af840dff83E8264EcF986CA",
    SHIB: "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE",
    PEPE: "0x6982508145454Ce325dDbE47a25d4ec3d2311933",
    // T2 (verified live on-chain 2026-11-23 via decimals() + symbol()
    // at finalized): 21 more majors. stETH/wstETH/rETH keep the
    // UPPERCASE registry key; the on-chain symbol case ('stETH') is
    // returned in the evidence like USDT/'USD₮0'. MKR was verified
    // (bytes32 symbol 'MKR') but is EXCLUDED: the handlers read
    // ABI-string symbols only and bytes32 would fail every leg.
    STETH: "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
    WSTETH: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    RETH: "0xae78736Cd615f374D3085123A210448E74Fc6393",
    AAVE: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9",
    CRV: "0xD533a949740bb3306d119CC777fa900bA034cd52",
    LDO: "0x5A98FcBEA516Cf06857215779Fd812CA3beF1B32",
    COMP: "0xc00e94Cb662C3520282E6f5717214004A7f26888",
    SNX: "0xC011a73ee8576Fb46F5E1c5751cA3B9Fe0af2a6F",
    GRT: "0xc944E90C64B2c07662A292be6244BDf05Cda44a7",
    ENS: "0xC18360217D8F7Ab5e7c516566761Ea12Ce7F9D72",
    APE: "0x4d224452801ACEd8B2F0aebE155379bb5D594381",
    SAND: "0x3845badAde8e6dFF049820680d1F14bD3903a5d0",
    MANA: "0x0F5D2fB29fb7d3CFeE444a200298f468908cC942",
    FRAX: "0x853d955aCEf822Db058eb8505911ED77F175b99e",
    BAT: "0x0D8775F648430679A709E98d2b0Cb6250d2887EF",
    ZRX: "0xE41d2489571d322189246DaFA5ebDe1F4699F498",
    BNB: "0xB8c77482e45F1F44dE1745F52C74426C631bDD52",
    CRO: "0xA0b73E1Ff0B80914AB6fe0444E65848C4C34450b",
    USDP: "0x8E870D67F660D95d5be530380D0eC0bd388289E1",
    PYUSD: "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8",
    ONDO: "0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3",
    // T3 (verified live via decimals() + symbol() at finalized, 2026-11-28,
    // all 18 decimals). RENDER's on-chain symbol is 'RNDR' (RNDR is an alias of
    // the RENDER key, see TOKEN_SYMBOL_ALIASES). USDE ('USDe') and ENA are
    // already registered by the issuer-published list below. MKR stays
    // excluded (bytes32 symbol).
    SUSHI: "0x6B3595068778DD592e39A122f4f5a5cF09C90fE2",
    "1INCH": "0x111111111117dC0aa78b770fA6A738034120C302",
    YFI: "0x0bc529c00C6401aEF6D220BE8C6Ea1667F6Ad93e",
    BAL: "0xba100000625a3754423978a60c9317c58a424e3D",
    CVX: "0x4e3FBD56CD56c3e72c1403e103b45Db9da5B9D2B",
    GNO: "0x6810e776880C02933D47DB1b9fc05908e5386b96",
    DYDX: "0x92D6C1e31e14520e676a687F0a93788B716BEff5",
    TUSD: "0x0000000000085d4780B73119b644AE5ecd22b376",
    POL: "0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6",
    PAXG: "0x45804880De22913dAFE09f4980848ECE6EcbAf78",
    RENDER: "0x6De037ef9aD2725EB40118Bb1702EBb27e4Aeb24",
    IMX: "0xF57e7e7C23978C3cAEC3C3548E3D615c346e79fF",
    FET: "0xaea46A60368A7bD060eec7DF8CBa43b7EF41Ad85",
    LRC: "0xBBbbCA6A901c926F240b89EacB641d8Aec7AEafD",
    AXS: "0xBB0E17EF65F82Ab018d8EDd776e8DD940327B28b",
    CHZ: "0x3506424F91fD33084466F402d5D97f05F8e3b4AF",
    // Verified live 2026-11-28 on three ethereum legs at finalized: symbol() 'WLD',
    // decimals() 18, totalSupply() 10,000,000,000 whole tokens. Canonical home chain.
    WLD: "0x163f8C2467924be0ae7B5347228CABF260318753",
  },
  base: {
    USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    WETH: "0x4200000000000000000000000000000000000006",
    DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
  },
  arbitrum: {
    USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    "USDC.E": "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
    USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
    WBTC: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f",
    ARB: "0x912CE59144191C1204E64559FE8253a0e49E6548",
    LINK: "0xf97f4df75117a78c1A5a0DBb814Af92458539FB4",
  },
  optimism: {
    USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    "USDC.E": "0x7F5c764cBc14f9669B88837ca1490cCa17c31607",
    USDT: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
    WETH: "0x4200000000000000000000000000000000000006",
    DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
    WBTC: "0x68f180fcCe6836688e9084f035309E29Bf0A2095",
    OP: "0x4200000000000000000000000000000000000042",
    LINK: "0x350a791Bfc2C21F9Ed5d10980Dad2e2638ffa7f6",
    // Verified live 2026-11-28 on three optimism legs at finalized (decimals() 18,
    // symbol() 'WLD', totalSupply() agreed). Not the home chain: the ethereum entry is
    // (canonicalHomeChain picks ethereum first); this one answers an explicit optimism ask.
    WLD: "0xdC6fF44d5d932Cbd77B52E5612Ba0529DC6226F1",
  },
  polygon: {
    USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    "USDC.E": "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    WETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
    DAI: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
    WBTC: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6",
    WPOL: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    LINK: "0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39",
  },
  // Gnosis Chain (wallet balance only). decimals() and symbol() verified by eth_call at block 0x2f4b3e0 on 2026-12-03.
  gnosis: {
    WXDAI: "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d",
    USDC: "0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83",
    USDT: "0x4ECaBa5870353805a9F068101A40E0f32ed605C6",
    WETH: "0x6A023CCd1ff6F2045C3309768eAd9E68F978f6e1",
    GNO: "0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb",
  },
  sepolia: {
    USDC: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    WETH: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    LINK: "0x779877A7B0D9E8603169DdbD7836e478b4624789",
  },
};

// Issuer-published additions, captured26Nov2026. Public source URLs live with each address.
for(const token of issuerTokens){TOKEN_CONTRACTS[token.chain]??={};if(!TOKEN_CONTRACTS[token.chain][token.symbol])TOKEN_CONTRACTS[token.chain][token.symbol]=token.address;}

/**
 * True when `symbol` names the chain's native coin. "ETH" is native on
 * every supported chain except polygon; "POL" (and the pre-migration
 * alias "MATIC") are native on polygon.
 */
export function isNativeSymbol(chain: string, symbol: string): boolean {
  const s = symbol.trim().toUpperCase();
  if (chain === "polygon") return s === "POL" || s === "MATIC";
  if (chain === "bsc") return s === "BNB";
  if (chain === "gnosis") return s === "XDAI";
  return s === "ETH";
}

/** Alternate tickers that resolve to an existing registry key. */
export const TOKEN_SYMBOL_ALIASES: Record<string, string> = { RNDR: "RENDER" };

function registryKey(symbol: string): string {
  const sym = symbol.trim().toUpperCase();
  return Object.hasOwn(TOKEN_SYMBOL_ALIASES, sym) ? TOKEN_SYMBOL_ALIASES[sym] : sym;
}

/** Look up a symbol's contract on a chain; undefined when unknown. */
export function tokenContractFor(chain: string, symbol: string): string | undefined {
  return TOKEN_CONTRACTS[chain]?.[registryKey(symbol)];
}

/**
 * Parse a complete display label plus one explicit contract address.
 * The address governs; a known symbol cannot contradict its verified
 * chain-specific contract. No substring mining or symbol fallback.
 */
export function labeledTokenContract(
  chain: string,
  token: string,
): { contract: string; requestedSymbol: string | null } | undefined {
  const match = token.trim().match(/^([^()]+?)\s*\(\s*(0x[0-9a-fA-F]{40})\s*\)$/);
  if (!match) return undefined;
  const label = match[1].trim();
  const address = match[2];
  const known = tokenContractFor(chain, label);
  if (isNativeSymbol(chain, label) || (known && known.toLowerCase() !== address.toLowerCase())) {
    throw badRequest(
      "TOKEN_CONTRACT_MISMATCH",
      `token label '${label}' contradicts explicit contract ${address} on ${chain}`,
    );
  }
  return { contract: address, requestedSymbol: known ? label.toUpperCase() : null };
}

/**
 * Convert a base-unit integer to whole units with at most 6 decimals,
 * truncated (deterministic; the intent comparators score within a
 * tolerance, so truncation at the 7th decimal never crosses it).
 * Uses exact BigInt arithmetic — Number(value) would lose precision for
 * balances above ~9e15 base units (e.g. SHIB holdings).
 */
export function toWholeUnits(value: bigint, decimals: number): number {
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const rem = value % base;
  let frac6: bigint;
  if (decimals >= 6) {
    frac6 = rem / 10n ** BigInt(decimals - 6);
  } else {
    frac6 = rem * 10n ** BigInt(6 - decimals);
  }
  return Number(whole) + Number(frac6) / 1e6;
}

/** Chain preference order when a bare symbol names no chain: a symbol
 * found on exactly one listed chain resolves there; a multi-chain
 * symbol resolves to the first chain in this order that lists it
 * (ethereum first — the canonical home of the multi-chain majors in
 * this registry). The resolution is always disclosed by the caller. */
const CANONICAL_CHAIN_ORDER = ["ethereum", "base", "arbitrum", "optimism", "polygon", "sepolia", "base-sepolia"];

/** Canonical home chain + contract for a bare symbol with no chain
 * given, or null when no listed chain carries the symbol. */
export function canonicalHomeChain(symbol: string): { chain: string; contract: string } | null {
  const sym = registryKey(symbol);
  for (const chain of CANONICAL_CHAIN_ORDER) {
    const contract = TOKEN_CONTRACTS[chain]?.[sym];
    if (contract) return { chain, contract };
  }
  return null;
}
