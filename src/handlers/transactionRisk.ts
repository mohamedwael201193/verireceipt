// TRANSACTION_RISK_GENERAL — GET /v1/transaction-risk?transaction=<0x…>
//
// Zero-LLM. A deterministic, fully-disclosed risk read of an ethereum
// mainnet transaction from sources already verified in-repo: the
// 2-of-N RPC quorum (txLookup doctrine) for the tx + receipt, and the
// OFAC SDN list's Digital Currency Address entries for counterparty
// screening. SHA-256 receipt over the exact upstream bodies.
//
// Intent contract (read 2026-11-23): request transaction (string);
// scored risk_level (enum LOW/MEDIUM/HIGH/CRITICAL); off-chain
// risk_score (0..1), signals, summary.
//
// HONESTY DOCTRINE (maintainer ruling 2026-11-23): every signal is
// named with its evidence, and nothing heuristic is presented as
// ground truth. The ONLY ground-truth signal here is an exact address
// match against the OFAC SDN list. Everything else (reverted status,
// zero-value calls, large transfers, contract creation) is a
// heuristic flag whose rubric weight is published in the receipt; a
// LOW grade is "no listed signal fired", never "this tx is safe".
//
// Hash lookup is ethereum mainnet; free-text mode is an unverified
// local scenario assessment and performs no chain or sanctions lookup.
//
// NARROWING (disclosed in every hash answer and receipt): ethereum mainnet
// only in this slice; a hash that does not resolve there is
// TX_NOT_FOUND, not a cross-chain guess.
//
// RUBRIC (published verbatim in the receipt):
//   sanctioned counterparty (exact OFAC SDN address match) -> 1.0 CRITICAL
//   reverted (receipt status 0)                            -> +0.3
//   contract creation (to == null)                         -> +0.1
//   zero value with no logs                                -> +0.1
//   value >= 100 ETH                                       -> +0.1
//   levels: >=0.75 CRITICAL, >=0.5 HIGH, >=0.25 MEDIUM, else LOW
import { badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { transactionQuorum } from "../core/transactionQuorum";
import { receiptQuorum } from "../core/receiptQuorum";
import { CHAIN_RPCS } from "../config/chains";
import { assessPayment, formatPoints, PAYMENT_RUBRIC } from './paymentRisk';
import { withAnswerClass } from '../core/answerClass';

const RPC_TIMEOUT_MS = 12000;
const SDN_TIMEOUT_MS = 15000;
const UA = "VeriReceipt/2.0 transaction-risk observer (+https://verireceipt.vercel.app)";
const SDN_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV";
const LARGE_VALUE_WEI = 100n * 10n ** 18n;

export const INTENT = "TRANSACTION_RISK_GENERAL";

/** Negated, conditional and prospective wording; the scenario clause filter and the answer-class flag use this one pattern. */
const NEGATION_RE = /\b(?:not|no|never|without|if|unless|would|could|may|might|will|should|maybe|possibly|whether)\b|\?/i;

// ---- Logging only: closed-list input classes for the answer_class line. Never a substring, number, address or name. ----
const PROTOCOL_RE = /\b(?:uniswap|aave|curve|convex|lido|makerdao|maker|compound|balancer|sushi|sushiswap|1inch|yearn|binance|coinbase|kraken|tornado|opensea|pancakeswap|rocket ?pool|eigenlayer|ethena|morpho|frax|synthetix|dydx|gmx|chainlink|metamask|gnosis safe|safe)\b/i;
const CHAIN_WORD_RE = /\b(?:ethereum|base|arbitrum|optimism|polygon|solana|bitcoin|bnb|avalanche)\b/i;
const HEX_ADDRESS_RE = /0x[0-9a-fA-F]{40}/;
const ACTIONS: [string, RegExp][] = [
  ["stake", /\bstak(?:e|es|ed|ing)\b/i],
  ["swap", /\b(?:swap|swaps|swapped|swapping|trade|trades|traded)\b/i],
  ["transfer", /\b(?:transfer|transfers|transferred|transferring|send|sends|sent|sending|withdraw|withdraws|withdrew|withdrawal|deposit|deposits|deposited)\b/i],
  ["pay", /\b(?:pay|pays|paid|paying|payment|payments|purchase|purchases|purchased|buy|buys|bought|checkout|charge|charges|charged)\b/i],
  ["approve", /\b(?:approve|approves|approved|approval|allowance)\b/i],
  ["bridge", /\b(?:bridge|bridges|bridged|bridging)\b/i],
  ["mint", /\b(?:mint|mints|minted|minting)\b/i],
  ["borrow_lend", /\b(?:borrow|borrows|borrowed|borrowing|lend|lends|lent|lending|loan|loans)\b/i],
];
const ACTION_OTHER_RE = /\b(?:claim|burn|vote|delegate|lock|unlock|wrap|unwrap|redeem|harvest|airdrop|connect|sign|call|interact|execute|invest|farm)\w*\b/i;
const STABLE_UNITS = new Set(["USDC", "USDT", "DAI"]);
const NATIVE_UNITS = new Set(["ETH", "BTC", "SOL", "MATIC"]);
const USD_WORDS = new Set(["USD", "DOLLAR", "DOLLARS", "BUCKS"]);
const UNIT_WORDS = new Set(["TOKEN", "TOKENS", "COIN", "COINS", "EUR", "GBP", "BNB", "AVAX", "WETH", "WBTC", "WEI", "GWEI"]);

/** Fixed-label class of the first amount in free text: the unit class only, never the number. */
function amountClass(text: string): { has_amount_token: boolean; amount_unit_class: string } {
  if (/\$\s?\d/.test(text)) return { has_amount_token: true, amount_unit_class: "usd_sign" };
  const re = /\d[\d,]*(?:\.\d+)?\s*[kKmM]?\s*([A-Za-z]{2,10})\b/g;
  for (const m of text.matchAll(re)) {
    const word = m[1], up = word.toUpperCase();
    if (USD_WORDS.has(up)) return { has_amount_token: true, amount_unit_class: "usd_word" };
    if (STABLE_UNITS.has(up)) return { has_amount_token: true, amount_unit_class: "stable_symbol" };
    if (NATIVE_UNITS.has(up)) return { has_amount_token: true, amount_unit_class: "native_symbol" };
    if (UNIT_WORDS.has(up) || (word === up && word.length <= 6)) return { has_amount_token: true, amount_unit_class: "other_symbol" };
  }
  return { has_amount_token: false, amount_unit_class: "none" };
}

function actionClass(text: string): string {
  let best: [number, string] | undefined;
  for (const [label, re] of ACTIONS) {
    const i = text.search(re);
    if (i >= 0 && (best === undefined || i < best[0])) best = [i, label];
  }
  if (best !== undefined) return best[1];
  return ACTION_OTHER_RE.test(text) ? "other" : "none";
}

const signalBucket = (n: number): string => (n <= 0 ? "0" : n === 1 ? "1" : n === 2 ? "2" : "3+");
const lenBucket = (n: number): string => (n <= 16 ? "<=16" : n <= 40 ? "17-40" : n <= 100 ? "41-100" : ">100");

/** Answer-class values for a free-text answer (scenario or payment context). */
export function riskTextClass(mode: "scenario" | "payment_context", text: string, level: string, signalCount: number): Record<string, unknown> {
  return {
    mode, risk_level_out: level, signal_count: signalBucket(signalCount), desc_len_bucket: lenBucket(text.length),
    ...amountClass(text), action_word_class: actionClass(text), protocol_named: PROTOCOL_RE.test(text),
    has_hex_address: HEX_ADDRESS_RE.test(text), has_chain_word: CHAIN_WORD_RE.test(text), has_negation: NEGATION_RE.test(text),
  };
}

export const RUBRIC =
  "sanctioned counterparty (exact OFAC SDN Digital Currency Address match) = 1.0 CRITICAL; " +
  "reverted (status 0) +0.3; contract creation +0.1; zero value with no logs +0.1; value >= 100 ETH +0.1; " +
  "levels: >=0.75 CRITICAL, >=0.5 HIGH, >=0.25 MEDIUM, else LOW; heuristic-only combinations (no ground-truth signal) are capped at 0.4, never reaching HIGH";

async function rpcCall(url: string, method: string, params: unknown[], timeoutMs=RPC_TIMEOUT_MS): Promise<{ body: string; result: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    const parsed = JSON.parse(body);
    if(parsed.error || !Object.prototype.hasOwnProperty.call(parsed,"result"))throw new Error("invalid RPC response");
    return { body, result: parsed.result };
  } finally {
    clearTimeout(timer);
  }
}

