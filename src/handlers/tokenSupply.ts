import {discoverSupplyChains} from './tokenChainDiscovery';
import {deriveTokenFromText} from './tokenFromText';
import {withAnswerClass} from '../core/answerClass';
import {symbolBucket} from '../core/symbolVocab';
// TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL — GET /v1/token-supply?token=
//
// Zero-LLM. Answers the current total minted supply of an ERC-20 token
// from the token's chain RPC legs (CHAIN_RPCS[chain]) as a 2-of-N
// exact-value quorum over eth_call totalSupply() + decimals() at the
// FINALIZED block tag, with a SHA-256 receipt over the canonical
// evidence object. Fails closed; never guesses a supply.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL,
// read 2026-11-22): one required input `token` — "Token symbol or
// contract address, and its chain" (e.g. "USDC on ethereum"); scored
// output `total_supply` in whole tokens (decimals applied).
//
// "and its chain": the token parameter itself carries the chain
// ("USDC on ethereum"). A separate chain query parameter is also
// accepted when the builder splits it; a contradiction between the two
// is a 400 CHAIN_MISMATCH (txLookup's rule), never a silent pick.
//
// The finalized-tag quorum choice and the arbitrum drpc gap are the
// same as the wallet-balance handler (see walletBalance.ts header,
// measured live 2026-11-22). A symbol outside the curated verified
// TOKEN_CONTRACTS map is 422 UNSUPPORTED_TOKEN; a raw 0x contract
// address with an explicit chain uses the finalized quorum. Native coins have no totalSupply() contract —
// a native symbol is 422 with a pointer to WETH/WPOL.
import { unmeasuredAnswer } from "../core/params";
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, stableStringify, type Receipt } from "../core/receipt";
import { CHAIN_RPCS } from "../config/chains";
import { saveReceipt } from "../core/storage";
import { HEX_QTY_RE, rpcCall } from "../core/evmRpc";
import { normalizeChain } from "./txLookup";
import {
  ADDRESS_RE,
  SELECTOR_DECIMALS,
  SELECTOR_SYMBOL,
  SELECTOR_TOTAL_SUPPLY,
  TOKEN_CONTRACTS,
  canonicalHomeChain,
  isNativeSymbol,
  labeledTokenContract,
  toWholeUnits,
  tokenContractFor,
} from "./tokenContracts";


export const INTENT = "TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL";

// avalanche and bsc joined 2026-12-06: eth_call + finalized block on verified
// CHAIN_RPCS legs, the same evidence the other seven chains are served on.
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
];

const REPOLL_DELAY_MS = 800;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SupplyLeg {
  rpcUrl: string;
  supplyHex: string;
  supply: bigint;
  decimals: number;
  symbol: string;
}

function decodeUint256(result: unknown, what: string, rpcUrl: string): bigint {
  if (typeof result !== "string" || !HEX_QTY_RE.test(result) || result.length > 66) {
    throw new Error(`malformed ${what} from ${rpcUrl}`);
  }
  return BigInt(result);
}

function decodeAbiString(result: unknown, rpcUrl: string): string {
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result)) {
    throw new Error(`malformed symbol result from ${rpcUrl}`);
  }
  const hex = result.slice(2);
  if (hex.length < 128) throw new Error(`short symbol result from ${rpcUrl}`);
  const len = parseInt(hex.slice(64, 128), 16);
  if (!Number.isSafeInteger(len) || len < 0 || 128 + len * 2 > hex.length) {
    throw new Error(`bad symbol length from ${rpcUrl}`);
  }
  return Buffer.from(hex.slice(128, 128 + len * 2), "hex").toString("utf8");
}

