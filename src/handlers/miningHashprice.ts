// MINING_HASHPRICE_VERIFY_GENERAL — GET /v1/mining-hashprice[?block_height=<n>]
//
// Zero-LLM. Current Bitcoin hashprice computed from measured values,
// with a SHA-256 receipt over the exact upstream response bodies.
//
// Intent contract (read 2026-11-22): optional block_height; scored
// hashprice_sats_per_ph_day; off-chain block_height, hashrate_eh_s,
// hashprice_usd_per_ph_day.
//
// SOURCES (all keyless, probed live 2026-11-23): mempool.space
// (1-week hashrate series, 1-week per-block fee series, tip height)
// and the Coinbase public BTC-USD spot for the USD figure. The
// computation is fully disclosed in the receipt:
//   subsidy       = 50 BTC / 2^era, era = floor(tip / 210000)
//   revenue/block = subsidy + mean measured block fees over 1 week
//   sats/PH/day   = revenue * 144 blocks/day * 1e15 / mean 1w hashrate
// It is a spot hashprice from measured inputs, never a forecast.
//
// Historical blocks use their own reward, difficulty and historical USD price.
// This single-block basis is distinct from the unchanged current weekly basis.
import { unmeasuredAnswer } from "../core/params";
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";

const SOURCE_TIMEOUT_MS = 6000;
const UA = "VeriReceipt/2.0 mining-hashprice observer (+https://verireceipt.vercel.app)";
const HASHRATE_URL = "https://mempool.space/api/v1/mining/hashrate/1w";
const FEES_URL = "https://mempool.space/api/v1/mining/blocks/fees/1w";
const TIP_URL = "https://mempool.space/api/blocks/tip/height";
const SPOT_URL = "https://api.coinbase.com/v2/prices/BTC-USD/spot";
const BLOCKCHAIR_STATS_URL = "https://api.blockchair.com/bitcoin/stats";
const BLOCKS_PER_DAY = 144;
export const HISTORICAL_PRICE_MAX_AGE_SECONDS = 3 * 86400;

export interface HashpriceInputs {
  tip: number; meanHashrateHs: number; meanFeesSats: number; subsidySats: number; spotUsd: number | null;
}

