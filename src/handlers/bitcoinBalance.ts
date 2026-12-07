// Bitcoin mainnet confirmed balance of one address, from three keyless sources that are compared on satoshis.
// Address validation is local (base58check and BIP173/BIP350 bech32), before any network call. Confirmed balance is
// chain_stats funded minus spent in satoshis (BigInt); the mempool is ignored. Two legs that agree to the satoshi are a
// quorum and the answer says which pair ran. A leg that failed is retried once after a short backoff, because a rate
// limit is the common failure and the number is worth a second ask. When exactly one leg answers after that, the figure
// is served as single_source - named, with a lower confidence and the silent legs recorded - rather than refused, so a
// number that exists is never thrown away as a 502. Two legs that disagree still refuse, because there is no number to
// certify. 15 s cache and single-flight per address.
import { createHash } from "node:crypto";
import { upstreamUnavailable } from "../core/errors";
import { base58Decode } from "./solanaRpc";

/** Three legs, two of which must agree to the satoshi. The third is not an Esplora index: it publishes the same
 * quantity - a confirmed balance in satoshis - through a different shape, so it gets its own parser and the comparison
 * happens on satoshis, never on a response. Two healthy legs out of three is what a quorum is for; when only one answers
 * there is no quorum and the answer says so. */
export const BITCOIN_SOURCES: readonly string[] = ["https://blockstream.info/api", "https://mempool.space/api", "https://blockchain.info"];
const HTTP_TIMEOUT_MS = 4500;
export const BITCOIN_RETRY_DELAY_MS = 400;
/** The same 9.0 s ceiling the wallet handler honours for a read that has to touch upstreams. A retry is only worth
 * starting when the budget left can pay for the backoff AND a whole second poll inside that ceiling; otherwise the
 * retry would turn a served answer into a timeout, which is worse than the single-source floor it is meant to avoid. */
export const BITCOIN_REQUEST_BUDGET_MS = 9000;
export const BITCOIN_CACHE_MS = 15000;

// ---- Address validation -----------------------------------------------------------------------------------------

const sha256 = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();

function validBase58Check(s: string): boolean {
  if (!/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) return false;
  const raw = base58Decode(s);
  if (raw === undefined || raw.length !== 25) return false;
  const version = raw[0];
  if (version !== 0x00 && version !== 0x05) return false;
  const sum = sha256(sha256(raw.subarray(0, 21))).subarray(0, 4);
  return Buffer.compare(sum, Buffer.from(raw.subarray(21))) === 0;
}

const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
function convertBits(data: number[], from: number, to: number): number[] | undefined {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & ((1 << to) - 1)); }
    acc &= (1 << bits) - 1;
  }
  if (bits >= from || (acc << (to - bits)) & ((1 << to) - 1)) return undefined;
  return out;
}

/** Mainnet segwit address: witness v0 (bech32, 20 or 32 byte program) or v1 (bech32m, 32 byte program). */
function validBech32(s: string): boolean {
  if (s.length < 14 || s.length > 90) return false;
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return false;
  const a = s.toLowerCase();
  if (!a.startsWith("bc1")) return false;
  const body = a.slice(3);
  if (body.length < 7) return false;
  const data: number[] = [];
  for (const ch of body) { const i = B32.indexOf(ch); if (i < 0) return false; data.push(i); }
  const hrpExp = [3, 3, 0, 2, 3]; // "bc" expanded
  const m = polymod([...hrpExp, ...data]);
  const version = data[0];
  const program = convertBits(data.slice(1, -6), 5, 8);
  if (program === undefined) return false;
  if (version === 0) return m === 1 && (program.length === 20 || program.length === 32);
  if (version === 1) return m === 0x2bc830a3 && program.length === 32;
  return false;
}

/** The canonical address string (bech32 lower-cased, base58 unchanged), or undefined for anything not a valid mainnet address. */
export function parseBitcoinAddress(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (/^[13]/.test(raw)) return validBase58Check(raw) ? raw : undefined;
  if (/^bc1/i.test(raw)) return validBech32(raw) ? raw.toLowerCase() : undefined;
  return undefined;
}

// ---- Source reads -------------------------------------------------------------------------------------------------

export type BitcoinFailureClass = "rate_limited" | "http_error" | "mismatch" | "other";
type Reading = { ok: true; sats: bigint; txCount: number | null } | { ok: false; failure: "rate_limited" | "http_error" | "other" };
type SourceReading = Reading & { leg: Leg };