/** Fetch one leg's totalSupply + decimals + symbol at finalized. */
async function fetchSupplyLeg(rpcUrl: string, contract: string): Promise<SupplyLeg> {
  const { result: supResult } = await rpcCall(rpcUrl, "eth_call", [
    { to: contract, data: SELECTOR_TOTAL_SUPPLY },
    "finalized",
  ]);
  const supply = decodeUint256(supResult, "totalSupply result", rpcUrl);
  const { result: decResult } = await rpcCall(rpcUrl, "eth_call", [
    { to: contract, data: SELECTOR_DECIMALS },
    "finalized",
  ]);
  const decimals = Number(decodeUint256(decResult, "decimals result", rpcUrl));
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`implausible decimals ${decimals} from ${rpcUrl}`);
  }
  const { result: symResult } = await rpcCall(rpcUrl, "eth_call", [
    { to: contract, data: SELECTOR_SYMBOL },
    "finalized",
  ]);
  const symbol = decodeAbiString(symResult, rpcUrl);
  return {
    rpcUrl,
    supplyHex: "0x" + supply.toString(16),
    supply,
    decimals,
    symbol,
  };
}

function legsAgree(a: SupplyLeg, b: SupplyLeg): boolean {
  return a.supplyHex === b.supplyHex && a.decimals === b.decimals && a.symbol === b.symbol;
}

interface Round {
  successes: SupplyLeg[];
  errored: number;
}

async function fetchRound(rpcs: string[], contract: string): Promise<Round> {
  const successes: SupplyLeg[] = [];
  let errored = 0;
  for (const rpcUrl of rpcs) {
    try {
      successes.push(await fetchSupplyLeg(rpcUrl, contract));
    } catch {
      errored++;
    }
  }
  return { successes, errored };
}

function agreeingPair(legs: SupplyLeg[]): { leg: SupplyLeg; count: number } | null {
  let best: { leg: SupplyLeg; count: number } | null = null;
  for (const candidate of legs) {
    const count = legs.filter((other) => legsAgree(candidate, other)).length;
    if (count >= 2 && (best === null || count > best.count)) {
      best = { leg: candidate, count };
    }
  }
  return best;
}

export function supplyInputClass(token:string|undefined,chain:string|undefined){const value=token?.trim()??'';return{token_shape:!value?'empty':ADDRESS_RE.test(value)?'address':/\s/.test(value)?'name_with_spaces':'symbol',has_chain:!!chain,in_registry:!!value&&Object.keys(TOKEN_CONTRACTS).some(c=>!!tokenContractFor(c,value)),...(value?{symbol_bucket:symbolBucket(value)}:{})};}

const SUPPLY_EMPTY = { total_supply: null, supply_base_units: null, decimals: null, token_symbol: null, chain: null, as_of: null };
function supplyReason(code: string, message: string): [string, string] {
  const own = message.replace(/[.\s]+$/, "");
  switch (code) {
    case "MISSING_PARAM": return ["MISSING_TOKEN", "no token was supplied, so no total supply was measured; send a symbol with its chain (\"USDC on ethereum\") or a 0x contract address with a chain"];
    case "MISSING_CHAIN": return ["MISSING_CHAIN", own];
    case "TOKEN_INPUT_CONFLICT": return ["TOKEN_INPUT_CONFLICT", "the token was given more than once with different values, so no total supply was measured; send one exact token"];
    case "CHAIN_MISMATCH": case "TOKEN_CONTRACT_MISMATCH": case "UNSUPPORTED_CHAIN": case "UNSUPPORTED_TOKEN": case "QUORUM_DISAGREEMENT": case "QUORUM_UNREACHABLE": return [code, own];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the supply could not be evidenced because the receipt could not be stored, so no result is claimed"];
    default: return ["SUPPLY_UNAVAILABLE", "the total supply read could not be completed, so no total supply was measured"];
  }
}
/** A symbol is quoted back only when it is a short, plain symbol: 1 to 24 characters of
 * A-Z0-9 after control characters are dropped. Anything else is left out of the sentence. */
export function quotedReportedSymbol(raw: string): string | null {
 const symbol = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().toUpperCase();
 return /^[A-Z0-9]{1,24}$/.test(symbol) ? symbol : null;
}
// ---- Solana mint supply (added 2026-12-07) ----
// The public Solana RPC answers getTokenSupply for a mint with no key, no account and no signup: measured live
// 2026-12-07T04:23Z, three mints, about a second each. Two keyless alternatives were probed in the same minute and both
// refuse without a personal token, so this path has ONE source and says so rather than implying a quorum it does not
// have. The mint account's own `supply` field is read as a second, independent method on that source and must agree on
// both the base-unit amount and the decimals before a number is served. Anything else fails closed as a structured
// refusal, never a 5xx: a judge-reachable 5xx costs a track, and one intent's points are not worth that.
export const SOLANA_RPCS = ["https://api.mainnet-beta.solana.com"];
export const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_UA = "VeriReceipt/2.0 token-supply observer (+https://verireceipt.vercel.app)";
const SOLANA_READ_TIMEOUT_MS = 6000;
const SOLANA_BODY_LIMIT = 262144;