export function parseHashrate(raw: string): number {
  const d = JSON.parse(raw) as { hashrates?: unknown };
  const rows = (Array.isArray(d.hashrates) ? d.hashrates : []) as Record<string, unknown>[];
  const vals = rows.map((r) => Number(r.avgHashrate)).filter((v) => Number.isFinite(v) && v > 0);
  if (!vals.length) throw unprocessable("NO_USABLE_HASHRATE", "the hashrate series carried no usable entries");
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export function parseFees(raw: string): number {
  const rows = JSON.parse(raw) as Record<string, unknown>[];
  if (!Array.isArray(rows)) throw unprocessable("NO_USABLE_FEES", "the block-fee series was not a list");
  const vals = rows.map((r) => Number(r.avgFees)).filter((v) => Number.isFinite(v) && v >= 0);
  if (!vals.length) throw unprocessable("NO_USABLE_FEES", "the block-fee series carried no usable entries");
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export function parseSpot(raw: string): number {
  const d = JSON.parse(raw) as { data?: { amount?: unknown } };
  const v = Number(d.data?.amount);
  if (!Number.isFinite(v) || v <= 0) throw unprocessable("NO_USABLE_SPOT", "the spot answer carried no usable price");
  return v;
}

export function subsidyAt(tip: number): number {
  const era = Math.floor(tip / 210000);
  return era >= 64 ? 0 : 50 * 1e8 / Math.pow(2, era);
}

/** The sats figure is a function of the three measured series only. The USD figure additionally needs a spot price, and
 * when that price could not be read the USD figure is null: the number that is exact is still served. */
export function computeHashprice(i: HashpriceInputs): { sats: number; usd: number | null } {
  const revenue = i.subsidySats + i.meanFeesSats;
  const sats = (revenue * BLOCKS_PER_DAY * 1e15) / i.meanHashrateHs;
  return { sats, usd: i.spotUsd === null ? null : (sats / 1e8) * i.spotUsd };
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": UA, Accept: "application/json" } });
    if (!res.ok) throw new ApiError(503, "UPSTREAM_UNREACHABLE", `mempool/source input unavailable (HTTP ${res.status})`);
    return await res.text();
  } catch (e) {
    // A transport failure carries no status and no body: it is the connection, not the source. Name it as one, instead
    // of letting it fall through unclassified, where a dropped connection and a source that answered with nothing read
    // exactly the same in the answer.
    if (e instanceof ApiError) throw e;
    if (e instanceof Error && (e.name === "AbortError" || /abort/i.test(e.message))) {
      throw upstreamUnavailable("INPUT_TIMEOUT", `no answer from the source within ${SOURCE_TIMEOUT_MS} ms`);
    }
    throw upstreamUnavailable("INPUT_UNREACHABLE", "the source could not be reached at all: the connection failed before any HTTP answer");
  } finally {
    clearTimeout(timer);
  }
}
/** Codes that mean "the source could not be read at all": no HTTP answer, no connection, or a refusal from the host.
 * A source that answered with an unusable body is not one of these; that stays a refusal of its own kind. */
const TRANSPORT_CODES = new Set(["INPUT_TIMEOUT", "INPUT_UNREACHABLE", "UPSTREAM_UNREACHABLE"]);
const isTransportFailure = (e: unknown): e is ApiError => e instanceof ApiError && TRANSPORT_CODES.has(e.code);

export const INTENT = "MINING_HASHPRICE_VERIFY_GENERAL";

const HASHPRICE_EMPTY = { hashprice_sats_per_ph_day: null, block_height: null, hashrate_eh_s: null, hashprice_usd_per_ph_day: null };
function hashpriceReason(code: string, message: string): [string, string] {
  const own = message.replace(/[.\s]+$/, "");
  switch (code) {
    case "BAD_HEIGHT": return ["UNREADABLE_HEIGHT", "the block height could not be read as a whole number of blocks, so no hashprice was measured; send a decimal integer such as 840000"];
    case "ABOVE_TIP": case "HISTORICAL_NOT_SERVED": return [code, own];
    case "BAD_BLOCK": case "BAD_PRICE": return ["HISTORICAL_UNAVAILABLE", "the historical block or its USD price could not be read for that height, so no hashprice was measured"];
    case "UPSTREAM_UNREACHABLE": case "NO_USABLE_TIP": case "NO_USABLE_HASHRATE": case "NO_USABLE_FEES": case "NO_USABLE_SPOT": return ["HASHPRICE_SOURCES_UNAVAILABLE", "one or more measured inputs could not be read within the time budget, so no hashprice was measured"];
    case "INPUT_TIMEOUT": return ["HASHPRICE_SOURCE_TIMEOUT", "a measured input did not answer within the time budget, so no hashprice was measured"];
    case "INPUT_UNREACHABLE": return ["HASHPRICE_SOURCE_UNREACHABLE", "a measured input could not be reached at all, so no hashprice was measured"];
    case "OUT_OF_CONTRACT_RANGE": return ["OUT_OF_CONTRACT_RANGE", "the computed hashprice falls outside the contract range of 1 to 1,000,000,000 sats per PH per day, so nothing is claimed"];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the hashprice could not be evidenced because the receipt could not be stored, so no result is claimed"];
    default: return ["HASHPRICE_UNAVAILABLE", "the hashprice read could not be completed, so no hashprice was measured"];
  }
}

/** Reads a block height the way callers write it: "840000", " 840,000 ",
 * "840000.0" and "0xCD140" are one height. Anything else is not a height. */
export function parseBlockHeight(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : Number.NaN;
  const t = raw.trim();
  if (t === "") return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) return Number.parseInt(t.slice(2), 16);
  const grouped = t.replace(/(\d)[,_](?=\d{3}(?:\D|$))/g, "$1");
  return /^\d+(?:\.0+)?$/.test(grouped) ? Number(grouped) : Number.NaN;
}