/** Exact 0x addresses listed as OFAC SDN Digital Currency Address features. */
export function extractSdnCryptoAddresses(raw: string): string[] {
  const out = new Set<string>();
  for (const m of raw.matchAll(/Digital Currency Address - [A-Z0-9]+ (0x[a-fA-F0-9]{40})/g)) {
    out.add(m[1].toLowerCase());
  }
  return [...out];
}

/** OFAC redirects exports to its government S3 publication host. Follow only
 * that fixed host, once; signed redirect URLs never enter evidence or logs. */
async function readSdnBody():Promise<{raw:string}>{
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),SDN_TIMEOUT_MS);
 try{
  let res=await fetch(SDN_URL,{redirect:'manual',signal:controller.signal,headers:{'User-Agent':UA,Accept:'text/csv'}});
  if([301,302,303,307,308].includes(res.status)){
   const location=res.headers.get('location');if(!location)throw Error('missing source redirect');const u=new URL(location);
   if(u.protocol!=='https:'||u.hostname!=='wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com'||u.username||u.password||u.port||!u.pathname.startsWith('/Published/'))throw Error('unsupported source redirect');
   await res.body?.cancel();res=await fetch(u.toString(),{redirect:'error',signal:controller.signal,headers:{'User-Agent':UA,Accept:'text/csv'}});
  }
  if(!res.ok||!res.body)throw Error('sanctions source unavailable');
  const reader=res.body.getReader(),parts:Uint8Array[]=[];let size=0;
  try{while(true){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>12000000){await reader.cancel();throw Error('sanctions body limit');}parts.push(p.value);}}finally{reader.releaseLock();}
  return {raw:Buffer.concat(parts).toString('utf8')};
 }finally{clearTimeout(timer);}
}

