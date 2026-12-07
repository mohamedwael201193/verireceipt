// Solana helpers for WALLET_BALANCE_CHECK_GENERAL: base58, the associated token
// account (ATA) address, and keyless JSON-RPC reads at finalized commitment.
// No dependency: node:crypto for SHA-256, BigInt for the ed25519 curve test.

import { createHash } from "node:crypto";
import { SOLANA_RPCS } from "../config/chains";
import { upstreamUnavailable } from "../core/errors";

export const SOLANA_SOURCES: readonly string[] = SOLANA_RPCS;


const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map([...B58].map((c, i) => [c, i]));

/** Decode base58 to bytes; undefined when a character is outside the alphabet. */
export function base58Decode(s: string): Uint8Array | undefined {
  let n = 0n;
  for (const ch of s) {
    const v = B58_INDEX.get(ch);
    if (v === undefined) return undefined;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
  let zeros = 0;
  for (const ch of s) { if (ch === "1") zeros++; else break; }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...bytes.reverse()]);
}

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = "1" + out; else break; }
  return out;
}

/** A Solana account address: base58 text of 32 to 44 characters that decodes to exactly 32 bytes. */
export function parseSolanaAddress(raw: string): Uint8Array | undefined {
  if (raw.length < 32 || raw.length > 44) return undefined;
  const bytes = base58Decode(raw);
  return bytes !== undefined && bytes.length === 32 ? bytes : undefined;
}

const P = 2n ** 255n - 19n;
const D = (-121665n * modPow(121666n, P - 2n, P)) % P;
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n; let b = ((base % mod) + mod) % mod; let e = exp;
  while (e > 0n) { if (e & 1n) r = (r * b) % mod; b = (b * b) % mod; e >>= 1n; }
  return r;
}

/** True when 32 bytes decode to a point on the ed25519 curve (a real key, so never a program-derived address). */
export function isOnEd25519Curve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * modPow(v, P - 2n, P)) % P;
  if (x2 === 0n) return true;
  return modPow(x2, (P - 1n) / 2n, P) === 1n;
}

/** findProgramAddress: the first bump from 255 down whose hash is off the curve. */
export function findProgramAddress(seeds: Uint8Array[], programId: Uint8Array): Uint8Array {
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash("sha256");
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.of(bump));
    h.update(programId);
    h.update("ProgramDerivedAddress");
    const out = new Uint8Array(h.digest());
    if (!isOnEd25519Curve(out)) return out;
  }
  throw new Error("no program address found");
}

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_PROGRAM = base58Decode(TOKEN_PROGRAM_ID)!;
const ATA_PROGRAM = base58Decode("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")!;

/** The owner's associated token account for a mint (classic Token program). */
export function associatedTokenAddress(owner: Uint8Array, mint: Uint8Array): string {
  return base58Encode(findProgramAddress([owner, TOKEN_PROGRAM, mint], ATA_PROGRAM));
}

/** Supported tokens. The mints are the issuers' published Solana mint addresses. */
export const SOLANA_TOKENS: Record<string, { mint: string; decimals: number } | null> = {
  SOL: null,
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  USDT: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6 },
};

export type SolanaFailureClass = "rate_limited" | "http_error" | "mismatch" | "no_account" | "other";

/** One source's answer: a base-unit amount, a confirmed missing token account, or a failure of a closed class. */
export type SourceReading =
  | { ok: true; amount: bigint; decimals: number | null; slot: number | null; notFound: false }
  | { ok: true; amount: null; decimals: null; slot: null; notFound: true }
  | { ok: false; failure: "rate_limited" | "http_error" | "other" };

const HTTP_TIMEOUT_MS = 4500;

export interface SplExpectation { owner: string; mint: string; decimals: number }

/**
 * One keyless read at finalized commitment. Native: getBalance. SPL: getAccountInfo (jsonParsed) of the derived
 * associated token account, checked against the expected owner, mint, program and decimals. A null account value
 * is the only thing that counts as "no token account"; every error is a failure, never a zero.
 */