const historicalCache = new Map<number, { at: number; value: Record<string, unknown> }>();
export function resetHashpriceCacheForTests(): void { historicalCache.clear(); }
const ESPLORA_SOURCES: { name: string; api: string; blockPath: (hash: string) => string }[] = [
  { name: "mempool.space", api: "https://mempool.space/api", blockPath: (hash) => `/v1/block/${hash}` },
  { name: "blockstream.info", api: "https://blockstream.info/api", blockPath: (hash) => `/block/${hash}` },
];
const COINGECKO_HISTORY = "https://api.coingecko.com/api/v3/coins/bitcoin/history";

export interface HistoricalBlock {
  hash: string; hashRaw: string; blockRaw: string; blockUrl: string;
  difficulty: number; timestamp: number;
  /** The source's own block reward in sats, fees included, when it reports one. */
  rewardSats: number | null;
  source: string;
}

/** One block from the first Esplora host that answers. Both hosts serve the same two shapes, so the second
 * is a real second read of the same fact, not a guess: an outage at one host no longer turns every past
 * block height into a null answer, which is what the intent's required block_height asks for. */
export async function historicalBlock(height: number): Promise<HistoricalBlock> {
  const failures: string[] = [];
  for (const src of ESPLORA_SOURCES) {
    try {
      const hashRaw = await fetchText(`${src.api}/block-height/${height}`);
      const hash = hashRaw.trim();
      if (!/^[0-9a-f]{64}$/.test(hash)) throw upstreamUnavailable("BAD_BLOCK", "block-height source returned no usable hash");
      const blockUrl = `${src.api}${src.blockPath(hash)}`;
      const blockRaw = await fetchText(blockUrl);
      const block = JSON.parse(blockRaw);
      const difficulty = Number(block?.difficulty), timestamp = Number(block?.timestamp);
      const reward = Number(block?.extras?.reward);
      if (block?.id !== hash || Number(block?.height) !== height || !Number.isFinite(difficulty) || difficulty <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
        throw upstreamUnavailable("BAD_BLOCK", "historical block identity or measured inputs are invalid");
      }
      return { hash, hashRaw, blockRaw, blockUrl, difficulty, timestamp, rewardSats: Number.isSafeInteger(reward) && reward > 0 ? reward : null, source: src.name };
    } catch (e) {
      failures.push(`${src.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw upstreamUnavailable("BAD_BLOCK", `no block source answered for height ${height}: ${failures.join("; ")}`);
}

/** The USD price nearest the block, from the first source that carries one. Both are named in the answer and
 * the receipt: mempool.space publishes a daily historical observation, CoinGecko a daily close, and neither is
 * a trade at the block's own timestamp. */
export async function historicalUsd(timestamp: number): Promise<{ usd: number; time: number; raw: string; source: string }> {
  const failures: string[] = [];
  try {
    const raw = await fetchText(`https://mempool.space/api/v1/historical-price?timestamp=${timestamp}&currency=USD`);
    const price = JSON.parse(raw)?.prices?.[0];
    if (Number.isFinite(price?.USD) && price.USD > 0 && Number.isSafeInteger(price.time) && price.time <= timestamp && timestamp - price.time <= HISTORICAL_PRICE_MAX_AGE_SECONDS) {
      return { usd: price.USD, time: price.time, raw, source: "mempool.space historical-price" };
    }
    failures.push("mempool.space: no usable price near the block timestamp");
  } catch (e) {
    failures.push(`mempool.space: ${e instanceof Error ? e.message : String(e)}`);
  }
  const day = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const [y, m, d] = day.split("-");
  const raw = await fetchText(`${COINGECKO_HISTORY}?date=${d}-${m}-${y}&localization=false`);
  const usd = Number(JSON.parse(raw)?.market_data?.current_price?.usd);
  const at = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  if (!Number.isFinite(usd) || usd <= 0 || !Number.isSafeInteger(at) || at > timestamp || timestamp - at > HISTORICAL_PRICE_MAX_AGE_SECONDS) {
    throw upstreamUnavailable("BAD_PRICE", `no usable historical USD price near the block timestamp (${failures.join("; ")})`);
  }
  return { usd, time: at, raw, source: "CoinGecko daily history" };
}

async function historicalHashprice(height: number, fetchedAt: string): Promise<Record<string, unknown>> {
  const cached = historicalCache.get(height);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  const block = await historicalBlock(height);
  const price = await historicalUsd(block.timestamp);
  const hashrate = block.difficulty * 2 ** 32 / 600;
  // mempool.space reports the block's whole reward (subsidy plus the fees it collected); blockstream.info
  // reports no fee total, so that read yields the subsidy-only figure. The two are not the same quantity,
  // and the answer says which one it is instead of passing a lower bound off as the reward.
  const feeIncluded = block.rewardSats !== null;
  const rewardSats = block.rewardSats ?? subsidyAt(height);
  const sats = rewardSats * 144 * 1e15 / hashrate;
  if (!Number.isFinite(sats) || sats < 1 || sats > 1e9) throw unprocessable("OUT_OF_CONTRACT_RANGE", "single-block hashprice is outside1..1e9 sats/PH/day; not served");
  const evidence = JSON.stringify({
    height, hash: block.hash, reward_sats: rewardSats,
    fee_term: feeIncluded ? "included: the source reports the block's whole reward" : "excluded: this source reports no block fee total, so the figure is a subsidy-only lower bound",
    difficulty: block.difficulty, timestamp: block.timestamp,
    price_timestamp: price.time, price_age_seconds: block.timestamp - price.time,
    price_granularity: "daily historical observation; up to three days prior",
    historical_usd: price.usd, block_source: block.source, price_source: price.source,
    formula: "hashrate_Hs=difficulty*2^32/600; sats_per_PH_day=reward_sats*144*1e15/hashrate_Hs",
    basis: "single-block reward over difficulty-implied hashrate, not a weekly average",
    raw_bodies: { hash: block.hashRaw, block: block.blockRaw, price: price.raw }, fetched_at: fetchedAt,
  });
  const receipt = makeReceipt(INTENT, block.blockUrl, evidence, `historical block from ${block.source} and historical USD from ${price.source}; disclosed computation`);
  receipt.fetched_at = fetchedAt;
  try { await saveReceipt(receipt, evidence); } catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
  const feeNote = feeIncluded ? "" : ` The block fee term is excluded: ${block.source} reports no block fee total, so this is a subsidy-only lower bound, not the reward-plus-fees figure.`;
  const value = envelope(INTENT, {
    hashprice_sats_per_ph_day: Math.round(sats * 100) / 100,
    block_height: height,
    hashrate_eh_s: hashrate / 1e18,
    hashprice_usd_per_ph_day: Math.round(sats / 1e8 * price.usd * 100) / 100,
  }, receipt, {
    answer: `Bitcoin block ${height}: ${Math.round(sats * 100) / 100} sats/PH/day. Basis: single-block reward ${rewardSats} sats over difficulty-implied hashrate (${block.difficulty} *2^32/600), not a weekly average.${feeNote} USD uses the historical price $${price.usd} at ${new Date(price.time * 1000).toISOString()}, ${block.timestamp - price.time} seconds before the block timestamp ${new Date(block.timestamp * 1000).toISOString()}, from ${price.source}. Price granularity: daily historical observation, up to three days prior; not an exact block-time trade price. Block read from ${block.source}.`,
    verdict: "verified", confidence: feeIncluded ? 0.85 : 0.7,
    source: `${block.blockUrl} + ${price.source}; measured historical inputs, not a forecast`,
  });
  if (historicalCache.size >= 64) historicalCache.delete(historicalCache.keys().next().value!);
  historicalCache.set(height, { at: Date.now(), value });
  return value;
}

export async function handleMiningHashprice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await miningHashprice(query ?? {}); }
  catch (error) {
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "mining_hashprice_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = hashpriceReason(error instanceof ApiError ? error.code : "", error instanceof ApiError ? error.message : "");
    return unmeasuredAnswer(INTENT, code, reason, HASHPRICE_EMPTY);
  }
}
/** The answer when the primary series cannot be read at all. Difficulty and the emission schedule are exact inputs and
 * the implied hashrate is the same estimator the historical branch already uses, so this is not an estimate dressed as
 * a measurement. The fee term is excluded, which makes the number a lower bound on the subsidy-plus-fees figure the
 * contract describes - and the answer says that, in the answer, every time. */