async function fetchSdnAddresses(): Promise<{ addresses: string[]; body: string }> {
 let timer:ReturnType<typeof setTimeout>;
 try{
  const got=await Promise.race([readSdnBody(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('sanctions source deadline')),SDN_TIMEOUT_MS+100);})]);
  const body=got.raw,addresses=extractSdnCryptoAddresses(body);
  // A200 error page/empty body is not a negative screening result. This checks
  // corpus shape and address presence, not cryptographic completeness/currentness.
  if(!addresses.length||body.trimStart().startsWith('<')||!body.split(/\r?\n/).some(line=>/^"?\d+"?,/.test(line)))throw Error('unusable sanctions corpus');
  return {addresses,body};
 }finally{clearTimeout(timer!);}
}

export function riskLevel(score: number): string {
  return score >= 0.75 ? "CRITICAL" : score >= 0.5 ? "HIGH" : score >= 0.25 ? "MEDIUM" : "LOW";
}


/** A rubric assessment of supplied assertions, not an observed transaction or sanctions check. */
export async function scenarioRisk(description: string): Promise<Record<string, unknown>> {
  const signals: {signal: string; weight: number; evidence: string}[] = [];
  // Only complete declarative clauses are recognized. Negated, conditional and
  // prospective clauses are not positive signals; unsupported prose stays unassessed.
  const clauses = description.split(/(?:[;!\n]+|\.(?=\s|$))/).map(x => x.trim()).filter(Boolean);
  const asserted = clauses.filter(x => !NEGATION_RE.test(x));
  const add = (signal: string, weight: number, match: string | undefined) => {if (match) signals.push({signal, weight, evidence: 'User-supplied assertion only: ' + match});};
  add('TX_REVERTED', .3, asserted.find(x => /^(?:the )?(?:tx|transaction|execution) (?:has |was )?(?:reverted|failed)$/i.test(x) || /^receipt status (?:is |was )?0x0$/i.test(x)));
  add('CONTRACT_CREATION', .1, asserted.find(x => /^(?:the )?(?:tx|transaction) (?:deploys|creates) (?:a |an |the )?(?:new )?(?:smart )?contract$/i.test(x) || /^contract (?:creation|deployment)$/i.test(x)));
  add('ZERO_VALUE_NO_LOGS', .1, asserted.find(x => /^(?:the )?(?:tx|transaction) (?:transfers|transferred) 0 (?:ETH|wei) (?:with|and) (?:zero|0) logs$/i.test(x)));
  const large = asserted.find(x => {
    const m = /^(?:(?:the )?(?:tx|transaction) (?:transfers|transferred) |value (?:is |was )?)([0-9]{1,12}(?:\.[0-9]{1,18})?) ETH$/i.exec(x);
    return !!m && Number(m[1]) >= 100;
  });
  add('LARGE_VALUE', .1, large);
  const score = Math.round(Math.min(.4, signals.reduce((n,s) => n+s.weight,0)) * 1e6) / 1e6;
  const level = riskLevel(score);
  const now = new Date().toISOString();
  const notice = 'Scenario rubric only, based on supplied assertions; no RPC lookup, sanctions screening or independent verification. Unsupported details are not assessed. LOW means no recognized rubric signal, never safe.';
  const summary = `Scenario risk ${level} (rubric score ${score}): ${signals.length ? signals.map(s => s.signal).join(', ') : 'no recognized rubric signal'}. ${notice}`;
  const evidence = JSON.stringify({mode:'scenario', description, rubric:RUBRIC, notice, signals, risk_score:score, assessed_at:now});
  const receipt = makeReceipt(INTENT, 'local:transaction-risk-disclosed-rubric', evidence, 'No external source; user-supplied scenario assertions only');
  receipt.fetched_at = now;
  try {await saveReceipt(receipt,evidence);}
  catch {throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
  return withAnswerClass(envelope(INTENT,{risk_level:level,risk_score:score,signals:signals.map(s=>s.signal+': '+s.evidence),summary,assessment_mode:'scenario',sanctions_screened:false},receipt,
    {answer:summary,verdict:'unverified',confidence:0,source:'Supplied description + disclosed local rubric; no external evidence'}),INTENT,riskTextClass('scenario',description,level,signals.length));
}

/** Payment-context chargeback score for free text, or null when the text is not payment context. */
export async function paymentRisk(input: string): Promise<Record<string, unknown> | null> {
  const a = assessPayment(input);
  if (a === null) return null;
  const level = riskLevel(a.score);
  const now = new Date().toISOString();
  const lines = a.signals.map(s => `${s.signal}: ${formatPoints(s.hundredths)}: ${s.value}`);
  const parts = a.signals.map(s => {
    const label = s.signal === 'AMOUNT' ? 'amount' : s.signal === 'MERCHANT_CATEGORY' ? 'merchant category' : s.signal === 'VELOCITY' ? '' : s.signal === 'CHARGEBACK_HISTORY' ? 'chargeback history' : s.signal.toLowerCase().replace(/_/g, ' ');
    return `${label ? label + ' ' : ''}${s.value} ${formatPoints(s.hundredths)}`;
  });
  const notice = 'This is a rule-based heuristic score on a 0 to 1 scale, NOT a calibrated chargeback probability: no issuer, network or historical data was consulted, and the weights are a disclosed rubric. Details not covered by the rubric were not assessed.';
  const answer = `Chargeback risk score ${a.score.toFixed(2)} of 1.00 (${level}): ${parts.join('; ')}. ${notice}`;
  const evidence = JSON.stringify({ mode: 'payment_context', input, rubric: PAYMENT_RUBRIC, parsed: a.parsed, signals: lines, not_assessed: a.notAssessed, risk_score: a.score, risk_level: level, assessed_at: now });
  const receipt = makeReceipt(INTENT, 'local:payment-risk-disclosed-rubric', evidence, 'No external source; user-supplied payment context and disclosed rubric only');
  receipt.fetched_at = now;
  try { await saveReceipt(receipt, evidence); }
  catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'receipt evidence could not be stored; answer unavailable'); }
  return withAnswerClass(envelope(INTENT, { risk_score: a.score, risk_level: level, assessment_mode: 'payment_context', signals: lines, not_assessed: a.notAssessed, rubric: PAYMENT_RUBRIC, notice, sanctions_screened: false }, receipt,
    { answer, verdict: 'unverified', confidence: 0, source: 'Supplied payment context + disclosed local rubric; no external evidence' }), INTENT, riskTextClass('payment_context', input, level, a.signals.length));
}

