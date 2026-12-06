// One chain-identity table for every chain-taking intent.
//
// The graded spot checks ask chain questions in the shapes a request builder
// uses: a chainId ("8453"), a name in any case ("Base"), a "-mainnet" name
// ("base-mainnet"), an eip155 URI ("eip155:8453"), or a short alias ("op").
// Each handler used to carry its own table, so the same identifier was
// understood by one intent and refused by another, and a correct chainId cost
// the answer outright.
//
// This module decides what an identifier MEANS. It never decides whether we can
// answer for that chain: every handler keeps its own served-chain gate, because
// what we have verified RPC legs for differs per intent and a shared "supported"
// list would quietly widen every one of them.
//
// An identifier that maps to nothing comes back as its cleaned text, so the
// caller can refuse it as UNSUPPORTED_CHAIN and class it without this module
// inventing a chain for it. Nothing here guesses: no fuzzy matching, no nearest
// name, no case-insensitive distance.

/** Canonical names for the chainIds the request builder sends. */
const CHAIN_IDS: Record<string, string> = {
  "1": "ethereum",
  "10": "optimism",
  "56": "bsc",
  "100": "gnosis",
  "137": "polygon",
  "324": "zksync-era",
  "5000": "mantle",
  "8453": "base",
  "42161": "arbitrum",
  "43114": "avalanche",
  "59144": "linea",
  "84532": "base-sepolia",
  "534352": "scroll",
  "11155111": "sepolia",
};

/**
 * Names and aliases: the union of the three tables the handlers used to keep
 * (txLookup's, onchainMetric's and gasPrice's), so no handler loses a spelling it
 * already accepted. That union is not a claim in a comment any more - it is
 * asserted key by key in tests/chain-identity.test.ts against the historical
 * tables, so a new alias cannot be added here while an old one is silently
 * dropped. Every value is a name one of our verified RPC sets actually uses.
 */
const CHAIN_NAMES: Record<string, string> = {
  ethereum: "ethereum",
  eth: "ethereum",
  mainnet: "ethereum",
  "ethereum mainnet": "ethereum",
  "eth mainnet": "ethereum",
  "ethereum-mainnet": "ethereum",
  "eth-mainnet": "ethereum",
  erc20: "ethereum",

  base: "base",
  "base mainnet": "base",
  "base-mainnet": "base",

  arbitrum: "arbitrum",
  arb: "arbitrum",
  arb1: "arbitrum",
  "arbitrum one": "arbitrum",
  "arbitrum-one": "arbitrum",
  "arbitrum mainnet": "arbitrum",
  "arbitrum-mainnet": "arbitrum",

  optimism: "optimism",
  op: "optimism",
  "op mainnet": "optimism",
  "op-mainnet": "optimism",
  "optimism mainnet": "optimism",
  "optimism-mainnet": "optimism",

  polygon: "polygon",
  matic: "polygon",
  "polygon pos": "polygon",
  "polygon-pos": "polygon",
  "polygon mainnet": "polygon",
  "polygon-mainnet": "polygon",

  avalanche: "avalanche",
  avax: "avalanche",
  "avalanche c-chain": "avalanche",
  "avalanche-c-chain": "avalanche",
  "avalanche c chain": "avalanche",
  "c-chain": "avalanche",
  "avalanche mainnet": "avalanche",
  "avalanche-mainnet": "avalanche",

  bsc: "bsc",
  bnb: "bsc",
  "bnb chain": "bsc",
  "bnb-chain": "bsc",
  "bnb smart chain": "bsc",
  "binance smart chain": "bsc",
  "binance-smart-chain": "bsc",
  "bsc mainnet": "bsc",
  "bsc-mainnet": "bsc",

  gnosis: "gnosis",
  xdai: "gnosis",
  "gnosis chain": "gnosis",
  "gnosis-chain": "gnosis",
  "gnosis mainnet": "gnosis",
  "gnosis-mainnet": "gnosis",

  sepolia: "sepolia",
  "sepolia testnet": "sepolia",
  "ethereum sepolia": "sepolia",

  "base-sepolia": "base-sepolia",
  "base sepolia": "base-sepolia",
  "base-sepolia testnet": "base-sepolia",

  linea: "linea",
  "linea mainnet": "linea",
  "linea-mainnet": "linea",

  scroll: "scroll",
  "scroll mainnet": "scroll",
  "scroll-mainnet": "scroll",

  "zksync-era": "zksync-era",
  zksync: "zksync-era",
  "zksync era": "zksync-era",
  "zksync era mainnet": "zksync-era",
  "zksync-mainnet": "zksync-era",

  mantle: "mantle",
  "mantle mainnet": "mantle",
  "mantle-mainnet": "mantle",
};

/** Every canonical name this table can produce. Not a served list. */
export const CANONICAL_CHAIN_NAMES: readonly string[] = Object.freeze(
  [...new Set([...Object.values(CHAIN_IDS), ...Object.values(CHAIN_NAMES)])].sort(),
);

/**
 * Resolve a raw chain value to its canonical name.
 *
 * Trim, lowercase, collapse inner whitespace, strip a leading "on " (the
 * builder may send "on Ethereum"), and strip an "eip155:" scheme. A pure-digit
 * value is a chainId and resolves through the id table only: "999999" is not a
 * chain we know and must not fall through to a name.
 *
 * Returns the cleaned text when nothing matches, and undefined only when no
 * value was sent, so a caller can still tell "missing" from "unrecognised".
 */
export function canonicalChain(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let c = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (c.startsWith("on ")) c = c.slice(3).trim();
  c = c.replace(/^eip155:/, "");
  if (/^\d+$/.test(c)) return CHAIN_IDS[c] ?? c;
  return CHAIN_NAMES[c] ?? c;
}