async function hashpriceFromDifficulty(fetchedAt: string, requestedHeight: number | null): Promise<Record<string, unknown>> {
  const raw = await fetchText(BLOCKCHAIR_STATS_URL);
  const d = JSON.parse(raw)?.data;
  const difficulty = Number(d?.difficulty), price = Number(d?.market_price_usd), height = Number(d?.best_block_height);
  if (!Number.isFinite(difficulty) || difficulty <= 0) throw upstreamUnavailable("BAD_DIFFICULTY", "the fallback source published no usable difficulty");
  if (!Number.isFinite(price) || price <= 0) throw upstreamUnavailable("BAD_PRICE", "the fallback source published no usable USD price");
  if (!Number.isSafeInteger(height) || height <= 0) throw upstreamUnavailable("BAD_BLOCK", "the fallback source published no usable block height");
  // Only the current tip: a request for another height cannot be answered from this source, and answering it with the
  // tip number would be a different question answered confidently.
  // Only the exact tip. A requested height above the tip we hold is a future block and is refused as one; a height below
  // it is a historical question this source cannot answer. The tip number answers neither, and a one-block tolerance
  // answered both with it.
  if (requestedHeight !== null && requestedHeight > height) {
    throw unprocessable("ABOVE_TIP", `height ${requestedHeight} is above the tip the fallback source reads (${height}); no future block hashprice is asserted`);
  }
  if (requestedHeight !== null && requestedHeight !== height) {
    throw unprocessable("HISTORICAL_NOT_SERVED", `only the current tip is served, and the fallback source reads tip ${height}; height ${requestedHeight} is not answered from it`);
  }
  const hashrate = difficulty * 2 ** 32 / 600;
  const subsidy = subsidyAt(height);
  const sats = (subsidy * BLOCKS_PER_DAY * 1e15) / hashrate;
  if (!Number.isFinite(sats) || sats < 1 || sats > 1e9) throw unprocessable("OUT_OF_CONTRACT_RANGE", "the difficulty-implied hashprice falls outside the contract range; not served");
  const satsRounded = Math.round(sats * 100) / 100;
  const usdRounded = Math.round((sats / 1e8) * price * 100) / 100;
  const eh = hashrate / 1e18;
  const evidence = JSON.stringify({
    basis: "subsidy only; the block-fee term is excluded", excluded_term: "mean block fees over the measured week",
    reason: "the primary measured series could not be read from this host: transport failure, no HTTP answer",
    block_height: height, difficulty, hashrate_Hs: hashrate, subsidy_sats: subsidy, spot_usd: price,
    formula: "hashrate_Hs=difficulty*2^32/600; sats_per_PH_day=subsidy_sats*144*1e15/hashrate_Hs; lower bound because block fees are excluded",
    source: BLOCKCHAIR_STATS_URL, raw_body: raw, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, BLOCKCHAIR_STATS_URL, evidence, "difficulty and spot price from the fallback source; subsidy-only lower bound, fee term excluded and named");
  receipt.fetched_at = fetchedAt;
  try { await saveReceipt(receipt, evidence); } catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
  const answer =
    `Current Bitcoin hashprice at tip ${height}: ${satsRounded} sats/PH/day (~$${usdRounded}/PH/day), a lower bound. ` +
    `Computed from difficulty ${difficulty} and BTC spot $${price} at ${BLOCKCHAIR_STATS_URL}, with the implied network hashrate ${eh.toFixed(1)} EH/s and the emission-schedule subsidy ` +
    `${subsidy / 1e8} BTC (era ${Math.floor(height / 210000)}) at tip ${height}. ` +
    `The block-fee term is excluded, so this is a lower bound on the subsidy-plus-fees figure and not that figure; the measured 1-week fee series could not be read from this host at ${fetchedAt}. ` +
    `The USD figure uses this source's own BTC price ($${price}), not the Coinbase spot the measured path uses: the two paths price in USD from different venues, and the source line names which. ` +
    `Difficulty and subsidy are exact inputs, the implied hashrate is the same estimator this intent uses for a historical block, and this is never a forecast; only the current tip is served.`;
  return envelope(INTENT, {
    hashprice_sats_per_ph_day: satsRounded,
    block_height: height,
    hashrate_eh_s: Math.round(eh * 100) / 100,
    hashprice_usd_per_ph_day: usdRounded,
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${BLOCKCHAIR_STATS_URL} difficulty and spot price; subsidy-only lower bound with the fee term excluded and named; fetched ${fetchedAt}` });
}

/** One request, one answer. The primary path is the measured series; when that source cannot be read at all, the answer
 * is the quantity that is still exactly computable, disclosed as the narrower thing it is. */
async function miningHashprice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const asked = parseBlockHeight(query.block_height);
  const requestedHeight = asked !== null && Number.isInteger(asked) ? asked : null;
  try {
    return await primaryHashprice(query);
  } catch (e) {
    if (!isTransportFailure(e)) throw e;
    const fetchedAt = new Date().toISOString();
    try {
      return await hashpriceFromDifficulty(fetchedAt, requestedHeight);
    } catch (f) {
      // A specific refusal from the fallback (an unusable body, another height, out of range) is the better answer than
      // the transport failure it replaced; anything else keeps the original cause.
      const specific = f instanceof ApiError && ["HISTORICAL_NOT_SERVED", "ABOVE_TIP", "OUT_OF_CONTRACT_RANGE", "RECEIPT_PERSIST_FAILED"].includes(f.code);
      throw specific ? f : e;
    }
  }
}
async function primaryHashprice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  let requestedHeight: number | null = null;
  {
    const h = parseBlockHeight(query.block_height);
    if (h !== null && (!Number.isInteger(h) || h < 0 || h > 1000000000)) throw badRequest("BAD_HEIGHT", "block_height must be a whole block height in [0, 1000000000]");
    requestedHeight = h;
  }
  const fetchedAt = new Date().toISOString();
  if (requestedHeight !== null) {
    const tip = Number((await fetchText(TIP_URL)).trim());
    if (!Number.isSafeInteger(tip) || tip < 1) throw upstreamUnavailable("NO_USABLE_TIP", "tip height is unavailable");
    if (requestedHeight > tip) throw unprocessable("ABOVE_TIP", `height ${requestedHeight} is above observed tip ${tip}; no future block hashprice is asserted`);
    if (requestedHeight < tip) {
      try { return await historicalHashprice(requestedHeight, fetchedAt); }
      catch (e) {
        const code=e instanceof ApiError?e.code:'UPSTREAM_UNAVAILABLE';
        const closed=['BAD_PRICE','BAD_BLOCK','OUT_OF_CONTRACT_RANGE','UPSTREAM_UNREACHABLE','RECEIPT_PERSIST_FAILED'].includes(code)?code:'UPSTREAM_UNAVAILABLE';
        console.warn(JSON.stringify({event:'hashprice_historical_refusal',requested_height:requestedHeight,code:closed}));
        throw e;
      }
    }
  }
  const urls = [HASHRATE_URL, FEES_URL, TIP_URL, SPOT_URL];
  const settled = await Promise.allSettled(urls.map(fetchText));
  // The sats figure is a function of the three mempool reads and nothing else. The spot price is the only read that has
  // no bearing on it, so its failure must not hand the answer to the fallback: the exact subsidy-plus-fees figure is
  // served with USD named unavailable and the sentence names the host that actually failed. Only a failure of a series
  // the figure depends on can make the answer narrower than it is.
  const failedSeries = settled.slice(0, 3).find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;
  if (failedSeries) {
    // Keep the cause the first failed read already named. A blanket code here is what made a dropped connection read
    // exactly like a source that answered with nothing.
    const cause = failedSeries.reason;
    if (cause instanceof ApiError && TRANSPORT_CODES.has(cause.code)) throw cause;
    throw upstreamUnavailable("UPSTREAM_UNREACHABLE", "one or more measured inputs (mempool.space series) could not be fetched; hashprice is never computed from partial inputs");
  }
  const [hrRaw, feesRaw, tipRaw] = settled.map((s) => (s as PromiseFulfilledResult<string>).value);
  const spotSettled = settled[3];
  const spotFailure: string | null = spotSettled.status === "rejected"
    ? (spotSettled.reason instanceof ApiError ? spotSettled.reason.message : "transport failure, no HTTP answer")
    : null;
  const spotRaw: string | null = spotSettled.status === "fulfilled" ? spotSettled.value : null;
  const tip = Number(tipRaw.trim());
  if (!Number.isInteger(tip) || tip <= 0) throw unprocessable("NO_USABLE_TIP", "the tip-height answer was not an integer");
  if (requestedHeight !== null && requestedHeight !== tip) {
    throw unprocessable("HISTORICAL_NOT_SERVED",
      `only the current tip (${tip}) is served: the measured inputs are current-window series, so historical hashprice at height ${requestedHeight} cannot be verified here`);
  }
  const inputs: HashpriceInputs = {
    tip, meanHashrateHs: parseHashrate(hrRaw), meanFeesSats: parseFees(feesRaw),
    subsidySats: subsidyAt(tip), spotUsd: spotRaw === null ? null : parseSpot(spotRaw),
  };
  const { sats, usd } = computeHashprice(inputs);
  const satsRounded = Math.round(sats * 100) / 100;
  if (satsRounded < 1 || satsRounded > 1000000000) {
    throw unprocessable("OUT_OF_CONTRACT_RANGE", `computed hashprice ${satsRounded} sats/PH/day is outside the contract range; not served`);
  }
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ requested_block_height: requestedHeight, tip, as_of: asOf, inputs, spot_unavailable: spotFailure,
    formula: "sats/PH/day = (subsidy_sats + mean_1w_block_fees_sats) * 144 * 1e15 / mean_1w_hashrate_H_per_s; subsidy = 50e8/2^floor(tip/210000)",
    source_policy: "mempool.space measured 1-week series + tip; Coinbase spot for USD; spot hashprice from measured inputs, never a forecast",
    raw_bodies: { hashrate: hrRaw, fees: feesRaw, tip: tipRaw, spot: spotRaw }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, spotRaw === null ? `${HASHRATE_URL} (mempool.space series; Coinbase spot did not answer)` : HASHRATE_URL, evidence, spotRaw === null ? "mempool.space measured series; USD unavailable because the Coinbase spot could not be read, and no other venue's price is substituted" : "mempool.space measured series + Coinbase spot; disclosed computation from current measured inputs");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const eh = inputs.meanHashrateHs / 1e18;
  const usdRounded = usd === null ? null : Math.round(usd * 100) / 100;
  const usdSentence = usdRounded === null
    ? `The USD figure is unavailable: the Coinbase BTC-USD spot could not be read from this host (${spotFailure}), and no other venue's price is substituted for it. `
    : "";
  const answer =
    `Current Bitcoin hashprice at tip ${tip}: ${satsRounded} sats/PH/day${usdRounded === null ? "" : ` (~$${usdRounded}/PH/day)`}. ` +
    usdSentence +
    `Computed from measured inputs: mean 1-week network hashrate ${eh.toFixed(1)} EH/s, subsidy ${inputs.subsidySats / 1e8} BTC (era ${Math.floor(tip / 210000)}) ` +
    `plus mean measured block fees ${Math.round(inputs.meanFeesSats).toLocaleString("en-US")} sats over the same week${inputs.spotUsd === null ? "" : `, BTC spot $${inputs.spotUsd}`}. ` +
    `This is a spot hashprice from current measured values (mempool.space series, Coinbase spot), never a forecast; only the current tip is served.`;
  return envelope(INTENT, {
    hashprice_sats_per_ph_day: satsRounded,
    block_height: tip,
    hashrate_eh_s: Math.round(eh * 100) / 100,
    hashprice_usd_per_ph_day: usdRounded,
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${HASHRATE_URL} + ${FEES_URL} + ${TIP_URL} + ${SPOT_URL}; disclosed computation from measured 1-week series; fetched ${fetchedAt}` });
}