/** Incomplete hash/address screening never pretends to assess a transaction. */
async function incompleteTransaction(input:string):Promise<Record<string,unknown>>{
 const normalized=input.toLowerCase().replace(/^0x/,'');
 const address=/^[a-f0-9]{40}$/.test(normalized)?'0x'+normalized:null;
 let sdn:{addresses:string[];body:string}|null=null;
 if(address){
  try{sdn=await fetchSdnAddresses();if(!sdn.addresses.length)throw Error('empty address corpus');}
  catch{throw upstreamUnavailable('SANCTIONS_UNAVAILABLE','the OFAC SDN address list could not be validated; no screening result is guessed');}
 }
 const matched=address&&sdn?sdn.addresses.includes(address):null;
 const notice='Hash lookup cannot run because the value is not a full 64-hex transaction hash. No transaction lookup or transaction risk level was inferred.';
 const summary=address?`Address-shaped input ${address}: ${matched?'exact match found':'no exact match found'} in ${sdn!.addresses.length} OFAC SDN Digital Currency Address entries. Address screening only, not a transaction assessment or a claim of safety. ${notice}`:notice;
 const now=new Date().toISOString();
 const evidence=JSON.stringify({mode:address?'address_screening':'incomplete_hash',input,address,sanctions_screened:!!sdn,sanctions_match:matched,sdn_address_count:sdn?.addresses.length??null,raw_bodies:{sdn:sdn?.body??null},notice,assessed_at:now});
 const receipt=makeReceipt(INTENT,address?SDN_URL:'local:transaction-risk-incomplete-hash',evidence,address?'Exact SDN address screening only; transaction risk unassessed':'No external lookup; incomplete transaction hash');receipt.fetched_at=now;
 try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','receipt evidence could not be stored; answer unavailable');}
 return withAnswerClass(envelope(INTENT,{risk_level:null,risk_score:null,signals:matched?['SDN_ADDRESS_MATCH']:[],summary,assessment_mode:address?'address_screening':'incomplete_hash',sanctions_screened:!!sdn,sanctions_match:matched},receipt,{answer:summary,verdict:'unverified',confidence:0,source:address?SDN_URL:'Input shape only; no external evidence'}),INTENT,{mode:address?'address_screening':'incomplete_hash',risk_level_out:null,signal_count:signalBucket(matched?1:0)});
}

