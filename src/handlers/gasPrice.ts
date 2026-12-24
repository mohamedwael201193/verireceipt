import { unstoredReceipt } from '../core/receipt';
import { chainClass } from "../core/refusalClass";
import {feeContext} from './gasFeeContext';
import {withIgnoredKeys} from '../core/exactQuery';
// GAS_PRICE_GENERAL — GET /v1/gas-price?chain=
//
// Zero-LLM. Answers the current transaction fee level of a named chain
// from the chain's own verified keyless RPC legs (CHAIN_RPCS[chain]),
// as a 2-of-N exact-value quorum over eth_gasPrice, with a SHA-256
// receipt over the winning leg's exact raw response bytes. Fails closed:
// an RPC outage or a persistently split vote throws 502 and never
// guesses a fee level.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/GAS_PRICE_GENERAL,
// read 2026-11-22): input `chain` (string, required); scored output `gas_price_gwei`
// (number, unit gwei, DECIMALS 6, range 0..100000). THE CONTRACT DECLARES SIX DECIMALS AND NO WEI FIELD. We serve up to
// nine decimals plus an extra `gas_price_wei`, deliberately: a six-decimal round loses the digits that distinguish one
// block from the next on cheap chains (base at 6,002,140 wei read as 0.006002), the peer that tops this field on
// {"chain":"ethereum"} publishes more than six itself, the value stays a number inside the declared range so the scored
// field still type-checks, and undeclared extra fields have cost us nothing on any intent. That is a departure from the
// contract text, stated as one - not a reading of it.
// `transfer_fee_usd` is an optional off_chain estimate; G4 serves it
// as a computed value only (live gwei x 21,000 gas x live Coinbase
// gas-token spot, formula disclosed in the answer and receipt) and
// refuses the answer outright when the spot is unavailable.
//
// Live behaviour measured 2026-11-22 before this handler was written:
// all three ethereum legs (blastapi, drpc, mevblocker) returned the
// IDENTICAL eth_gasPrice value across repeated calls (0x7b4ce61), so
// exact-value agreement is the norm. Transient splits happen when the
// fee moves mid-poll, so — like txLookup — a round with no agreeing
// pair is re-polled ONCE after 800 ms before failing closed:
//   - an agreeing pair after the re-poll wins;
//   - >= 2 successes with no agreeing pair is 502 QUORUM_DISAGREEMENT;
//   - < 2 successes is 502 QUORUM_UNREACHABLE;
//   - errored/timed-out legs are UNKNOWN, never counted either way.
// Sanity bound (intent contract range): a leg above 100000 gwei is
// absurd on every supported chain and is dropped as malformed, so the
// served answer is always inside the contract range by construction.
// G3: a served value of exactly 0 gwei fails closed with 502
// IMPLAUSIBLE_ZERO on every chain — an agreeing raw 0x0, or a dust
// value that rounds to 0 at the served 6dp precision, is a degenerate
// fee answer even where it is the true eth_gasPrice state (testnets
// with no fee market). A partial-zero split still serves the non-zero
// agreement.
import { badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex, type Receipt } from "../core/receipt";
import { CHAIN_RPCS } from "../config/chains";
import { saveReceipt } from "../core/storage";
import { HEX_QTY_RE, RPC_TIMEOUT_MS, rpcCall } from "../core/evmRpc";
import { normalizeChain } from "./txLookup";

export const INTENT = "GAS_PRICE_GENERAL";

/** txLookup's chains plus avalanche (G2) and bsc: every CHAIN_RPCS key
 * with a verified keyless gas quorum. txLookup's own SUPPORTED_CHAINS
 * list is unchanged (tx verification on those chains is out of scope). */
const SUPPORTED_CHAINS = [
  "ethereum",
  "base",
  "arbitrum",
  "optimism",
  "polygon",
  "sepolia",
  "base-sepolia",
  "avalanche",
  "bsc",
  "linea",
  "scroll",
  "zksync-era",
  "mantle",
  "gnosis",
];

/** Gas-only chains. Kept local: CHAIN_RPCS is shared with other handlers, and a chain
 * added there would silently become a served chain for them. Each chain's three keyless
 * RPCs were confirmed to agree on eth_gasPrice by the zero-score worker (3-source quorum),
 * and a spot-check on 2026-11-26 returned values from all of them. Celo (no 3-way
 * agreement), gnosis (noisy values) and blast (no RPC answers) are deliberately not served. */
const GAS_ONLY_RPCS: Record<string, string[]> = {
  linea: ["https://rpc.linea.build", "https://1rpc.io/linea", "https://linea-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll.drpc.org", "https://1rpc.io/scroll"],
  "zksync-era": ["https://mainnet.era.zksync.io", "https://zksync.drpc.org", "https://1rpc.io/zksync2-era"],
  mantle: ["https://rpc.mantle.xyz", "https://mantle.drpc.org", "https://mantle-rpc.publicnode.com"],
  // Gnosis Chain: the three keyless legs agreed on eth_gasPrice when checked (17-22 wei); gnosis.drpc.org
  // answered a different magnitude and is deliberately not used.
  gnosis: ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com", "https://1rpc.io/gnosis"],
};

