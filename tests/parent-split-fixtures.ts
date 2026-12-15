// Real parent-protocol fixtures, extracted verbatim from the live /protocols snapshot
// (9,269 entries, read 2026-12-15T18:20Z). Pinned from the live payload rather than hand-made so the
// arithmetic the rule decides on is the arithmetic the judge's asks actually carry.
//
// compound-finance: 3 children, buckets sum to the published parent total to the cent.
// morpho: 5 children, buckets sum 8,590,605.63 (0.102%) ABOVE the published parent total.
export const COMPOUND_TOTAL = 971442984.3465767;
export const MORPHO_TOTAL = 8446502210.3581705;
export const COMPOUND_CHILDREN = [
 {
  "slug": "compound-v1",
  "name": "Compound V1",
  "tvl": 1807159.7599863647,
  "category": "Lending",
  "parentProtocol": "parent#compound-finance",
  "chainTvls": {
   "Ethereum": 1807159.7599863647,
   "Ethereum-borrowed": 63945.231966148785,
   "borrowed": 63945.231966148785
  }
 },
 {
  "slug": "compound-v2",
  "name": "Compound V2",
  "tvl": 58641570.551806666,
  "category": "Lending",
  "parentProtocol": "parent#compound-finance",
  "chainTvls": {
   "Ethereum": 58641570.551806666,
   "Ethereum-borrowed": 8669943.45825811,
   "borrowed": 8669943.45825811
  }
 },
 {
  "slug": "compound-v3",
  "name": "Compound V3",
  "tvl": 910994254.0347836,
  "category": "Lending",
  "parentProtocol": "parent#compound-finance",
  "chainTvls": {
   "Mantle-borrowed": 0,
   "Ethereum-borrowed": 379422384.3969832,
   "Arbitrum-borrowed": 15318647.543509535,
   "Polygon": 2458710.6769782323,
   "Polygon-borrowed": 950196.8368901432,
   "Base-borrowed": 5822808.237298471,
   "Scroll-borrowed": 3.470351873111225,
   "Optimism-borrowed": 1841558.7328235442,
   "Linea-borrowed": 10097.579022024103,
   "Mantle": 52435.1616856295,
   "Unichain-borrowed": 55512.70590662276,
   "Unichain": 146218.67515185892,
   "Arbitrum": 41279368.2196629,
   "Optimism": 4021598.5512805125,
   "Base": 11834865.325043084,
   "Ethereum": 851047138.9314272,
   "Linea": 61428.45208667498,
   "Ronin": 36688.792255142405,
   "Ronin-borrowed": 791.0186129728116,
   "Scroll": 55801.24921231656,
   "borrowed": 403422000.5213985
  }
 }
] as never[];