/** One source of the confirmed balance. A leg knows how to ask for it and how to read its answer into satoshis; nothing
 * else in the quorum knows what a leg's response looks like. */
interface Leg { base: string; url: (address: string) => string; parse: (body: string, address: string) => { sats: bigint; txCount: number | null } | undefined;
  /** Which question the leg answers. A balance is the UTXO set, not every output ever paid to the hash160:
   * blockchain.info's /q/addressbalance sums all received outputs, so on an address carrying a coinbase output
   * the UTXO set excludes (the genesis 50 BTC among them) it answers a larger number. Only a leg that answers
   * the UTXO question may be served as the balance. */
  question: "utxo" | "all_received" }

const esploraLeg = (base: string): Leg => ({
  base,
  question: "utxo",
  url: (address) => `${base}/address/${address}`,
  parse: (body, address) => {
    const b = JSON.parse(body) as Record<string, unknown>;
    const stats = b.chain_stats as Record<string, unknown> | undefined;
    const funded = stats?.funded_txo_sum, spent = stats?.spent_txo_sum, txs = stats?.tx_count;
    if (b.address !== address) return undefined;
    for (const v of [funded, spent, txs]) if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return undefined;
    const sats = BigInt(funded as number) - BigInt(spent as number);
    return sats < 0n ? undefined : { sats, txCount: txs as number };
  },
});
/** The same quantity, another shape: a bare integer of confirmed satoshis. It publishes no transaction count, and an
 * absent count is null here, never a zero that would read like a measurement. */
const blockchainInfoLeg: Leg = {
  base: "https://blockchain.info",
  // The same question the two Esplora legs answer: /unspent lists the unspent outputs and the balance is their
  // sum. /q/addressbalance sums every output ever paid to the hash160, which is a different quantity and not
  // comparable with the other two legs, so it is not used.
  url: (address) => `https://blockchain.info/unspent?active=${encodeURIComponent(address)}&confirmations=1`,
  question: "utxo",
  parse: (body) => {
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return undefined; }
    const outs = (parsed as { unspent_outputs?: unknown })?.unspent_outputs;
    if (!Array.isArray(outs)) return undefined;
    let sats = 0n;
    for (const out of outs) {
      const value = (out as { value?: unknown })?.value;
      // A value that is not a safe non-negative integer makes the whole leg unreadable: summing a subset would
      // serve a number the UTXO set does not support.
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
      sats += BigInt(value);
    }
    return { sats, txCount: null };
  },
};
export const BITCOIN_LEGS: readonly Leg[] = [esploraLeg("https://blockstream.info/api"), esploraLeg("https://mempool.space/api"), blockchainInfoLeg];
/** Esplora-compatible mirrors asked only when fewer than two of the primary legs answered. On 2026-12-07 both
 * primary Esplora legs were down at once and the read could only serve blockchain.info alone; these keep a second
 * UTXO-set answer available. They are the same implementation as mempool.space, so a pair with it is not described
 * as crossing implementations, and they are never asked when the primaries already agree. */
export const BITCOIN_SPARE_LEGS: readonly Leg[] = [esploraLeg("https://mempool.emzy.de/api"), esploraLeg("https://mempool.ninja/api")];

async function readSource(leg: Leg, address: string, fetchImpl: typeof fetch): Promise<SourceReading> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetchImpl(leg.url(address), { headers: { accept: "application/json" }, signal: controller.signal });
    // A leg that refuses us is unhealthy, not absent: 429 and 403 are their own class, and the answer distinguishes them
    // from a leg that could not be reached at all.
    if (res.status === 429 || res.status === 403) return { ok: false, failure: "rate_limited", leg };
    if (!res.ok) return { ok: false, failure: "http_error", leg };
    const parsed = leg.parse(await res.text(), address);
    if (!parsed) return { ok: false, failure: "other", leg };
    return { ok: true, sats: parsed.sats, txCount: parsed.txCount, leg };
  } catch {
    return { ok: false, failure: "other", leg };
  } finally {
    clearTimeout(timer);
  }
}