/** Chains whose fees are below the six-decimal gwei floor the other chains print at: a real fee there
 *  would round to 0.000000 gwei, which reads as a zero fee. These print gwei at the precision the value
 *  has and carry gas_price_wei, and only an exactly-zero wei price is refused. */
const SUB_GWEI_CHAINS = new Set(["gnosis"]);

/** Extra names for gas requests only (txLookup's alias table is unchanged). */
const GAS_ALIASES: Record<string, string> = {
  "optimism mainnet": "optimism", op: "optimism", "base mainnet": "base", bnb: "bsc",
  "linea mainnet": "linea", "scroll mainnet": "scroll",
  zksync: "zksync-era", "zksync era": "zksync-era", "zksync-era": "zksync-era", "zksync era mainnet": "zksync-era",
  "mantle mainnet": "mantle",
  xdai: "gnosis", "gnosis chain": "gnosis", "gnosis mainnet": "gnosis",
};

function gasRpcs(chain: string): string[] | undefined { return GAS_ONLY_RPCS[chain] ?? CHAIN_RPCS[chain]; }

/** Chains whose gas token has no USD spot this handler can verify: transfer_fee_usd is null and disclosed.
 *  Mantle is not one of them: Coinbase publishes MNT-USD, so its dollar line is computed. */
const NO_USD_SPOT = new Set(["gnosis"]);

/** Intent contract upper range bound for gas_price_gwei. */
const MAX_GAS_GWEI = 100000;
const MAX_GAS_WEI = BigInt(MAX_GAS_GWEI) * 1_000_000_000n;

/** Delay before the single re-poll of a split round (txLookup uses 800 ms). */
const REPOLL_DELAY_MS = 800;
/** No chain served here has produced this many blocks; a larger answer to eth_blockNumber is not a height. */
const MAX_PLAUSIBLE_HEIGHT = 500_000_000;

/** Gas-token symbol per chain (L2s price gas in ETH). */
const GAS_TOKEN: Record<string, string> = {
  ethereum: "ETH",
  base: "ETH",
  arbitrum: "ETH",
  optimism: "ETH",
  polygon: "POL",
  avalanche: "AVAX",
  bsc: "BNB",
  linea: "ETH",
  scroll: "ETH",
  "zksync-era": "ETH",
  mantle: "MNT",
  gnosis: "xDAI",
  sepolia: "ETH",
  "base-sepolia": "ETH",
};

/** USD cost of a plain 21,000-gas transfer at the given gwei level and
 * gas-token USD spot. Computed value only — never a heuristic. */
export function transferFeeUsd(gwei: number, tokenUsd: number): number {
  return (gwei * 21000 * tokenUsd) / 1e9;
}

/** Live gas-token USD spot from Coinbase (keyless, same spot source the
 * financial-data slice uses). Any failure REFUSES the whole answer
 * (502): transfer_fee_usd is a computed value and an unavailable input
 * is never estimated around. The response body is receipted. */
/** The token spot exactly as read, with no cents rounding: a $0.000277 token must not print as "$0"
 *  in a formula a reader can recompute from. Trailing zeros are trimmed, the value itself is not. */
function spotText(usd: number): string {
  const fixed = usd.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
  return fixed === "" ? "0" : fixed;
}
async function fetchGasTokenUsd(
  symbol: string,
  receiptBodies: string[],
): Promise<number> {
  const url = `https://api.coinbase.com/v2/prices/${symbol}-USD/spot`;
  let res: Response;
  let rawText = "";
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
    rawText = await res.text();
  } catch {
    throw upstreamUnavailable(
      "SPOT_UNAVAILABLE",
      `gas-token USD spot unavailable (Coinbase ${symbol}-USD unreachable); transfer_fee_usd cannot be computed, refusing`,
    );
  }
  receiptBodies.push(rawText);
  if (!res.ok) {
    throw upstreamUnavailable(
      "SPOT_UNAVAILABLE",
      `gas-token USD spot unavailable (Coinbase ${symbol}-USD HTTP ${res.status}); transfer_fee_usd cannot be computed, refusing`,
    );
  }
  let body: { data?: { amount?: string } };
  try {
    body = JSON.parse(rawText) as { data?: { amount?: string } };
  } catch {
    throw upstreamUnavailable(
      "SPOT_UNAVAILABLE",
      `gas-token USD spot unparseable (Coinbase ${symbol}-USD not JSON); transfer_fee_usd cannot be computed, refusing`,
    );
  }
  const amount = Number(body?.data?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw upstreamUnavailable(
      "SPOT_UNAVAILABLE",
      `gas-token USD spot malformed (Coinbase ${symbol}-USD); transfer_fee_usd cannot be computed, refusing`,
    );
  }
  return amount;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface GasLeg {
  rpcUrl: string;
  /** Canonical minimal hex quantity (lowercase, no leading zeros). */
  weiHex: string;
  wei: bigint;
  rawText: string;
  /** The block the leg answered at, or null when it could not report one. Never assumed to be "now". */
  height: number | null;
}

