// Bitcoin mainnet confirmed balance of one address, from two independent keyless Esplora indexes that must agree.
// Address validation is local (base58check and BIP173/BIP350 bech32), before any network call. Confirmed balance is
// chain_stats funded minus spent in satoshis (BigInt); the mempool is ignored. Fails closed: any source error, a
// persistent disagreement, or a rate limit is a disclosed 502, never a guessed balance. 15 s cache and single-flight
// per address, one request per source per read, one gated retry after 400 ms only when both answered but differ.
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
interface Leg { base: string; url: (address: string) => string; parse: (body: string, address: string) => { sats: bigint; txCount: number | null } | undefined }

const esploraLeg = (base: string): Leg => ({
  base,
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
  url: (address) => `https://blockchain.info/q/addressbalance/${address}?confirmations=1`,
  parse: (body) => {
    const t = body.trim();
    if (!/^\d{1,20}$/.test(t)) return undefined;
    return { sats: BigInt(t), txCount: null };
  },
};
export const BITCOIN_LEGS: readonly Leg[] = [esploraLeg("https://blockstream.info/api"), esploraLeg("https://mempool.space/api"), blockchainInfoLeg];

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
}

/** Closed-list label line. Never an address, amount or URL. */
function logOutcome(agree: boolean, repoll: boolean, failure: BitcoinFailureClass | undefined): void {
  try {
    console.warn(JSON.stringify({ event: "bitcoin_balance_outcome", agree, repoll, ...(failure === undefined ? {} : { failure_class: failure }) }));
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
  let repoll = false;
  let rs = await pollAll(address, d);
  let group = agreeingGroup(rs);
  if (!group) {
    if (rs.filter((r) => r.ok).length < 2) return unreachable(rs, false);
    repoll = true;
    await d.sleepFn(BITCOIN_RETRY_DELAY_MS);
    rs = await pollAll(address, d);
    group = agreeingGroup(rs);
    if (!group) {
      const ok = rs.filter((r): r is SourceReading & { ok: true } => r.ok);
      if (ok.length < 2) return unreachable(rs, true);
      // A disagreement is a finding, so the answer carries it: each source's number and the spread between them, never
      // one of the values presented as the balance.
      const detail = ok.map((r) => `${new URL(r.leg.base).hostname} ${r.sats.toString()}`).join(", ");
      const vals = ok.map((r) => r.sats).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      logOutcome(false, true, "mismatch");
      throw upstreamUnavailable("QUORUM_DISAGREEMENT", `the Bitcoin sources gave different confirmed balances twice, ${(vals[vals.length - 1] - vals[0]).toString()} sats apart (${detail}); no balance certified`);
    }
  }
  logOutcome(true, repoll, undefined);
  const answered = rs.filter((r): r is SourceReading & { ok: true } => r.ok);
  return {
    address,
    sats: group.sats,
    repoll,
    fetchedAt: new Date(d.nowFn()).toISOString(),
    readings: answered.map((r) => ({ url: r.leg.url(address), confirmed_sats: r.sats.toString(), tx_count: r.txCount })),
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