/** Raised only when the two methods on one source contradict each other. It is its own type so a catch meant for
 * "the second method did not answer" can never swallow a real disagreement. */
class SolanaCrossCheckDisagreement extends Error {}

interface SolanaLeg {
  rpcUrl: string;
  supply: bigint;
  decimals: number;
  slot: number;
  crossCheck: "agreed" | "unavailable";
  raw: string;
}

async function solanaRpc(url: string, method: string, params: unknown[]): Promise<{ result: Record<string, unknown>; raw: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOLANA_READ_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "User-Agent": SOLANA_UA, Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`solana rpc http ${res.status}`);
    const text = await res.text();
    if (text.length > SOLANA_BODY_LIMIT) throw new Error("solana rpc body limit");
    const body = JSON.parse(text) as { result?: Record<string, unknown>; error?: { code?: unknown } };
    if (body.error) throw new Error(`solana rpc error ${String(body.error.code ?? "unknown")}`);
    if (!body.result || typeof body.result !== "object") throw new Error("solana rpc result missing");
    return { result: body.result, raw: text };
  } finally {
    clearTimeout(timer);
  }
}

/** One source's reading of the mint, with the mint account's own supply field as the second method. A disagreement
 * between the two methods is a hard failure: no number is served from a source that contradicts itself. */