export async function readSource(
  url: string,
  account: string,
  spl: SplExpectation | null,
  fetchImpl: typeof fetch,
): Promise<SourceReading> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const params = spl === null ? [account, { commitment: "finalized" }] : [account, { commitment: "finalized", encoding: "jsonParsed" }];
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: spl === null ? "getBalance" : "getAccountInfo", params }),
      signal: controller.signal,
    });
    if (res.status === 429 || res.status === 403) return { ok: false, failure: "rate_limited" };
    if (!res.ok) return { ok: false, failure: "http_error" };
    const rawText = await res.text();
    const body = JSON.parse(rawText) as Record<string, unknown>;
    if (body.error !== undefined && body.error !== null) return { ok: false, failure: "other" };
    const result = body.result as Record<string, unknown> | undefined;
    const ctx = result?.context as Record<string, unknown> | undefined;
    const slot = typeof ctx?.slot === "number" ? ctx.slot : null;
    const value = result?.value;
    if (spl === null) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { ok: false, failure: "other" };
      // JSON.parse rounds a lamport count above 2^53 (about 9.0M SOL), and the old safe-integer test then refused every
      // account that large as a failed read. The exact integer is taken from the response text instead, and it must
      // be the same number JSON.parse saw.
      const m = /"value"\s*:\s*(\d{1,20})\s*[,}]/.exec(rawText);
      if (m === null || Number(m[1]) !== value) return { ok: false, failure: "other" };
      return { ok: true, amount: BigInt(m[1]), decimals: null, slot, notFound: false };
    }
    if (value === null) return { ok: true, amount: null, decimals: null, slot: null, notFound: true };
    const v = value as Record<string, unknown> | undefined;
    const data = v?.data as Record<string, unknown> | undefined;
    const parsed = data?.parsed as Record<string, unknown> | undefined;
    const info = parsed?.info as Record<string, unknown> | undefined;
    const ta = info?.tokenAmount as Record<string, unknown> | undefined;
    if (
      v === undefined || v === null || v.owner !== TOKEN_PROGRAM_ID || data?.program !== "spl-token" || parsed?.type !== "account" ||
      info?.mint !== spl.mint || info?.owner !== spl.owner || ta === undefined ||
      typeof ta.amount !== "string" || !/^\d{1,20}$/.test(ta.amount) || ta.decimals !== spl.decimals
    ) {
      return { ok: false, failure: "other" };
    }
    return { ok: true, amount: BigInt(ta.amount), decimals: spl.decimals, slot, notFound: false };
  } catch {
    return { ok: false, failure: "other" };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Two-source agreement -------------------------------------------------------------------------------------

export const SOLANA_REPOLL_DELAY_MS = 800;
/** One request per source per second; a call that would have to wait longer than this fails closed instead of queueing. */
export const SOLANA_PACE_MS = 1000;
export const SOLANA_MAX_PACE_WAIT_MS = 3000;
const nextFreeAt = new Map<string, number>();
/** A source that answered 429 or 403 rests here instead of being retried into the same wall. */
export const SOLANA_SOURCE_REST_MS = 30_000;
const restingUntil = new Map<string, number>();
export function resetSolanaPacingForTests(): void { nextFreeAt.clear(); restingUntil.clear(); balanceCache.clear(); inFlight.clear(); }

export interface SolanaDeps { fetchImpl?: typeof fetch; sleepFn?: (ms: number) => Promise<void>; nowFn?: () => number }
export interface SolanaRead {
  amount: bigint;
  decimals: number;
  repoll: boolean;
  /** Derived associated token account for SPL reads, else null. */
  tokenAccount: string | null;
  account: string;
  readings: { url: string; slot: number | null }[];
  noAccount: boolean;
  /** True when this read was served from the 15 s success cache or shared with an identical in-flight read; no upstream request was made for it. */
  cacheHit: boolean;
  /** How many sources answered this read: 2 when both agreed, 1 when one was resting or failed. */
  sourcesAgreed: 1 | 2;
  /** Sources that did not answer this read, with the class they failed at. */
  resting: { url: string; failure: "rate_limited" | "http_error" | "other" }[];
}

/** Closed-list label line. Never an address, mint, amount or URL. */
function logSolanaOutcome(kind: "native" | "spl", agree: boolean, repoll: boolean, failure: SolanaFailureClass | undefined, cacheHit = false): void {
  try {
    console.warn(JSON.stringify({ event: "solana_balance_outcome", kind, agree, repoll, cache_hit: cacheHit, ...(failure === undefined ? {} : { failure_class: failure }) }));
  } catch {}
}

class PaceExceeded extends Error {}

async function paced(url: string, deps: Required<SolanaDeps>): Promise<void> {
  const now = deps.nowFn();
  const at = Math.max(now, nextFreeAt.get(url) ?? 0);
  if (at - now > SOLANA_MAX_PACE_WAIT_MS) throw new PaceExceeded();
  nextFreeAt.set(url, at + SOLANA_PACE_MS);
  if (at > now) await deps.sleepFn(at - now);
}

type Poll = { kind: "failed"; failure: "rate_limited" | "http_error" | "other" } | { kind: "answers"; readings: SourceReading[] };

async function pollBoth(account: string, spl: SplExpectation | null, deps: Required<SolanaDeps>): Promise<Poll> {
  const readings = await Promise.all(
    SOLANA_SOURCES.map(async (url): Promise<SourceReading> => {
      // A source inside its rest window is not called at all; it counts as rate limited for this poll.
      if (deps.nowFn() < (restingUntil.get(url) ?? 0)) return { ok: false, failure: "rate_limited" };
      let reading: SourceReading;
      try { await paced(url, deps); reading = await readSource(url, account, spl, deps.fetchImpl); }
      catch { return { ok: false, failure: "other" }; }
      if (!reading.ok && reading.failure === "rate_limited") restingUntil.set(url, deps.nowFn() + SOLANA_SOURCE_REST_MS);
      return reading;
    }),
  );
  // One source erroring is not a failed read: the source that answered is served and the answer says how many agreed.
  const answered = readings.filter((r) => r.ok);
  if (answered.length === 0) {
    const failed = readings.filter((r): r is { ok: false; failure: "rate_limited" | "http_error" | "other" } => !r.ok);
    const order = ["rate_limited", "http_error", "other"] as const;
    return { kind: "failed", failure: order.find((f) => failed.some((x) => x.failure === f)) ?? "other" };
  }
  return { kind: "answers", readings };
}

function sameAnswer(readings: SourceReading[]): boolean {
  const [a, b] = readings;
  if (!a.ok || !b.ok) return false;
  if (a.notFound || b.notFound) return a.notFound && b.notFound;
  return a.amount === b.amount && a.decimals === b.decimals;
}

/**
 * Native SOL or one SPL token balance of one owner, finalized, from BOTH sources. Equal values serve. Unequal values get one
 * re-poll of both after 800 ms. Anything else, including any error from either source, fails closed with 502
 * QUORUM_UNREACHABLE. At most 4 requests. A single source never answers.
 */
async function readSolanaBalanceUncached(owner: string, symbol: "SOL" | "USDC" | "USDT", deps: SolanaDeps = {}): Promise<SolanaRead> {
  const d: Required<SolanaDeps> = {
    fetchImpl: deps.fetchImpl ?? fetch,
    sleepFn: deps.sleepFn ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
    nowFn: deps.nowFn ?? Date.now,
  };
  const token = SOLANA_TOKENS[symbol];
  const kind = token === null ? "native" : "spl";
  const ata = token === null ? null : associatedTokenAddress(parseSolanaAddress(owner)!, base58Decode(token.mint)!);
  const account = ata ?? owner;
  const spl: SplExpectation | null = token === null ? null : { owner, mint: token.mint, decimals: token.decimals };
  const fail = (failure: SolanaFailureClass, agree: boolean, repoll: boolean): never => {
    logSolanaOutcome(kind, agree, repoll, failure);
    throw upstreamUnavailable("QUORUM_UNREACHABLE", `quorum unreachable: the two Solana sources did not give one finalized ${symbol} balance`);
  };
  let repoll = false;
  let poll = await pollBoth(account, spl, d);
  if (poll.kind === "failed") return fail(poll.failure, false, false);
  // Only one source answered: there is no disagreement to re-poll for. A missing account reported by that one
  // source while the other failed cannot be told apart from a failed read, so it is never served as a zero.
  const answeredNow = poll.readings.filter((r) => r.ok);
  if (answeredNow.length === 1) {
    if (!answeredNow[0].ok || answeredNow[0].notFound) return fail("no_account", false, false);
  } else if (!sameAnswer(poll.readings)) {
    repoll = true;
    await d.sleepFn(SOLANA_REPOLL_DELAY_MS);
    poll = await pollBoth(account, spl, d);
    if (poll.kind === "failed") return fail(poll.failure, false, true);
    if (!sameAnswer(poll.readings)) {
      const oneMissing = poll.readings.some((r) => r.ok && r.notFound) && poll.readings.some((r) => r.ok && !r.notFound);
      return fail(oneMissing ? "no_account" : "mismatch", false, true);
    }
  }
  const answering = poll.readings.filter((r) => r.ok);
  const first = answering[0];
  if (!first || !first.ok) return fail("other", false, repoll);
  const sourcesAgreed: 1 | 2 = answering.length >= 2 ? 2 : 1;
  const resting = poll.readings
    .map((r, i) => ({ r, url: SOLANA_SOURCES[i] }))
    .filter((x): x is { r: { ok: false; failure: "rate_limited" | "http_error" | "other" }; url: string } => !x.r.ok)
    .map((x) => ({ url: x.url, failure: x.r.failure }));
  // A single-source serve still logs the class of the source that did not answer, so the disclosure is diagnosable.
  logSolanaOutcome(kind, true, repoll, sourcesAgreed === 1 ? (resting[0]?.failure ?? "other") : undefined);
  return {
    amount: first.notFound ? 0n : first.amount,
    decimals: token === null ? 9 : token.decimals,
    repoll,
    tokenAccount: ata,
    account,
    readings: poll.readings.map((r, i) => ({ url: SOLANA_SOURCES[i], slot: r.ok ? r.slot : null })),
    noAccount: first.notFound,
    cacheHit: false,
    sourcesAgreed,
    resting,
  };
}

// ---- 15 s success cache and single flight ---------------------------------------------------------------------

export const SOLANA_BALANCE_CACHE_MS = 15000;
const BALANCE_CACHE_MAX = 500;
const balanceCache = new Map<string, { at: number; read: SolanaRead }>();
const inFlight = new Map<string, Promise<SolanaRead>>();

/**
 * readSolanaBalanceUncached behind a per (owner, token kind) cache of SUCCESSFUL reads for 15 s and single flight: identical
 * concurrent calls share one upstream read. A failure is never cached, and the in-flight entry is removed when it settles, so the
 * next call reads again. The two-source agreement and finalized commitment are unchanged. A served cached read is labelled cache_hit.
 */
export async function readSolanaBalance(owner: string, symbol: "SOL" | "USDC" | "USDT", deps: SolanaDeps = {}): Promise<SolanaRead> {
  const now = (deps.nowFn ?? Date.now)();
  const key = `${symbol}|${owner}`;
  const kind = SOLANA_TOKENS[symbol] === null ? "native" : "spl";
  const hit = balanceCache.get(key);
  if (hit !== undefined && now - hit.at >= 0 && now - hit.at < SOLANA_BALANCE_CACHE_MS) {
    logSolanaOutcome(kind, true, hit.read.repoll, undefined, true);
    return { ...hit.read, cacheHit: true };
  }
  if (hit !== undefined) balanceCache.delete(key);
  const flying = inFlight.get(key);
  if (flying !== undefined) {
    const shared = await flying;
    logSolanaOutcome(kind, true, shared.repoll, undefined, true);
    return { ...shared, cacheHit: true };
  }
  const flight = readSolanaBalanceUncached(owner, symbol, deps);
  inFlight.set(key, flight);
  try {
    const read = await flight;
    // Only a corroborated read is cached. A single-source read is served but not remembered, so the next call
    // tries the resting source again instead of pinning an uncorroborated value in place for 15 seconds.
    if (read.sourcesAgreed === 2) {
      if (balanceCache.size >= BALANCE_CACHE_MAX) balanceCache.delete(balanceCache.keys().next().value as string);
      balanceCache.set(key, { at: now, read });
    }
    return read;
  } finally {
    inFlight.delete(key);
  }
}