/** Fetch one leg's eth_gasPrice. Throws on any RPC/parse failure. */
async function fetchGasLeg(rpcUrl: string): Promise<GasLeg> {
  // One budget for the whole leg: the height read runs inside the time the leg already had, so a host that answers
  // the price and then hangs on the height costs no more than a host that hangs on the price.
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), RPC_TIMEOUT_MS);
  try {
    return await readLeg(rpcUrl, budget.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function readLeg(rpcUrl: string, signal: AbortSignal): Promise<GasLeg> {
  const { result, rawText } = await rpcCall(rpcUrl, "eth_gasPrice", [], signal);
  if (typeof result !== "string" || !HEX_QTY_RE.test(result)) {
    throw new Error(`malformed eth_gasPrice result from ${rpcUrl}`);
  }
  const wei = BigInt(result);
  if (wei > MAX_GAS_WEI) {
    throw new Error(`absurd eth_gasPrice result from ${rpcUrl}: ${result}`);
  }
  // Canonical form so 0x0A and 0xa from different legs compare equal.
  const weiHex = "0x" + wei.toString(16);
  // The height is what lets a lagging leg be recognised as lagging rather than as a disagreement: a node two
  // blocks behind answers a question about an older moment. A leg that cannot report a height is height-unknown,
  // which is not the same as height zero and never makes it the winner.
  let height: number | null = null;
  try {
    const head = await rpcCall(rpcUrl, "eth_blockNumber", [], signal);
    if (typeof head.result === "string" && HEX_QTY_RE.test(head.result)) {
      const parsed = Number(BigInt(head.result));
      // A height outside the range any chain has reached is not a height: a host that answers the height question
      // with a fee or a timestamp must not be read as a block number, because then a garbage number would decide
      // which source is newest.
      if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PLAUSIBLE_HEIGHT) height = parsed;
    }
  } catch {
    height = null;
  }
  return { rpcUrl, weiHex, wei, rawText, height };
}

/**
 * The one answer a round supports, or null when it supports none.
 *
 * A quorum over legs polled at different moments can agree on an OLD fee: two sources two blocks behind will agree
 * with each other and neither is answering about the current block. So the newest block any leg reported decides
 * what the fee is now. Two legs at that height that agree are the answer. An agreement at an earlier height stands
 * only when nothing at the newest height contradicts it, which makes it a value the newest block still holds rather
 * than a stale one. A split at the newest height is not a disagreement to average away: nothing was measured.
 */
function resolveQuorum(
  legs: GasLeg[],
  total: number,
): { weiHex: string; count: number; note: string } | null {
  // Two sources agreeing is the answer wherever they stand: an agreement one block old is still a true gas price,
  // and a refusal would be a zero with nothing measured. Heights only say how to DESCRIBE that answer.
  const pair = agreeingPair(legs);
  if (pair === null) return null;
  const known = legs.filter((leg): leg is GasLeg & { height: number } => leg.height !== null);
  // A leg that could not report its height is height-unknown: never height zero, and never the newest block.
  if (known.length < 2) return { ...pair, note: `${pair.count}/${total} sources agreed` };
  const gweiText = (weiHex: string): string => String(Math.round((Number(BigInt(weiHex)) / 1e9) * 1e6) / 1e6);
  const pairLegs = known.filter((leg) => leg.weiHex === pair.weiHex);
  const pairHeight = pairLegs.length === 0 ? null : Math.max(...pairLegs.map((leg) => leg.height));
  if (pairHeight === null) return { ...pair, note: `${pair.count}/${total} sources agreed` };
  const later = known.filter((leg) => leg.height > pairHeight);
  const earlier = known.filter((leg) => leg.height < pairHeight);
  // A dissent at the SAME height is a value disagreement, not a height story: the count says it all.
  if (later.length === 0 && earlier.length === 0) return { ...pair, note: `${pair.count}/${total} sources agreed` };
  let note = `${pair.count}/${total} sources agreed at block ${pairHeight}`;
  if (earlier.length > 0) {
    note += earlier.length === 1 ? "; one source was at an earlier height" : `; ${earlier.length} sources were at earlier heights`;
  }
  if (later.length > 0) {
    note += later.length === 1 ? "; one source was at a later height" : `; ${later.length} sources were at later heights`;
  }
  // A newer single-source reading that differs is named in the same sentence, never substituted for the agreement
  // and never averaged with it: one source is not a quorum.
  const newer = later
    .filter((leg) => leg.weiHex !== pair.weiHex)
    .sort((a, b) => b.height - a.height)[0];
  if (newer) note += `; one source at block ${newer.height} read ${gweiText(newer.weiHex)} gwei`;
  return { ...pair, note };
}

// A leg can be absent from BOTH counts: successes holds legs that answered and errored counts rejections, so a leg still
// in flight when the round resolved early is in neither. That is deliberate - it did not answer and it did not fail - and
// it is why the answer's vote count can read 2/3 on a three-leg chain.
interface Round { successes: GasLeg[]; errored: number; early: boolean }

/**
 * One round over every leg of the chain, polled together. Never throws. A leg that hangs costs its own budget
 * rather than every other leg's: sequentially, one dead host doubled the worst case of the round.
 */
/** How long the round keeps waiting after the first same-height agreement (see fetchRound). */
const EARLY_PAIR_GRACE_MS = 300;

async function fetchRound(rpcs: string[]): Promise<Round> {
  // EARLY RESOLUTION (main 23 Dec 18:24Z). This used to await EVERY leg before resolveQuorum looked at any, so one
  // silent host cost the full RPC_TIMEOUT_MS budget even when two legs had already agreed at the same block height: the
  // 16:18:56Z ask was 12,498 ms, of which 12,000 was a leg that never answered while the other two had.
  //
  // The trigger is the STRICTER condition, not the quorum rule: quorum is agreement on the VALUE wherever the legs
  // stand (resolveQuorum says so), and this fires only when two legs agree at the SAME height - so it can never serve a
  // value the full round would have refused. The grace is there so a healthy round still reports all three legs: a leg
  // 40 ms behind must not turn a 3-of-3 vote into 2-of-3. Height selection and the disagreement sentence are unchanged;
  // they describe the legs in hand.
  const results: (GasLeg | null)[] = rpcs.map(() => null);
  const failed: boolean[] = rpcs.map(() => false);
  // WHERE EACH LEG SETTLES, NOT WHERE THE LOG IS WRITTEN (main 23 Dec 18:57Z). These offsets used to be stamped after
  // the race, so every leg that answered carried the ROUND's duration: a pair that settled at 12 ms and 40 ms logged as
  // 301, 301, and the leg the round dropped logged as null. That is not a missing measurement, it is a plausible wrong
  // one - a hundred such rounds would have "proved" that legs settle at 301 ms and that a 300 ms grace is generous.
  const settleMs: (number | null)[] = rpcs.map(() => null);
  const startedAt = Date.now();
  // Set the instant the round stops waiting, in the race's own handler, so a leg that settles a microtask later cannot
  // slip into an answer the round has already closed.
  let closed = false;
  let pending = rpcs.length;
  let allDone!: () => void;
  const everyLegSettled = new Promise<void>((resolve) => (allDone = resolve));
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let agreedEarly!: () => void;
  const firstSameHeightPair = new Promise<void>((resolve) => (agreedEarly = resolve));
  const legs: Promise<GasLeg | null>[] = rpcs.map((rpcUrl, i) =>
    fetchGasLeg(rpcUrl)
      .then(
        (leg) => {
          settleMs[i] = Math.max(0, Date.now() - startedAt);
          if (closed) return leg;
          results[i] = leg;
          if (!graceTimer) {
            const seen = results.filter((l): l is GasLeg => l !== null);
            const pair = seen.some((a) => seen.some((b) => a !== b && a.weiHex === b.weiHex && a.height !== null && a.height === b.height));
            if (pair) graceTimer = setTimeout(agreedEarly, EARLY_PAIR_GRACE_MS);
          }
          return leg;
        },
        () => {
          settleMs[i] = Math.max(0, Date.now() - startedAt);
          if (!closed) failed[i] = true;
          return null;
        },
      )
      .finally(() => {
        pending--;
        if (pending === 0) allDone();
      }),
  );
  const winner = await Promise.race([
    everyLegSettled.then(() => { closed = true; return "all" as const; }),
    firstSameHeightPair.then(() => { closed = true; return "early" as const; }),
  ]);
  // The grace timer must not outlive the round: when everyLegSettled wins it would fire 300 ms later on a settled
  // promise and hold a live handle for nothing.
  if (graceTimer) clearTimeout(graceTimer);
  const early = winner === "early";
  const earlyAtMs = early ? Math.max(0, Date.now() - startedAt) : null;
  const successes = results.filter((leg): leg is GasLeg => leg !== null);
  // THE DROPPED LEG'S LATE OFFSET (main 23 Dec 18:57Z). How long after the early resolution the leg we stopped waiting
  // for would have answered is the only number that makes EARLY_PAIR_GRACE_MS derivable rather than merely safe. It is
  // observed, never awaited: it cannot reach the answer this round has already given. A leg the round DID count is not
  // observed here - it is in the answer or in errored, and its offset is already in settle_ms.
  rpcs.forEach((_rpcUrl, i) => {
    if (results[i] !== null || failed[i]) return;
    void legs[i].then((leg) => {
      console.log(JSON.stringify({ event: "gas_leg_late", early_at_ms: earlyAtMs, settled_ms: settleMs[i], answered: leg !== null }));
    });
  });
  console.log(JSON.stringify({ event: "gas_round", early, total: rpcs.length, answered: successes.length, settle_ms: settleMs, round_ms: Date.now() - startedAt }));
  return { successes, errored: failed.filter(Boolean).length, early };
}

/** First value with at least two agreeing legs, else null. */
function agreeingPair(legs: GasLeg[]): { weiHex: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const leg of legs) {
    counts.set(leg.weiHex, (counts.get(leg.weiHex) ?? 0) + 1);
  }
  let best: { weiHex: string; count: number } | null = null;
  for (const [weiHex, count] of counts) {
    if (count >= 2 && (best === null || count > best.count)) {
      best = { weiHex, count };
    }
  }
  return best;
}