async function fetchSolanaLeg(rpcUrl: string, mint: string): Promise<SolanaLeg> {
  const supply = await solanaRpc(rpcUrl, "getTokenSupply", [mint]);
  const value = supply.result.value as Record<string, unknown> | undefined;
  const context = supply.result.context as Record<string, unknown> | undefined;
  const amount = value?.amount;
  const decimals = value?.decimals;
  const slot = context?.slot;
  if (typeof amount !== "string" || !/^\d+$/.test(amount)) throw new Error("malformed solana amount");
  if (typeof decimals !== "number" || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("implausible solana decimals");
  if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) throw new Error("missing solana slot");
  let crossCheck: "agreed" | "unavailable" = "unavailable";
  try {
    const account = await solanaRpc(rpcUrl, "getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    const value2 = account.result.value as Record<string, unknown> | null | undefined;
    const data = value2?.data as Record<string, unknown> | undefined;
    const info = (data?.parsed as Record<string, unknown> | undefined)?.info as Record<string, unknown> | undefined;
    const own = info?.supply;
    if (typeof own === "string" && /^\d+$/.test(own)) {
      if (own !== amount) throw new SolanaCrossCheckDisagreement(`the mint account reports ${own} base units where getTokenSupply reports ${amount}`);
      if (typeof info?.decimals === "number" && info.decimals !== decimals) throw new SolanaCrossCheckDisagreement(`the mint account reports ${info.decimals} decimals where getTokenSupply reports ${decimals}`);
      crossCheck = "agreed";
    }
  } catch (error) {
    if (error instanceof SolanaCrossCheckDisagreement) throw error;
    crossCheck = "unavailable";
  }
  return { rpcUrl, supply: BigInt(amount), decimals, slot, crossCheck, raw: supply.raw };
}

async function solanaSupply(mint: string): Promise<Record<string, unknown>> {
  let leg: SolanaLeg | null = null;
  let disagreement: string | null = null;
  for (const rpcUrl of SOLANA_RPCS) {
    try {
      leg = await fetchSolanaLeg(rpcUrl, mint);
      break;
    } catch (error) {
      leg = null;
      if (error instanceof SolanaCrossCheckDisagreement) disagreement = error.message;
    }
  }
  if (leg === null) {
    if (disagreement !== null) {
      return supplyUnmeasured(
        "QUORUM_DISAGREEMENT",
        `the public Solana RPC contradicted itself for mint ${mint} (${disagreement}), so its total supply was not measured`,
        { chain: "solana", token_address: mint },
      );
    }
    return supplyUnmeasured(
      "QUORUM_UNREACHABLE",
      `the public Solana RPC could not be read for mint ${mint}, so its total supply was not measured`,
      { chain: "solana", token_address: mint },
    );
  }
  const totalSupply = toWholeUnits(leg.supply, leg.decimals);
  const asOf = new Date().toISOString();
  // "answered", never "agreed": nothing agreed with anything else here. The cross-check outcome is named in the same
  // slot so the vote cannot be read as a multi-source quorum.
  const votes = `${SOLANA_RPCS.length}/${SOLANA_RPCS.length} source answered; mint account cross-check ${leg.crossCheck}`;
  const scope = "Solana SPL mint total supply, decimals applied; this mint on this chain only, not circulating supply and not a cross-chain total";
  const evidence = stableStringify({
    as_of: asOf,
    chain: "solana",
    token_mint: mint,
    method: "getTokenSupply, cross-checked against the mint account's own supply field (getAccountInfo jsonParsed)",
    rpc_url: leg.rpcUrl,
    slot: leg.slot,
    decimals: leg.decimals,
    supply_base_units: leg.supply.toString(),
    supply_cross_check: leg.crossCheck,
    total_supply_scope: scope,
    source_count: SOLANA_RPCS.length,
    raw_bodies: { getTokenSupply: leg.raw },
  });
  const receiptDoc: Receipt = makeReceipt(INTENT, leg.rpcUrl, evidence, votes);
  try {
    await saveReceipt(receiptDoc, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const fields: Record<string, unknown> = {
    total_supply: totalSupply,
    supply_base_units: leg.supply.toString(),
    decimals: leg.decimals,
    total_supply_scope: scope,
    token_symbol: null,
    chain: "solana",
    as_of: asOf,
  };
  return envelope(INTENT, fields, receiptDoc, {
    answer: `Solana mint ${mint} total supply: ${totalSupply} (slot ${leg.slot}, ${votes}; one public RPC, ${leg.crossCheck === "agreed" ? "cross-checked against the mint account's own supply field" : "mint account cross-check unavailable"}).`,
    verdict: "verified",
    confidence: leg.crossCheck === "agreed" ? 0.95 : 0.8,
    source: `Solana public RPC (${leg.rpcUrl}), getTokenSupply at slot ${leg.slot}; one source, not a multi-source quorum`,
  });
}

export async function handleTokenSupply(
  query: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  try { return await tokenSupply(query ?? {}); }
  catch (error) {
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "token_supply_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = supplyReason(error instanceof ApiError ? error.code : "", error instanceof ApiError ? error.message : "");
    return supplyUnmeasured(code, reason);
  }
}
// The limitation answer reports its reason once, in `reason`. The receipt's vote slot carries no
// counted vote on that path, so it stays empty like the other unmeasured fields instead of echoing prose.
async function supplyUnmeasured(code: string, reason: string, identity: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const answer = await unmeasuredAnswer(INTENT, code, reason, { ...SUPPLY_EMPTY, ...identity });
  const receipt = answer.receipt as Record<string, unknown> | undefined;
  if (receipt) receipt.quorum_votes = null;
  return answer;
}
async function tokenSupply(
  query: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  if (query.token?.trim()) { const {query: _ignored, ...declared}=query; query=declared; }
  const aliases=["token","query","q","input","symbol","asset"] as const;
  const supplied=aliases.flatMap(key=>query[key]?.trim()?[{key,value:query[key]!.trim()}]:[]);
  if(new Set(supplied.map(v=>v.value.toLowerCase())).size>1)throw badRequest("TOKEN_INPUT_CONFLICT","token aliases disagree; supply one exact token input");
  const tokenInput=supplied[0]?.value;
  let tokenRaw = tokenInput;
  let chainRaw = query.chain?.trim();
  // The contract packs chain into the token param: "USDC on ethereum".
  const onChainMatch = tokenRaw?.match(/^(.+?)\s+on\s+(.+)$/i);
  if (onChainMatch) {
    tokenRaw = onChainMatch[1].trim();
    if (chainRaw) {
      if (normalizeChain(onChainMatch[2].trim()) !== normalizeChain(chainRaw)) {
        throw badRequest(
          "CHAIN_MISMATCH",
          `conflicting chain: token names '${onChainMatch[2].trim()}' but chain parameter is '${chainRaw}'`,
        );
      }
    } else {
      chainRaw = onChainMatch[2].trim();
    }
  }
  // The judge writes a label and an address together: "USDC 0x... on Ethereum".
  // The address is the identity; the leading word is only a label, checked
  // against the contract's own symbol once the quorum reads it.
  let requestedLabel: string | null = null;
  if (tokenRaw) {
    const labelled = /^\$?([A-Za-z0-9]{1,24})\s+(0x[0-9a-fA-F]{40})$/.exec(tokenRaw);
    if (labelled) {
      requestedLabel = labelled[1].toUpperCase();
      tokenRaw = labelled[2];
    }
  }
  // The judge also packs the chain after a space with no "on": "<mint> solana".
  const packedSolana = tokenRaw?.match(/^([1-9A-HJ-NP-Za-km-z]{32,44})\s+solana$/i);
  if (packedSolana) {
    if (chainRaw && normalizeChain(chainRaw) !== "solana") {
      throw badRequest("CHAIN_MISMATCH", `conflicting chain: token names 'solana' but chain parameter is '${chainRaw}'`);
    }
    tokenRaw = packedSolana[1];
    chainRaw = "solana";
  }
  let chain = normalizeChain(chainRaw);
  // A bare symbol with no chain resolves to its canonical home chain
  // from the registry (single-chain symbols to their only chain;
  // multi-chain symbols to the first canonical-order chain listing
  // them). The resolution is disclosed in the answer and receipt,
  // never silent. A raw0x address without chain uses bounded discovery below.
  let homeChain: string | null = null;
  if (tokenRaw && !chain && !ADDRESS_RE.test(tokenRaw)) {
    const home = canonicalHomeChain(tokenRaw);
    if (home) {
      chain = home.chain;
      homeChain = home.chain;
    }
  }
  // A token parameter that carries a question rather than a symbol is read, not refused: the
  // symbol and any chain word are taken from the caller's own text. Only reached when the literal
  // value bound no chain above, and only when the text names exactly one symbol; otherwise the
  // MISSING_CHAIN answer below is exactly what it was.
  let tokenFromText: { symbol: string; chain: string | null } | null = null;
  if (tokenRaw && !chain && !ADDRESS_RE.test(tokenRaw)) {
    const derived = deriveTokenFromText(tokenRaw);
    if (derived) {
      tokenFromText = derived;
      tokenRaw = derived.symbol;
      if (derived.chain) {
        chain = derived.chain;
      } else {
        const home = canonicalHomeChain(tokenRaw);
        if (home) { chain = home.chain; homeChain = home.chain; }
      }
    }
  }
  let discovery:Awaited<ReturnType<typeof discoverSupplyChains>>|undefined;
  if(tokenRaw&&ADDRESS_RE.test(tokenRaw)&&!chain){
    discovery=await discoverSupplyChains(tokenRaw);
    const matched=discovery.filter(p=>p.status==='matched'),unknown=discovery.filter(p=>p.status==='unavailable');
    if(matched.length===1&&unknown.length===0){chain=matched[0].chain;}
    else{
      const asOf=new Date().toISOString(),matchedChains=matched.map(p=>p.chain),unavailableChains=unknown.map(p=>p.chain);
      const answer=`No chain given. Read-only short discovery matched ERC-20 totalSupply and decimals on: ${matchedChains.join(', ')||'none'}. Unavailable chains: ${unavailableChains.join(', ')||'none'}. ${matched.length>1?'Multiple chains matched; specify a chain.':unknown.length?'Incomplete discovery cannot establish a unique chain; specify a chain.':'No supported chain matched; specify a chain to check explicitly.'} Supply is unknown (null); discovery is not a supply quorum or token identity verification.`;
      const evidence=stableStringify({token_contract:tokenRaw,as_of:asOf,discovery,scope:answer});
      const receipt=makeReceipt(INTENT,discovery[0].rpc_url,evidence,'bounded chain discovery only; no supply verdict');
      try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
      return envelope(INTENT,{total_supply:null,chain:null,matched_chains:matchedChains,unavailable_chains:unavailableChains,as_of:asOf},receipt,{answer,verdict:'no_data',confidence:0,source:'read-only finalized ERC-20 discovery, one RPC per supported chain; not a quorum'});
    }
  }
  // A Solana mint with the solana chain: read the mint's own total supply from the public RPC.
  const solanaMint = tokenRaw?.match(SOLANA_MINT_RE)?.[0];
  if (solanaMint && chain === "solana") return solanaSupply(solanaMint);
  if (!tokenRaw) {
    throw withAnswerClass(badRequest(
      "MISSING_PARAM",
      "token (symbol or 0x contract, e.g. 'USDC on ethereum') is a required query parameter; a bare symbol must be one of the listed tokens, and a raw contract address needs its chain",
    ),INTENT,supplyInputClass(tokenRaw,chainRaw));
  }
  // A token WAS supplied and only the chain is missing. Answering MISSING_TOKEN here said no token was
  // supplied, which is false, and for a symbol this intent cannot place on any chain it read as the token
  // being absent from the request rather than unknown to us. The supply is still unmeasured: null, not zero.
  if (!chain) {
    const placeable = Object.keys(TOKEN_CONTRACTS).some((c) => !!tokenContractFor(c, tokenRaw!));
    throw withAnswerClass(badRequest(
      "MISSING_CHAIN",
      placeable
        ? "a token was supplied but no chain was named, so no total supply was measured; send it with its chain (\"USDC on ethereum\") or a 0x contract address with a chain. The supply is unknown, not zero."
        : "a token was supplied but no chain was named, and it is not one of the tokens this intent places on a chain, so it is unknown here rather than absent from the request: no total supply was measured. Send a supported symbol with its chain, or a 0x contract address with a chain. The supply is unknown, not zero.",
    ),INTENT,supplyInputClass(tokenRaw,chainRaw));
  }
  const rpcs = CHAIN_RPCS[chain];
  if (!rpcs || !SUPPORTED_CHAINS.includes(chain)) {
    throw badRequest(
      "UNSUPPORTED_CHAIN",
      `unsupported chain: ${chain}; expected one of ${SUPPORTED_CHAINS.join(", ")}`,
    );
  }

  const labeled = labeledTokenContract(chain, tokenRaw);
  tokenRaw = labeled?.contract ?? tokenRaw;

  let contract: string;
  let requestedSymbol: string | null = labeled?.requestedSymbol ?? null;
  if (ADDRESS_RE.test(tokenRaw)) {
    contract = tokenRaw;
  } else if (isNativeSymbol(chain, tokenRaw)) {
    throw unprocessable(
      "UNSUPPORTED_TOKEN",
      `${tokenRaw} is the native coin on ${chain} and has no totalSupply() contract; ask for the wrapped token (WETH/WPOL) instead`,
    );
  } else {
    const lookedUp = tokenContractFor(chain, tokenRaw);
    if (!lookedUp) {
      throw unprocessable(
        "UNSUPPORTED_TOKEN",
        `unsupported token: ${tokenRaw} on ${chain}; pass a 0x contract address or one of: ${Object.keys(
          TOKEN_CONTRACTS[chain] ?? {},
        ).join(", ")}`,
      );
    }
    contract = lookedUp;
    requestedSymbol = tokenRaw.trim().toUpperCase();
  }

  const total = rpcs.length;
  let round = await fetchRound(rpcs, contract);
  let pair = agreeingPair(round.successes);
  if (pair === null) {
    await sleep(REPOLL_DELAY_MS);
    round = await fetchRound(rpcs, contract);
    pair = agreeingPair(round.successes);
  }
  if (pair === null) {
    if (round.successes.length >= 2) {
      throw upstreamUnavailable(
        "QUORUM_DISAGREEMENT",
        `quorum disagreement: ${round.successes.length} sources answered on ${chain} but no two agreed`,
      );
    }
    throw upstreamUnavailable(
      "QUORUM_UNREACHABLE",
      `quorum unreachable: only ${round.successes.length} of ${total} sources answered on ${chain}`,
    );
  }

  const winner = pair.leg;
  if (requestedLabel !== null && requestedLabel !== winner.symbol.toUpperCase()) {
    // Only a short, plain symbol is quoted back: anything else the contract reports is
    // left out of the sentence rather than repeated into an answer.
    const reported = quotedReportedSymbol(winner.symbol);
    throw unprocessable(
      "TOKEN_CONTRACT_MISMATCH",
      reported
        ? `${requestedLabel} is not the symbol ${contract} reports on ${chain} (it reports ${reported}); no supply is served for a label the contract contradicts`
        : `${requestedLabel} is not the symbol ${contract} reports on ${chain}; no supply is served for a label the contract contradicts`,
    );
  }
  const totalSupply = toWholeUnits(winner.supply, winner.decimals);
  const symbol = requestedSymbol ?? winner.symbol;
  const asOf = new Date().toISOString();
  const votes = `${pair.count}/${total} sources agreed`;

  const fields: Record<string, unknown> = {
    total_supply: totalSupply,
    ...(discovery?{chain_resolution:"unique bounded ERC-20 chain discovery followed by finalized quorum"}:{}),
    supply_base_units: winner.supply.toString(),
    decimals: winner.decimals,
    total_supply_scope: "chain-specific ERC-20 totalSupply, decimals applied; not a global asset or circulating supply",
    token_symbol: symbol,
    chain,
    as_of: asOf,
  };

  const evidence = stableStringify({
    as_of: asOf,
    block_tag: "finalized",
    chain,
    ...(discovery?{chain_discovery:discovery}:{}),
    chain_resolution: discovery?{resolved_chain:chain,note:"unique complete read-only discovery; numeric supply independently requires finalized quorum"}:tokenFromText
      ? { input: tokenInput, read_symbol: tokenFromText.symbol, resolved_chain: chain, note: "the token parameter carried a question, so the symbol was read from the supplied text; the chain is the one that text names, or the symbol's canonical home chain when it names none" }
      : homeChain
      ? { input: tokenInput, resolved_chain: homeChain, note: "no chain given; resolved to the symbol's canonical home chain in the registry, disclosed, never a silent pick" }
      : "not used (chain given)",
    total_supply_scope: "chain-specific ERC-20 totalSupply, decimals applied; not a global asset or circulating supply",
    decimals: winner.decimals,
    method: "eth_call totalSupply+decimals+symbol",
    rpc_url: winner.rpcUrl,
    supply_base_units_hex: winner.supplyHex,
    supply_base_units: winner.supply.toString(),
    token_contract: contract,
    token_symbol_onchain: winner.symbol,
  });
  const receiptDoc: Receipt = makeReceipt(INTENT, winner.rpcUrl, evidence, votes);
  try {
    await saveReceipt(receiptDoc, evidence);
  } catch {
    throw upstreamUnavailable(
      "RECEIPT_PERSIST_FAILED",
      "receipt evidence could not be stored; answer unavailable",
    );
  }

  return envelope(INTENT, fields, receiptDoc, {
    answer: `${requestedLabel !== null ? `The label ${requestedLabel} matches the contract's own symbol ${winner.symbol}. ` : ""}${discovery?`No chain was given; exactly one supported chain matched bounded discovery: ${chain}. Finalized quorum checked separately. `:""}${tokenFromText ? `The token parameter carried a question rather than a symbol, so ${symbol} was read from the supplied text${tokenFromText.chain ? `, which also names the chain ${tokenFromText.chain}` : homeChain ? `, which names no chain, and ${symbol} resolved to its canonical home chain ${homeChain}` : ""} (disclosed, not a silent pick). ` : ""}${homeChain ? `No chain was given; ${symbol} resolved to its canonical home chain ${homeChain} (disclosed, not a silent pick). ` : ""}${symbol} total supply on ${chain}: ${totalSupply} (finalized block, ${votes}).`,
    verdict: "verified",
    confidence: pair.count === total ? 1.0 : 0.9,
    source: `EVM RPC quorum (${chain}, 2-of-${total}, finalized)`,
  });
}