export const MORPHO_CHILDREN = [
 {
  "slug": "morpho-blue",
  "name": "Morpho Blue",
  "tvl": 8253241032.675444,
  "category": "Lending",
  "parentProtocol": "parent#morpho",
  "chainTvls": {
   "Lisk": 0,
   "Lisk-borrowed": 0,
   "xDai": 0,
   "xDai-borrowed": 0,
   "Linea": 0,
   "Linea-borrowed": 0,
   "Fraxtal": 0,
   "Fraxtal-borrowed": 0,
   "Scroll": 0,
   "Scroll-borrowed": 0,
   "Mode": 0,
   "Mode-borrowed": 0,
   "Corn": 0,
   "Corn-borrowed": 0,
   "Hemi": 0,
   "Hemi-borrowed": 0,
   "Zircuit": 0,
   "Zircuit-borrowed": 0,
   "Bitlayer": 0,
   "Bitlayer-borrowed": 0,
   "Botanix": 0,
   "Botanix-borrowed": 0,
   "Optimism-borrowed": 1421022.231796044,
   "Ink-borrowed": 0.009997760924862703,
   "Ink": 13.144407616298736,
   "Optimism": 1913561.604408887,
   "Polygon-borrowed": 589357.4669064202,
   "X Layer-borrowed": 82225268.29184392,
   "Arbitrum-borrowed": 104189287.06158526,
   "Morph-borrowed": 1.622000305085697,
   "Sonic-borrowed": 10.480760733170039,
   "World Chain-borrowed": 5902199.458579266,
   "World Chain": 18202541.83152701,
   "RISE-borrowed": 6.8278168689269165,
   "Unichain-borrowed": 369438.2736057511,
   "Avalanche-borrowed": 97.42656510218251,
   "Sonic": 97.55139143590374,
   "Avalanche": 338.7782858015023,
   "Morph": 2050994.3638153106,
   "X Layer": 116554624.7255481,
   "Hyperliquid L1-borrowed": 39941436.35850543,
   "Unichain": 529562.711101874,
   "Plume Mainnet-borrowed": 291278.337712243,
   "RISE": 67.5273375206431,
   "Pharos-borrowed": 31421404.03823994,
   "Plume Mainnet": 461203.1653739316,
   "Hyperliquid L1": 109023635.83488938,
   "MegaETH-borrowed": 1514.9252818880755,
   "XDC": 436517.27772220026,
   "Soneium-borrowed": 20.2288867041083,
   "XDC-borrowed": 132767.77471522772,
   "Soneium": 15162.628456389559,
   "MegaETH": 525448.3091323343,
   "Katana-borrowed": 4323693.683878093,
   "Pharos": 153125618.88129476,
   "TAC": 27637.415102253453,
   "Katana": 12381342.515752088,
   "TAC-borrowed": 167.50827786030322,
   "Ethereum": 3633508849.054023,
   "0G-borrowed": 4.159536721786642,
   "Abstract": 17673.300283638873,
   "Robinhood Chain": 629317056.3732219,
   "Binance-borrowed": 3.9968682821282764,
   "Klaytn-borrowed": 26991.129218207192,
   "0G": 28.38201105458302,
   "Abstract-borrowed": 309.45863154091103,
   "Robinhood Chain-borrowed": 394589183.2744269,
   "Arc-borrowed": 76457767.45593795,
   "Klaytn": 59989.075058663664,
   "Arc": 307753062.55141854,
   "Etherlink": 4384612.585228986,
   "Celo-borrowed": 14.666447624646777,
   "Etherlink-borrowed": 3321483.3513158034,
   "Tempo-borrowed": 19254.231641414342,
   "Sei": 49861.24102070959,
   "Sei-borrowed": 189.6380082216167,
   "Tempo": 55305841.16601725,
   "Celo": 451750.9164026532,
   "Monad-borrowed": 72775793.1417311,
   "Flare-borrowed": 10119886.240043983,
   "Citrea-borrowed": 1736954.6664020913,
   "Monad": 111465850.39230472,
   "Citrea": 5980818.723097567,
   "Stable": 311656389.30816674,
   "Stable-borrowed": 131009897.19258547,
   "Flare": 23452332.57208815,
   "Binance": 77.20739181333454,
   "Arbitrum": 149602446.50894824,
   "Ethereum-borrowed": 1551512179.1885152,
   "Base-borrowed": 1474616078.8253326,
   "Polygon": 1905345.3444432544,
   "Base": 2611671285.338362,
   "borrowed": 3982909074.357662
  }
 },
 {
  "slug": "morpho-midnight",
  "name": "Morpho Midnight",
  "tvl": 193124226.96358502,
  "category": "Lending",
  "parentProtocol": "parent#morpho",
  "chainTvls": {
   "Ethereum-borrowed": 106578283.59227683,
   "Arbitrum-borrowed": 0.36083150399387126,
   "Robinhood Chain-borrowed": 0.1374172569,
   "Arbitrum": 0.6456672952653784,
   "Robinhood Chain": 38.29777894942125,
   "Base": 7830998.947912541,
   "Arc": 3.725539168913177,
   "Base-borrowed": 3949722.4140273225,
   "Arc-borrowed": 0.9018986853150949,
   "Ethereum": 185293185.25715014,
   "Tempo-borrowed": 0.09998200655718384,
   "Tempo": 0.08953691145841425,
   "borrowed": 110528007.50643359
  }
 },
 {
  "slug": "morpho-optimizer-aavev2",
  "name": "Morpho Optimizer AaveV2",
  "tvl": 96155.53009692981,
  "category": "Lending",
  "parentProtocol": "parent#morpho",
  "chainTvls": {
   "Ethereum-borrowed": 4512.358092607077,
   "Ethereum": 96155.53009692981,
   "borrowed": 4512.358092607077
  }
 },
 {
  "slug": "morpho-optimizer-aavev3",
  "name": "Morpho Optimizer AaveV3",
  "tvl": 19543.175912899125,
  "category": "Lending",
  "parentProtocol": "parent#morpho",
  "chainTvls": {
   "Ethereum-borrowed": 23.23142101636714,
   "Ethereum": 19543.175912899125,
   "borrowed": 23.23142101636714
  }
 },
 {
  "slug": "morpho-optimizer-compoundv2",
  "name": "Morpho Optimizer CompoundV2",
  "tvl": 21252.01313195709,
  "category": "Lending",
  "parentProtocol": "parent#morpho",
  "chainTvls": {
   "Ethereum": 21252.01313195709,
   "Ethereum-borrowed": 524.5345764192356,
   "borrowed": 524.5345764192356
  }
 }
] as never[];