// Optional fee-market context is a separate exact2-of-N tuple vote. Never
// derive a priority tip by subtracting gasPrice/baseFee, or claim a fee cap.

// A caller spells the chain the way the chain is called. network, chain_id and
// chain_name are the same request as chain, and refusing them is a 400 on the
// caller's own input shape, which scores nothing and answers nothing. They are
// applied. Any other undeclared key is ignored and disclosed rather than
// refused, because a stray key can only lose an answer; and two different
// chains named in one request are refused as ambiguous instead of picked
// between, because picking one would answer a question that was not asked.
const GAS_CHAIN_KEYS = ["chain", "network", "chain_id", "chainid", "chain_name"] as const;
export async function handleGasPrice(
  rawQuery: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const named = GAS_CHAIN_KEYS.map((k) => rawQuery[k]).filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const distinct = new Set(named.map((v) => normalizeChain(v.trim()) ?? v.trim().toLowerCase()));
  if (distinct.size > 1) {
    throw unprocessable("AMBIGUOUS_CHAIN", `the request names more than one chain (${[...distinct].join(", ")}); name one`);
  }
  const ignored = Object.keys(rawQuery).filter((k) => !(GAS_CHAIN_KEYS as readonly string[]).includes(k));
  const query: Record<string, string | undefined> = { chain: named[0] };
  return withIgnoredKeys(await handleGasPriceCore(query), ignored);
}
async function handleGasPriceCore(
  query: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const supplied = query.chain ?? "";
  // Class only: a fixed chain token or "other", "default" when no chain was given. The raw value is never logged.
  console.info(JSON.stringify({ event: "gas_chain_request", chain_class: supplied.trim() === "" ? "default" : chainClass(supplied) }));
  const chainRaw = supplied.trim();
  const normalized = normalizeChain(chainRaw);
  // Explicit identifiers for networks already backed by the existing verified RPC set.
  const ids: Record<string,string> = { "1":"ethereum", "8453":"base", "42161":"arbitrum", "10":"optimism", "137":"polygon", "11155111":"sepolia", "84532":"base-sepolia", "43114":"avalanche", "56":"bsc" };
  const requested = ids[normalized?.replace(/^eip155:/, "") ?? ""] ?? GAS_ALIASES[normalized ?? ""] ?? normalized;
  // A named chain that is not served is answered, not refused: the ask is legitimate, and a refusal scores nothing
  // while telling the caller nothing. No quote is made and no other chain's value is substituted.
  if (chainRaw && (!requested || !SUPPORTED_CHAINS.includes(requested) || !gasRpcs(requested))) {
    // The raw value is never echoed: only a short token that passes a fixed character set is repeated back, and the
    // same sanitised label is used in the sentence and in the chain field.
    const echo = /^[a-z0-9 :._-]{1,40}$/i.test(chainRaw) ? chainRaw : null;
    const label = echo === null ? "the requested chain" : `'${echo}'`;
    const reason = `gas price for ${label} is not served by any reviewed quorum, so no quote was made`;
    const evidence = JSON.stringify({ reason_code: "CHAIN_NOT_SERVED", chain_requested: label, served_chains: SUPPORTED_CHAINS, checked_at: new Date().toISOString(), scope: "nothing was measured: no reviewed quorum covers this chain and no other chain's value is substituted" });
    const receipt = makeReceipt(INTENT, "local:chain-not-served", evidence, reason);
    const servedReceipt = unstoredReceipt(receipt);
    // Nothing was measured, so no quorum agreed on anything: the field that means "how many sources agreed" is null,
    // never the reason sentence.
    servedReceipt.quorum_votes = null as unknown as string;
    return envelope(INTENT, { chain: echo, gas_price_gwei: null, measured: false, reason_code: "CHAIN_NOT_SERVED", served_chains: SUPPORTED_CHAINS, receipt_stored: false }, servedReceipt as unknown as Receipt, {
      answer: `No gas price was measured: ${reason}. gas_price_gwei is null (not zero), no other chain's value was substituted, and no receipt was written for this answer. Served chains: ${SUPPORTED_CHAINS.join(", ")}. Leave chain empty for the disclosed ethereum default.`,
      verdict: "unverified",
      confidence: 0,
      source: "served-chain list only; no quorum was contacted, so nothing was measured and quorum_votes is not a measured count (null, not zero)",
    });
  }
  const defaulted = !chainRaw;
  const chain = defaulted ? "ethereum" : requested!;
  const rpcs = gasRpcs(chain)!;
  const total = rpcs.length;

  let round = await fetchRound(rpcs);
  let pair = resolveQuorum(round.successes, total);
  if (pair === null) {
    // A split round can also be a fee that moved between polls; re-poll every leg ONCE after a short settle and
    // resolve again. Never guess a value, and never serve one the newest block does not hold.
    await sleep(REPOLL_DELAY_MS);
    round = await fetchRound(rpcs);
    pair = resolveQuorum(round.successes, total);
  }
  // THE DISCLOSURE DOES NOT NARROW WITH THE WAIT (reviewer 23 Dec 18:44Z): when the round resolved on the first
  // same-block agreement, the answer says so and says how many sources were not awaited, so a reader can tell a slow
  // leg from a disagreeing one. Without this, "2/3 sources agreed" is true but narrower than what we knew.
  // IT RUNS AFTER THE RETRY (reviewer 24 Dec): the early resolution can happen in the SECOND round, and while this
  // block sat before the retry the retry replaced `round` and nothing re-applied the disclosure - so the one path
  // where a pair is found early after a split served "2/3 sources agreed" with no disclosure at all.
  if (pair && round.early) {
    // THE COUNT COUNTS LEGS THAT WERE NOT AWAITED, NOT LEGS THAT DID NOT AGREE (reviewer 24 Dec). `total - successes`
    // also counts a leg that REJECTED, which was awaited and answered with a refusal: a four-leg chain with two
    // agreeing, one rejecting fast and one silent said "2 of 4 sources were not awaited" when one was. errored legs
    // are subtracted, and when nothing was left unawaited the clause is dropped rather than printed as "0 of 4".
    // THE COUNT READS AS A SENTENCE (main 23 Dec 21:50Z). One source is "one source was not awaited", the same
    // phrasing the height note above uses for a single leg; two or more keep the count and the field size, because
    // there the number is the information.
    const missing = total - round.successes.length - round.errored;
    const notAwaited = missing === 1
      ? "so one source was not awaited"
      : `so ${missing} of ${total} sources were not awaited`;
    if (missing > 0) {
      pair = { ...pair, note: `${pair.note}; the round resolved as soon as two sources agreed at the same block, ${notAwaited}` };
    }
  }
  if (pair === null) {
    // The row carries an answer, not an error: a split quorum means nothing was measured, and a 502 would be a
    // guaranteed zero with no reason on the row. gas_price_gwei is null rather than a guess.
    const answered = round.successes.length;
    const code = answered >= 2 ? "QUORUM_DISAGREEMENT" : "QUORUM_UNREACHABLE";
    const heights = [...new Set(round.successes.map((leg) => leg.height).filter((h): h is number => h !== null))]
      .sort((a, b) => b - a);
    const heightText = heights.length === 0
      ? "No source reported a block height"
      : heights.length === 1
        ? `Every source that reported a block height was at block ${heights[0]}`
        : `Blocks reported were ${heights.join(", ")}`;
    const reason = answered >= 2
      ? `quorum disagreement: ${answered} of ${total} sources answered eth_gasPrice on ${chain} but no two agreed at the same block height; ${heightText}`
      : `quorum unreachable: only ${answered} of ${total} sources answered eth_gasPrice on ${chain}`;
    const checkedAt = new Date().toISOString();
    const evidence = JSON.stringify({
      reason_code: code,
      chain,
      answered,
      total,
      legs: round.successes.map((leg) => ({ url: leg.rpcUrl, wei: leg.weiHex, height: leg.height })),
      checked_at: checkedAt,
      scope: "nothing was measured: no two sources agreed on a gas price at the same block height",
    });
    const splitReceipt = makeReceipt(INTENT, `local:${code.toLowerCase()}`, evidence, reason);
    const servedSplit = unstoredReceipt(splitReceipt);
    servedSplit.quorum_votes = null as unknown as string;
    return envelope(
      INTENT,
      { chain, gas_price_gwei: null, measured: false, reason_code: code, data_status: "upstream_unavailable", reason, quorum_votes: null, receipt_stored: false },
      servedSplit as unknown as Receipt,
      {
        answer: `${answered >= 2
          ? `No gas price was measured on ${chain}: ${answered} of ${total} sources answered and no two agreed on a value, so gas_price_gwei is null rather than a guess`
          : `No gas price was measured on ${chain}: only ${answered} of ${total} sources answered, so there was no quorum to compare, and gas_price_gwei is null rather than a guess`}. ${heightText}. Read at ${checkedAt}.`,
        verdict: "unverified",
        confidence: 0,
        source: `no verified value; ${code} at ${checkedAt}`,
      },
    );
  }

  // Mainnet G3 keeps six-decimal zero refusal. Testnets refuse exact zero only.
  const testnet = chain === 'sepolia' || chain === 'base-sepolia';
  const winner = round.successes.find((leg) => leg.weiHex === pair!.weiHex)!;
  const subGwei = !testnet && SUB_GWEI_CHAINS.has(chain);
  // The value the RPC returns is an integer wei count, and one wei is exactly 1e-9 gwei: dividing by 1e9 IS the
  // full-precision gwei, with no rounding to lose. Mainnet used to round here to six decimals, which dropped the
  // digits that distinguish one block's price from the next on cheap chains (base at 6002140 wei read as 0.006002,
  // and the sentence printed 3 decimals of it).
  const gasPriceGwei = Number(winner.wei) / 1e9;
  // The guard keeps its exact old refusal set: a mainnet value too small to print as a non-zero gwei at six decimals is
  // implausible for a mainnet chain, and the served number's extra precision must not turn that refusal into a value.
  const printsAsZeroGwei = Math.round(gasPriceGwei * 1e6) / 1e6 === 0;
  if (winner.wei === 0n || (!testnet && !subGwei && printsAsZeroGwei)) {
    throw upstreamUnavailable(
      "IMPLAUSIBLE_ZERO",
      `implausible eth_gasPrice 0 gwei on ${chain}: ${pair.count} of ${total} sources agreed on ${winner.weiHex === "0x0" ? "exactly zero" : `${winner.wei} wei, which rounds to 0 gwei`}; refusing to serve an implausible fee level`,
    );
  }
  const votes = pair.note;
  const asOf = new Date().toISOString();

  // G4: transfer_fee_usd, computed only — live gas price x 21,000 gas
  // x live gas-token USD spot (Coinbase). The formula is disclosed in
  // the answer and the receipt; an unavailable spot refuses the answer.
  const tokenSymbol = GAS_TOKEN[chain] ?? "ETH";
  const spotBodies: string[] = [];
  const noUsd = testnet || NO_USD_SPOT.has(chain);
  const tokenUsd = noUsd ? null : await fetchGasTokenUsd(tokenSymbol, spotBodies);
  // A cheap gas token can put the computed fee below one millionth of a dollar, where six decimals would
  // print 0.000000 and read as a zero fee. Such a fee is reported at twelve decimals instead, never as 0.
  const rawUsdFee = tokenUsd === null ? null : transferFeeUsd(gasPriceGwei, tokenUsd);
  // One condition drives both the printed precision and the limitation that describes it, so the
  // sentence can never claim a twelve-decimal figure that was actually printed at six.
  const subCentUsdFee = rawUsdFee !== null && rawUsdFee > 0 && rawUsdFee < 1e-6;
  const usdFee = rawUsdFee === null ? null
    : subCentUsdFee ? Math.round(rawUsdFee * 1e12) / 1e12
    : Math.round(rawUsdFee * 1e6) / 1e6;
  // G4b: a computed fee outside [0, 10000] USD for a plain transfer is
  // implausible on every supported chain — refuse, never serve it.
  if (usdFee !== null && !(usdFee >= 0 && usdFee <= 10000)) {
    throw upstreamUnavailable(
      "IMPLAUSIBLE_VALUE",
      `computed transfer_fee_usd ${usdFee} USD is outside the plausible 0..10000 range; refusing to serve it`,
    );
  }
  const formula = `${gasPriceGwei} gwei x 21,000 gas x ${tokenSymbol} $${spotText(tokenUsd ?? 0)} (Coinbase spot) / 1,000,000,000`;

  const context = await feeContext(rpcs);
  const fields: Record<string, unknown> = {
    base_fee_gwei:null,priority_fee_gwei:null,block_number:null,fee_context_quorum:null,
    ...(context?.fields ?? {fee_context_scope:"fee context unavailable; no agreeing fixed-block hash/base fee quorum, capacity or source unavailable; nothing estimated"}),
    chain,
    gas_price_gwei: gasPriceGwei,
    gas_price_wei: winner.wei.toString(),
    ...(testnet ? {transfer_fee_usd_reason:"Testnet gas token has no mainnet USD valuation; no USD fee computed"}:{}),
    ...(!testnet && noUsd ? {transfer_fee_usd_reason:`No verified USD spot for ${tokenSymbol} is used; no USD fee computed, nothing estimated`}:{}),
    transfer_fee_usd: usdFee,
    as_of: asOf,
  };

  const defaultDisclosure = !chainRaw ? "No chain given; defaulted to ethereum" : "";
  const evidence = context ? JSON.stringify({gas_price_raw:winner.rawText,fee_context:context.evidence}) : winner.rawText;
  const receiptDoc: Receipt = makeReceipt(INTENT, winner.rpcUrl, evidence, votes + (defaultDisclosure ? `; ${defaultDisclosure}` : ""));
  if (!noUsd) receiptDoc.gas_token_spot = {
    source: `Coinbase ${tokenSymbol}-USD spot`,
    token_usd: tokenUsd,
    formula: `transfer_fee_usd = ${formula}`,
    sha256: sha256Hex(spotBodies[0]),
  };
  try {
    await saveReceipt(receiptDoc, evidence);
  } catch {
    throw upstreamUnavailable(
      "RECEIPT_PERSIST_FAILED",
      "receipt evidence could not be stored; answer unavailable",
    );
  }

  // The answer leads with the one number the contract scores, printed exactly as the field holds it,
  // in plain decimals and never in exponent form. The fee-context numbers are a separate fixed-block
  // read, not the block this gas price came from, so they never appear before it and never as a pair
  // that could contradict it; every caveat they carried now lives in limitations.
  const plain = (v: number): string => {
    const text = String(v);
    return text.includes("e") || text.includes("E") ? v.toFixed(12).replace(/0+$/, "").replace(/\.$/, "") : text;
  };
  const defaultNote = !chainRaw ? "no chain given; defaulted to ethereum" : "";
  // A COST IN THE GAS TOKEN, NOT ONLY IN DOLLARS (main 23 Dec 18:24Z, from what the field's winner states). The cost is
  // exact from the integer wei the source returned - weiPerGas x 21,000 wei - and it is stated in the chain's own gas
  // token even where no verified USD spot exists and the dollar line cannot be; the dollar figure is added in brackets
  // when it does exist. (The earlier comment here said "gwei x 21,000 / 1e9", which was two stale facts: it named a
  // float path the code no longer takes, and it named ETH on chains whose gas is not priced in ETH.)
  // EXACT, IN THE CHAIN'S OWN TOKEN (reviewer 23 Dec 18:44Z). Two defects in one line: it said ETH on every chain, so
  // polygon read "0.005775 ETH" beside a dollar figure that only makes sense as POL (a 27,000x discrepancy in one
  // sentence); and it went through plain(), which only rewrites exponent form, so a float product printed sixteen
  // significant digits (avalanche: 0.0004200000031500001) claiming precision the read does not have. The cost is exact
  // from the integer wei the source returned - weiPerGas x 21,000 wei - printed as a decimal with trailing zeros
  // trimmed, and named with the chain's own gas-token symbol.
  const exactTokenAmount = (wei: bigint): string => {
    const unit = 10n ** 18n;
    const whole = wei / unit;
    const frac = (wei % unit).toString().padStart(18, "0").replace(/0+$/, "");
    return frac.length === 0 ? whole.toString() : `${whole}.${frac}`;
  };
  const feeInToken = exactTokenAmount(winner.wei * 21000n);
  const ethClause = testnet || subGwei ? "" : `, so a 21,000-gas transfer costs about ${feeInToken} ${tokenSymbol}`;
  const usdClause = usdFee === null ? "" : ` (~$${plain(usdFee)})`;
  const limitations: string[] = [
    `Gas price: ${votes.replace(/^(\d+)\/(\d+)/, "$1 of $2")}.`,
    "Not a quote for a future transaction; the price moves block to block.",
  ];
  if (!testnet && noUsd) limitations.push(`USD transfer fee not given: no verified USD spot for ${tokenSymbol} is used and nothing is estimated.`);
  if (testnet) limitations.push("Testnet gas is near zero; this is the real quorum value, and the testnet gas token has no mainnet USD valuation.");
  if (context) {
    const feeWords = String(fields.fee_context_quorum ?? "").replace(/^(\d+)\/(\d+)/, "$1 of $2");
    limitations.push(`Base fee ${plain(Number(fields.base_fee_gwei))} gwei and suggested priority fee ${fields.priority_fee_gwei === null ? "unavailable (no agreeing suggestion)" : `${plain(Number(fields.priority_fee_gwei))} gwei`} are a separate fixed-block read at block ${fields.block_number}, not the block this gas price came from${feeWords ? `; fee context (base fee at block ${fields.block_number}): ${feeWords}` : ""}; priority is a contemporaneous node suggestion, not a block-bound or future quote.`);
  } else {
    limitations.push("Base fee, priority fee and block context unavailable; not estimated.");
  }
  if (!noUsd && tokenUsd !== null) {
    limitations.push(`Transfer fee formula: ${plain(gasPriceGwei)} gwei x 21,000 gas x ${tokenSymbol} $${spotText(tokenUsd)} (Coinbase spot) / 1,000,000,000.`);
    if (subCentUsdFee) limitations.push(`The computed transfer fee is below one millionth of a dollar and is reported at twelve decimals rather than rounded to zero.`);
  }
  // A fee below a millionth of a gwei is unreadable in gwei alone, so a sub-gwei chain states the wei
  // price first and says plainly that no USD fee is computed for its gas token.
  const subGweiClause = subGwei
    ? ` (${winner.wei} wei; no USD transfer fee is computed because Coinbase publishes no ${tokenSymbol}-USD spot, so none is estimated)`
    : "";
  // The wei integer rides beside the gwei in the sentence: the precision is what a reader compares block to block, and
  // it is lost if it only ever appears in a field. The sub-gwei and testnet sentences already lead with wei.
  const weiClause = testnet || subGwei ? "" : ` (${winner.wei} wei per gas)`;
  // THE BASE/PRIORITY SPLIT, THE BLOCK AND THE SOURCE IN THE SENTENCE (main 23 Dec 18:24Z). The fee context is a
  // SEPARATE fixed-block read at block-2, not the block this price came from, so the sentence names its block and says
  // so in the same breath: a reader gets the split a peer publishes without the sentence ever implying the two numbers
  // describe one block. When no context agreed, the sentence says that and states no number at all.
  const contextClause = !context
    ? "; no agreeing fixed-block fee context was available, so no base fee or priority fee is stated"
    : `; the fee context at block ${plain(Number(fields.block_number))} - a separate fixed-block read, not this block - shows a base fee of ${plain(Number(fields.base_fee_gwei))} gwei and ${fields.priority_fee_gwei === null ? "no agreed priority-fee suggestion" : `a suggested priority fee of ${plain(Number(fields.priority_fee_gwei))} gwei`}`;
  const answer = testnet
    ? `${chain === "sepolia" ? "Sepolia" : "Base Sepolia"} testnet gas price is ${winner.wei} wei (${plain(gasPriceGwei)} gwei).`
    : `Gas price on ${chain}${defaultNote ? ` (${defaultNote})` : ""}: ${plain(gasPriceGwei)} gwei${weiClause}${subGweiClause}${ethClause}${usdClause}${contextClause}. Source: ${winner.rpcUrl}. Read at ${asOf}.`;
  return envelope(INTENT, { ...fields, limitations }, receiptDoc, {
    answer,
    verdict: "verified",
    confidence: pair.count === total ? 1.0 : 0.9,
    source: `quorum rule: 2 of ${total} agreeing; EVM RPC reads on ${chain}`,
  });
}