export interface BitcoinDeps { fetchImpl?: typeof fetch; sleepFn?: (ms: number) => Promise<void>; nowFn?: () => number }
export interface BitcoinRead {
  address: string;
  sats: bigint;
  repoll: boolean;
  fetchedAt: string;
  readings: { url: string; confirmed_sats: string; tx_count: number | null }[];
  /** How many legs were actually asked, primaries plus any spares: the denominator the answer reports. */
  legs_asked: number;
  /** True when exactly one leg answered: the figure is that leg's confirmed balance, not a quorum. */
  single_source: boolean;
  /** Every leg that did not answer, with the class of its failure, so the receipt records who was asked and who was not. */
  sources_unanswered: { url: string; failure: BitcoinFailureClass }[];
  /** True when the retry was skipped because the request budget could not pay for it: the read answered on what it had. */
  retry_skipped_for_budget: boolean;
  /** What the FIRST poll's answering legs reported, when a repoll followed. A leg that contradicted the served figure on
   * the first poll and then failed to answer on the repoll must not disappear from the record: the served number is one
   * of several that disagreed, and the receipt and the answer both say so. */
  prior_readings: { url: string; confirmed_sats: string; tx_count: number | null }[];
}

/** Closed-list label line. Never an address, amount or URL. */
function logOutcome(agree: boolean, repoll: boolean, failure: BitcoinFailureClass | undefined, singleSource = false): void {
  try {
    console.warn(JSON.stringify({ event: "bitcoin_balance_outcome", agree, repoll, ...(singleSource ? { single_source: true } : {}), ...(failure === undefined ? {} : { failure_class: failure }) }));
  } catch {}
}

async function pollAll(address: string, d: Required<BitcoinDeps>): Promise<SourceReading[]> {
  return Promise.all(BITCOIN_LEGS.map((leg) => readSource(leg, address, d.fetchImpl)));
}

/** The satoshi value at least two legs agree on. Two is a quorum; one leg on its own never is, whatever it says. */
function agreeingGroup(rs: SourceReading[]): { sats: bigint; members: (SourceReading & { ok: true })[] } | undefined {
  const ok = rs.filter((r): r is SourceReading & { ok: true } => r.ok);
  const bySats = new Map<string, (SourceReading & { ok: true })[]>();
  for (const r of ok) { const k = r.sats.toString(); const g = bySats.get(k); if (g) g.push(r); else bySats.set(k, [r]); }
  for (const g of bySats.values()) if (g.length >= 2) return { sats: g[0].sats, members: g };
  return undefined;
}

