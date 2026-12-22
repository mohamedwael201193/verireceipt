// RPC URLs verified live 2026-11-20 with ALL THREE methods on a real tx
// of each chain — eth_blockNumber AND eth_getTransactionByHash AND
// eth_getTransactionReceipt (blockNumber-only verification is NOT enough:
// see below). LlamaRPC failed on every chain (eth/base: Cloudflare 525;
// arbitrum/optimism/polygon: empty response) and Ankr public now requires
// an API key (HTTP 200 with JSON-RPC error -32000 "Unauthorized"), so
// neither is included.
// Every mainnet chain EXCEPT polygon has 3 verified URLs (true 2-of-3
// quorum with a spare); polygon has 2 verified URLs (drpc + Tenderly,
// 2-of-2, no spare — see the 2026-11-20 replacement note below).
// sepolia has 3 (two publicnode hosts + Tenderly). base-sepolia has 2
// (publicnode + official sepolia.base.org), both verified live 2026-11-20
// with ALL THREE methods on real Base Sepolia trap tx t02 (0.001 ETH,
// block 55258439) AND on an unknown hash (null/null, no archive gate).
// MAINNET_RPCS mirrors ethereum's 3.
// Replacements 2026-11-20 (TX Judge 1, re-confirmed live by us):
// arbitrum-one-rpc.publicnode.com and optimism-rpc.publicnode.com both
// return JSON-RPC -32602 "Archive requests require a personal token" for
// eth_getTransactionReceipt, so those legs could never succeed — replaced
// by each chain's official public RPC (arb1.arbitrum.io, mainnet.optimism.io).
// Sepolia publicnode re-checked with tx+receipt on a real Sepolia tx and
// PASSES, so it stays. BlastAPI was not used for arbitrum/optimism/polygon
// at that time: optimism/polygon return -32000 "Blast API is no longer
// available" (phased shutdown), and 1rpc.io is inconsistent (eth
// rate-limited -32029, arb "discontinued"). (Base BlastAPI was verified
// working later, 2026-11-20 round 3 — see below.)
// Replacements 2026-11-20 (TX Judge round 3 — base + polygon PublicNode):
// base-rpc.publicnode.com and polygon-bor-rpc.publicnode.com both return
// JSON-RPC -32602 "Archive requests require a personal token" for
// eth_getTransactionByHash AND eth_getTransactionReceipt, on old txs AND
// on unknown hashes (reproduced via plain sequential curl). A gated leg
// must NOT stay in the config: with the fail-closed quorum fix an
// always-erroring leg turns every unanimous-null answer into a 502.
//   base: replaced by https://base-mainnet.public.blastapi.io — verified
//   live 2026-11-20 with the OLD tx 0x7f18654ad60076c65e88ecb2dd626c3de
//   0d58ff355a9b10cc1de762025d2e1e1 (block 30,000,000, status 0x1, hash and
//   blockNumber match) returning tx+receipt, and unknown hash
//   0x1111…1111 (64 hex 1s) returning null/null with no error.
//   Rejected live: base.llamarpc.com (Cloudflare 525), 1rpc.io/base
//   (returns null for a real old tx). BlastAPI is PER-CHAIN: base works,
//   polygon returns -32000 "Blast API is no longer available".
//   polygon: NO third keyless leg exists. All candidates below were tried
//   live 2026-11-20 with the OLD tx 0x85263e854c21b5ac7fe67915c26815fb6
//   40cf404b259ec735855b69f0940e8f4 (block 69,999,424, first tx of the
//   block) + the unknown hash, and ALL FAILED: polygon-rpc.com (HTTP 403
//   "tenant disabled"), polygon.llamarpc.com (empty response),
//   1rpc.io/matic (null for a real tx), polygon-mainnet.public.blastapi.io
//   (-32000 "no longer available"), rpc-mainnet.matic.network (empty),
//   rpc.ankr.com/polygon (-32000 "must authenticate with an API key"),
//   polygon.meowrpc.com (empty), polygon.api.onfinality.io/public
//   (-32029 rate-limited), polygon-mainnet.chainstacklabs.com (empty /
//   timeout), rpc-mainnet.maticvigil.com ("Our RPC has been shut down"),
//   matic-mainnet-full-rpc.bwarelabs.com (Cloudflare 1016),
//   polygon-pokt.nodies.app (paid plan required),
//   polygon-mainnet.blockpi.network (unknown host), rpc.matic.network
//   (empty), polygon.publicnode.com (-32602 archive gate, same as bor).
//   So the gated leg is REMOVED and polygon runs 2 verified legs
//   (polygon.drpc.org + polygon.gateway.tenderly.co, both re-verified live
//   on the same old tx + unknown hash). The "3 verified URLs" claim for
//   polygon is therefore FALSE and is corrected here: polygon is 2-of-2
//   with no spare until a third keyless archive leg is found.
// A2 (2026-11-20): ethereum-rpc.publicnode.com is PRUNED — it returns
// null/null for the pre-Byzantium reference tx 0x5c504ed4…2060 (block
// 46147) and eth_getBlockByNumber 0xb43b errors 4444 "pruned history
// unavailable: requested 46139, earliest available 15500000". It is
// therefore REPLACED on ethereum by https://eth-mainnet.public.blastapi.io,
// verified live 2026-11-20 with ALL THREE methods on the reference tx
// (tx blockNumber 0xb443, receipt status 0x1) AND on a recent tx
// (0x1b9e2b48…, block 26454409) AND on an unknown hash (null/null, no
// archive gate). S5's claim that publicnode served the reference tx is
// stale — re-checked live by A2, it does not.
// A3 (2026-12-05): blastapi's public ethereum endpoint answers 429 "exceeded its compute units per second
// capacity" under burst from our own egress, which took the whole ethereum quorum down (pin stage
// heads_unavailable at 23:19Z). Replaced on ethereum by https://gateway.tenderly.co/public/mainnet,
// keyless and verified live 2026-12-05 on a finalized head AND on the pre-Byzantium reference tx
// 0x5c504ed4...2060 (block 46147) that publicnode could not serve, so it is archive-capable where
// publicnode is not. Same three legs, one replaced; drpc and mevblocker unchanged.
// WALLET_QUORUM_SPARES (2026-12-06): endpoints used ONLY when a primary wallet
// leg answers 429 or misses its deadline. The 21:34Z outage was one primary leg
// rate-limited plus one hung, on a pin that needs two of three heads, with no
// fourth endpoint to fall back to. Verified live 2026-12-06 21:45Z on a
// finalized head AND eth_getBalance at finalized: rpc.flashbots.net (0.22 s)
// and ethereum-rpc.publicnode.com (0.17 s) both answered head 26573859 and the
// same balance hex as the primaries. Both are keyless: we hold no credentials
// for either. Rejected the same minute, so they are NOT here: cloudflare-eth.com
// ("Cannot fulfill request"), 1rpc.io/eth (403), eth.llamarpc.com (Cloudflare
// challenge), eth.merkle.io (429). publicnode is pruned for historical state,
// which is fine here because a wallet read pins three blocks below a finalized
// head; it must never be added to the tx/archive lists.
export const WALLET_QUORUM_SPARES: Record<string, string[]> = {
  ethereum: ["https://rpc.flashbots.net", "https://ethereum-rpc.publicnode.com"],
};
export const CHAIN_RPCS: Record<string, string[]> = {
  ethereum: [
    "https://gateway.tenderly.co/public/mainnet",
    "https://eth.drpc.org",
    "https://rpc.mevblocker.io",
  ],
  base: [
    "https://base-mainnet.public.blastapi.io",
    "https://base.drpc.org",
    "https://mainnet.base.org",
  ],
  arbitrum: [
    "https://arbitrum.drpc.org",
    "https://arb1.arbitrum.io/rpc",
    "https://arbitrum.gateway.tenderly.co",
  ],
  optimism: [
    "https://optimism.drpc.org",
    "https://mainnet.optimism.io",
    "https://optimism.gateway.tenderly.co",
  ],
  polygon: [
    "https://polygon.drpc.org",
    "https://polygon.gateway.tenderly.co",
  ],
  // Avalanche C-Chain (G2, verified live 2026-11-23 with ALL THREE
  // methods on a real tx of block 0x607794f, plus an unknown hash):
  // official api.avax.network, drpc and publicnode all return
  // eth_gasPrice 0x1bf08eb96, tx+receipt for the real tx, and null/null
  // for the unknown hash with no archive gate. Tenderly
  // (avalanche.gateway.tenderly.co) passes the same gate and is the
  // documented spare; blastapi (avalanche.public.blastapi.io) returned
  // an empty body and is NOT included.
  avalanche: [
    "https://api.avax.network/ext/bc/C/rpc",
    "https://avalanche.drpc.org",
    "https://avalanche-c-chain-rpc.publicnode.com",
  ],
  // BNB Smart Chain (chain 56): three keyless legs across independent
  // operators, verified live 2026-11-23: all answered eth_gasPrice
  // 0x2faf080 (0.05 gwei), agreeing. bsc-dataseed1.ninicoin.io passed
  // the same check and is the documented spare; bsc.drpc.org returned
  // 403 and is NOT included.
  // A4 (2026-12-06): bsc-rpc.publicnode.com returns JSON-RPC -32602 "Archive
  // requests require a personal token" for eth_getTransactionByHash on an
  // unknown hash. That is the not_found path every tx lookup ends on, so under
  // the fail-closed quorum the gated leg turns a unanimous null into a 502 - the
  // exact failure the polygon note above warns about. Replaced by
  // bsc-dataseed1.ninicoin.io, verified live 2026-12-06: eth_chainId 0x38,
  // eth_gasPrice 0x2faf080 (the same 0.05 gwei the other legs report), real
  // tx+receipt on a current block, and null/null for an unknown hash.
  // Raw output, runs at 2026-12-06 06:11Z and 06:30:43Z (UTC) from our own
  // egress (curl, one call per method, no retries), replacement leg:
  //   eth_chainId    -> {"jsonrpc":"2.0","id":1,"result":"0x38"}
  //   eth_gasPrice   -> {"jsonrpc":"2.0","id":1,"result":"0x2faf080"}
  //   eth_getBlockByNumber(latest,true) at 2026-12-06 06:30:43Z -> block 0x8355e31,
  //     first tx 0x77f044ddb7588cbd3af54903b6fa96df0abd7a7b98c95531e2f99aabd6fe8338
  //   eth_getTransactionReceipt(0x77f044ddb7588cbd3af54903b6fa96df0abd7a7b98c95531e2f99aabd6fe8338)
  //     -> {"status":"0x1","blockNumber":"0x8355e31","gasUsed":"0xca80",
  //         "transactionHash":"0x77f044ddb7588cbd3af54903b6fa96df0abd7a7b98c95531e2f99aabd6fe8338"}
  //   eth_getTransactionByHash(0x1111...1111) -> {"jsonrpc":"2.0","id":1,"result":null}
  // and the leg it replaced, same probe, same minute:
  //   bsc-rpc.publicnode.com eth_getTransactionByHash(0x1111...1111) ->
  //     {"jsonrpc":"2.0","error":{"code":-32602,"message":"Archive requests
  //      require a personal token. ..."}}
  // The archive gate on the unknown-hash path is the whole reason for the swap.
  bsc: [
    "https://bsc-dataseed.binance.org",
    "https://bsc-dataseed1.defibit.io",
    "https://bsc-dataseed1.ninicoin.io",
  ],
  // Three legs, three OPERATORS. Until 2026-12-22 two of the three were publicnode under different hostnames
  // (ethereum-sepolia-rpc and ethereum-sepolia), so a quorum that read "two of three agreed" could be one operator
  // answering twice - and on the 210 floor it was: both publicnode legs split from each other, one present and one
  // null, and the answer was refused with RPC_QUORUM_DISAGREEMENT while two independent providers held the same
  // transaction. sepolia.drpc.org is an independent operator, verified 2026-12-21 against a real transaction from
  // the current head with content identical to both existing legs. The test asserts operators, not hostnames.
  sepolia: [
    "https://ethereum-sepolia-rpc.publicnode.com",
    "https://sepolia.gateway.tenderly.co",
    "https://sepolia.drpc.org",
  ],
  // Base Sepolia (chain 84532): the frozen TrapTest gate is 12/12 cases on
  // this chain. Two legs (2-of-2 quorum); both verified live 2026-11-20.
  "base-sepolia": [
    "https://base-sepolia-rpc.publicnode.com",
    "https://sepolia.base.org",
  ],
};