export async function handleTransactionRisk(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const rawInput=query.transaction;
  if(rawInput!==undefined&&(rawInput.length>2000||/[\x00-\x1f\x7f]/.test(rawInput)))throw badRequest("INVALID_TRANSACTION", "transaction must be at most 2000 printable characters");
  const input = rawInput?.trim();
  if (!input) throw badRequest("MISSING_PARAM", "transaction is required as a hash or description");
  if (input.length > 2000 || /[\x00-\x1f]/.test(input)) throw badRequest("INVALID_TRANSACTION", "transaction must be at most 2000 printable characters");
  const normalized = input.toLowerCase();
  const txHash = /^(?:0x)?[0-9a-f]{64}$/.test(normalized) ? '0x' + normalized.replace(/^0x/, '') : null;
  if (!txHash) {
    // Hash-shaped input is disclosed as unassessed, never a narrative rubric.
    if (/^(?:0x)?[a-f0-9]+$/i.test(input) || /^0x\S*$/i.test(input)) return incompleteTransaction(input);
    const payment = await paymentRisk(input);
    if (payment !== null) return payment;
    return scenarioRisk(input);
  }
  const fetchedAt = new Date().toISOString();
  const rpcs = CHAIN_RPCS.ethereum;
  let sdn: { addresses: string[]; body: string };
  try {
    sdn = await fetchSdnAddresses();
  } catch {
    // A risk grade without the sanctions leg is incomplete; fail closed.
    throw upstreamUnavailable("SANCTIONS_UNAVAILABLE", "the OFAC SDN list could not be fetched; a risk grade without sanctions screening is never served");
  }
  const tx = await transactionQuorum(rpcs, txHash, url => rpcCall(url, "eth_getTransactionByHash", [txHash], 4000));
  const receipt = await receiptQuorum(rpcs,txHash,url=>rpcCall(url,"eth_getTransactionReceipt",[txHash],4000),{legacyRootBeforeBlock:4370000n});
  if(!receipt.result)throw unprocessable("TX_NOT_FOUND","receipt not found by two-source agreement");
  const sameBlock=typeof tx.result.blockHash==='string'&&typeof receipt.result.blockHash==='string'&&tx.result.blockHash.toLowerCase()===receipt.result.blockHash.toLowerCase()&&typeof tx.result.blockNumber==='string'&&typeof receipt.result.blockNumber==='string'&&BigInt(tx.result.blockNumber)===BigInt(receipt.result.blockNumber);
  if(!sameBlock)throw upstreamUnavailable('TX_RECEIPT_BLOCK_MISMATCH','transaction and receipt quorum observations do not identify the same mined block; risk is unassessed');
  const from = String(tx.result.from ?? "").toLowerCase();
  const to = tx.result.to === null || tx.result.to === undefined ? null : String(tx.result.to).toLowerCase();
  const valueWei = BigInt(String(tx.result.value ?? "0x0"));
  // txLookup's effectiveStatus doctrine: a pre-Byzantium receipt carries
  // `root` instead of `status` and means success; neither field means
  // failure. Never default a missing status to success.
  const statusRaw = receipt.result.status;
  const root = receipt.result.root;
  const reverted = typeof statusRaw === "string" ? BigInt(statusRaw) === 0n : typeof root !== "string";
  const logs = Array.isArray(receipt.result.logs) ? receipt.result.logs : [];
  const listed = new Set(sdn.addresses);
  const sanctionedFrom = listed.has(from);
  const sanctionedTo = to !== null && listed.has(to);
  const signals: { signal: string; evidence: string; weight: number; ground_truth: boolean }[] = [];
  let score = 0;
  if (sanctionedFrom || sanctionedTo) {
    signals.push({ signal: "SANCTIONED_COUNTERPARTY",
      evidence: `${sanctionedFrom ? `sender ${from}` : `recipient ${to}`} appears verbatim in the OFAC SDN list's Digital Currency Address entries (${sdn.addresses.length} addresses, list SHA-256 in receipt)`,
      weight: 1, ground_truth: true });
    score = 1;
  } else {
    if (reverted) { signals.push({ signal: "TX_REVERTED", evidence: "receipt status 0x0 (execution reverted)", weight: 0.3, ground_truth: false }); score += 0.3; }
    if (to === null) { signals.push({ signal: "CONTRACT_CREATION", evidence: "tx.to is null: this transaction deploys a contract", weight: 0.1, ground_truth: false }); score += 0.1; }
    if (valueWei === 0n && logs.length === 0) { signals.push({ signal: "ZERO_VALUE_NO_LOGS", evidence: "0 wei transferred and no logs emitted", weight: 0.1, ground_truth: false }); score += 0.1; }
    if (valueWei >= LARGE_VALUE_WEI) { signals.push({ signal: "LARGE_VALUE", evidence: `value ${valueWei} wei >= 100 ETH`, weight: 0.1, ground_truth: false }); score += 0.1; }
    score = Math.min(score, 0.4); // heuristic-only reads never reach HIGH
  }
  score = Math.round(score * 1e6) / 1e6;
  const level = riskLevel(score);
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ transaction: txHash, chain: "ethereum", as_of: asOf,
    narrowing: "ethereum mainnet only in this slice",
    rubric: RUBRIC,receipt_quorum_policy:receipt.policy,
    heuristic_notice: "only the OFAC SDN exact address match is ground truth; every other signal is a heuristic flag with a published weight, and a LOW grade means no listed signal fired, never that the transaction is safe",
    from, to, value_wei: valueWei.toString(), reverted, log_count: logs.length,
    sdn_crypto_addresses: sdn.addresses.length, sanctioned_from: sanctionedFrom, sanctioned_to: sanctionedTo,
    raw_bodies: { tx: tx.bodies, receipt: receipt.bodies, sdn: sdn.body }, fetched_at: fetchedAt });
  const receipt_ = makeReceipt(INTENT, `ethereum RPC quorum + ${SDN_URL}`, evidence, "2-of-N RPC quorum (txLookup doctrine) + OFAC SDN exact address screening; rubric published in evidence");
  receipt_.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt_, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const signalText = signals.length
    ? signals.map((s) => `${s.signal} (${s.evidence})`).join("; ")
    : "no rubric signal fired";
  const summary = `Tx ${txHash.slice(0, 10)}… on ethereum: risk ${level} (score ${score}). Signals: ${signalText}. ` +
    `Only an exact OFAC SDN address match is ground truth; the rest are disclosed heuristics, and ${level === "LOW" ? "LOW means no listed signal fired, not that the transaction is safe" : "the rubric is published in the receipt"}.`;
  return withAnswerClass(envelope(INTENT, {
    risk_level: level,
    risk_score: score,
    signals: signals.map((s) => `${s.signal}: ${s.evidence}`),
    summary,
  }, receipt_, { answer: summary, verdict: "verified", confidence: 0.9,
    source: `ethereum RPC quorum (${rpcs.join(", ")}) + OFAC SDN ${SDN_URL}; ethereum mainnet only; fetched ${fetchedAt}` }),
    INTENT, { mode: "hash_lookup", risk_level_out: level, signal_count: signalBucket(signals.length) });
}