async function readUncached(address: string, d: Required<BitcoinDeps>): Promise<BitcoinRead> {
  const failures = (rs: SourceReading[]) => {
    const failed = rs.filter((r): r is SourceReading & { ok: false } => !r.ok);
    const rateLimited = failed.filter((x) => x.failure === "rate_limited").length;
    return { answered: rs.length - failed.length, rateLimited, unreachable: failed.length - rateLimited };
  };
  const unreachable = (rs: SourceReading[], repoll: boolean): never => {
    const c = failures(rs);
    logOutcome(false, repoll, c.rateLimited > 0 ? "rate_limited" : "other");
    throw upstreamUnavailable("QUORUM_UNREACHABLE",
      `quorum unreachable: ${c.answered} of ${rs.length} Bitcoin sources gave a confirmed balance and two must agree (${c.rateLimited} rate-limited, ${c.unreachable} unreachable or unusable)`);
  };
  const startedAt = d.nowFn();
  // The retry is a whole extra poll, so it only runs when the ceiling can still pay for the backoff and that poll.
  let budgetSkipped = false;
  const canRetry = (): boolean => BITCOIN_REQUEST_BUDGET_MS - (d.nowFn() - startedAt) > BITCOIN_RETRY_DELAY_MS + HTTP_TIMEOUT_MS;
  let repoll = false;
  let rs = await pollAll(address, d);
  // The first poll's answers are kept before any repoll replaces them.
  const firstPoll = rs;
  let group = agreeingGroup(rs);
  if (!group && !canRetry()) {
    budgetSkipped = true;
  } else if (!group) {
    repoll = true;
    await d.sleepFn(BITCOIN_RETRY_DELAY_MS);
    // Fewer than two legs answered, so nothing can be compared yet: only the legs that failed are asked again, and the
    // ones that already answered are kept as they are. A rate limit is the failure this retry exists for.
    rs = rs.filter((r) => r.ok).length < 2
      ? await Promise.all(rs.map((r) => (r.ok ? Promise.resolve(r) : readSource(r.leg, address, d.fetchImpl))))
      : await pollAll(address, d);
    group = agreeingGroup(rs);
  }
  // Fewer than two answers after the retry: ask the Esplora-compatible spares, so a pair of primary legs being
  // down at once does not leave the intent with a single-source answer when a second UTXO-set answer exists.
  if (rs.filter((r) => r.ok).length < 2 && canRetry()) {
    const spares = await Promise.all(BITCOIN_SPARE_LEGS.map((leg) => readSource(leg, address, d.fetchImpl)));
    rs = [...rs, ...spares];
    if (!group) group = agreeingGroup(rs);
  }
  const legsAsked = rs.length;
  const okLegs = rs.filter((r): r is SourceReading & { ok: true } => r.ok);
  const unanswered = rs.filter((r): r is SourceReading & { ok: false } => !r.ok)
    .map((r) => ({ url: r.leg.url(address), failure: r.failure }));
  const priorReadings = (repoll ? firstPoll : []).filter((r): r is SourceReading & { ok: true } => r.ok)
    .map((r) => ({ url: r.leg.url(address), confirmed_sats: r.sats.toString(), tx_count: r.txCount }));
  if (!group) {
    if (okLegs.length === 0) return unreachable(rs, repoll);
    if (okLegs.length >= 2) {
      // A disagreement is a finding, so the answer carries it: each source's number and the spread between them, never
      // one of the values presented as the balance.
      const detail = okLegs.map((r) => `${new URL(r.leg.base).hostname} ${r.sats.toString()}`).join(", ");
      const vals = okLegs.map((r) => r.sats).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      logOutcome(false, true, "mismatch");
      throw upstreamUnavailable("QUORUM_DISAGREEMENT", `the Bitcoin sources gave different confirmed balances twice, ${(vals[vals.length - 1] - vals[0]).toString()} sats apart (${detail}); no balance certified`);
    }
    // One leg answered and the retry did not produce a second. A leg that answers a different question than the
    // balance is not served at all: its number is not the UTXO set, and a confident number that the other legs would
    // contradict is worse than a named refusal.
    if (okLegs[0].leg.question !== "utxo") {
      logOutcome(false, repoll, "other");
      throw upstreamUnavailable("BALANCE_QUESTION_MISMATCH",
        `the only Bitcoin source that answered reports every output ever received, not the unspent set, so its figure is not this address's balance and is not served; no balance is claimed`);
    }
    // The figure that exists is served, labelled for what it is: one source, named, no agreement claimed, and the
    // legs that stayed silent recorded beside it.
    logOutcome(false, repoll, unanswered[0]?.failure, true);
    return {
      address,
      sats: okLegs[0].sats,
      repoll,
      fetchedAt: new Date(d.nowFn()).toISOString(),
      readings: okLegs.map((r) => ({ url: r.leg.url(address), confirmed_sats: r.sats.toString(), tx_count: r.txCount })),
      single_source: true,
      legs_asked: legsAsked,
      sources_unanswered: unanswered,
      retry_skipped_for_budget: budgetSkipped,
      prior_readings: priorReadings,
    };
  }
  logOutcome(true, repoll, undefined);
  return {
    address,
    sats: group.sats,
    repoll,
    fetchedAt: new Date(d.nowFn()).toISOString(),
    readings: okLegs.map((r) => ({ url: r.leg.url(address), confirmed_sats: r.sats.toString(), tx_count: r.txCount })),
    single_source: false,
    legs_asked: legsAsked,
    sources_unanswered: unanswered,
    retry_skipped_for_budget: budgetSkipped,
    prior_readings: priorReadings,
  };
}

const cache = new Map<string, { at: number; read: BitcoinRead }>();
const inflight = new Map<string, Promise<BitcoinRead>>();
export function resetBitcoinCacheForTests(): void { cache.clear(); inflight.clear(); }

/** Confirmed balance from BOTH sources. A hit under 15 s old is served; concurrent callers share one read. Failures are not cached. */
export async function readBitcoinBalance(address: string, deps: BitcoinDeps = {}): Promise<BitcoinRead> {
  const d: Required<BitcoinDeps> = {
    fetchImpl: deps.fetchImpl ?? fetch,
    sleepFn: deps.sleepFn ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
    nowFn: deps.nowFn ?? Date.now,
  };
  const now = d.nowFn();
  const hit = cache.get(address);
  if (hit !== undefined && now - hit.at >= 0 && now - hit.at < BITCOIN_CACHE_MS) return hit.read;
  const running = inflight.get(address);
  if (running !== undefined) return running;
  const p = readUncached(address, d)
    .then((read) => { cache.set(address, { at: d.nowFn(), read }); return read; })
    .finally(() => { inflight.delete(address); });
  inflight.set(address, p);
  return p;
}