// Gnosis Chain (chain id 100, native xDAI). WALLET_BALANCE_CHECK_GENERAL ONLY: deliberately NOT in CHAIN_RPCS, which feeds
// tx lookup, transfer verification, token supply and discovery (their behaviour is unchanged). Three keyless legs, all
// answering eth_chainId 0x64 and identical eth_getBalance / eth_call values at block 0x2f4b3e0 on 2026-12-03 (real captured
// bodies, including the balance legs for the zero address and USDC balanceOf(WXDAI), in tests/wallet-gnosis.test.ts). Verified spare, not in the array: https://gnosis.gateway.tenderly.co.
export const WALLET_ONLY_RPCS: Record<string, string[]> = {
  gnosis: [
    "https://rpc.gnosischain.com",
    "https://gnosis-rpc.publicnode.com",
    "https://gnosis.drpc.org",
  ],
};

export const MAINNET_RPCS: string[] = [
  "https://gateway.tenderly.co/public/mainnet",
  "https://eth.drpc.org",
  "https://rpc.mevblocker.io",
];

// Solana mainnet (WALLET_BALANCE_CHECK_GENERAL only). Two keyless sources, checked live 2026-11-29: both answer getBalance
// at finalized commitment (same value) and getAccountInfo with jsonParsed (same token amount). The public node answers
// getTokenAccountBalance with 403 "Indexed requests require a personal token", so SPL balances read the associated token
// account with getAccountInfo instead. api.mainnet.solana.com limits 100 requests per 10 s per IP and 40 per 10 s per method.
export const SOLANA_RPCS: readonly string[] = [
  "https://api.mainnet.solana.com",
  "https://solana-rpc.publicnode.com",
];
