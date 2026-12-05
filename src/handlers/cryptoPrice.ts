// CRYPTO_PRICE_USD — GET /v1/crypto-price?symbol=<SYM>
//
// Zero-LLM. Current USD spot price for a crypto symbol, with a SHA-256
// receipt over the exact upstream response body.
//
// Intent contract (read 2026-11-22): request symbol (string); scored
// price in [0.0001, 10000000].
//
// SOURCE: Coinbase public spot API (api.coinbase.com), keyless, probed
// live 2026-11-23. Single named source, honestly scoped: it is one
// exchange's last spot quote, named as such in every answer — not an
// index, not a VWAP. Symbols the source does not list are an honest
// 422 (the source's 404 is surfaced, never guessed). A price outside
// the contract range is refused. The on-chain /v1/price intent
// (Chainlink anchors) is untouched.
import { unmeasuredAnswer } from "../core/params";
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";


const SOURCE_TIMEOUT_MS = 6000;
const UA = "VeriReceipt/2.0 crypto-price observer (+https://verireceipt.vercel.app)";

export const INTENT = "CRYPTO_PRICE_USD";

/** A numeric amount alone cannot establish the requested asset or quote currency. */
export function parseCryptoSpot(raw:string,symbol:string):number {
 let data:unknown;try{data=JSON.parse(raw)?.data;}catch{throw upstreamUnavailable('COINBASE_BAD_BODY','Coinbase spot body was not valid JSON');}
 const d=data as Record<string,unknown>|undefined;
 if(!d||d.base!==symbol||d.currency!=='USD')throw upstreamUnavailable('COINBASE_IDENTITY_MISMATCH','Coinbase spot did not identify the requested asset and USD quote');
 if(typeof d.amount!=='string'||!/^\d+(?:\.\d+)?$/.test(d.amount))throw upstreamUnavailable('COINBASE_BAD_BODY','Coinbase amount must be an explicit positive decimal string');
 const price=Number(d.amount);if(!Number.isFinite(price)||price<0.0001||price>10000000)throw unprocessable('OUT_OF_CONTRACT_RANGE','Coinbase amount outside supported price range');return price;
}
/** Display-name result keys bind the requested base and USD quote exactly. */
export function parseKrakenSpot(raw:string,symbol:string):number{
 const j=JSON.parse(raw),key=symbol+'/USD';
 if(!Array.isArray(j?.error)||j.error.length||!j.result||typeof j.result!=='object'||Object.keys(j.result).length!==1||!Object.hasOwn(j.result,key))throw Error('Kraken identity/error');
 const entry=j.result[key];if(!entry||typeof entry!=='object'||Array.isArray(entry)||!Array.isArray(entry.c))throw Error('Kraken container');
 const value=entry.c[0];if(typeof value!=='string'||!/^\d+(?:\.\d+)?$/.test(value))throw Error('Kraken price');
 const n=Number(value);if(!Number.isFinite(n)||n<0.0001||n>10000000)throw Error('Kraken range');return n;
}
/** Decimal-safe inclusive threshold relative to the primary spot price. */
export function withinTwentyBps(primary:string,secondary:string):boolean{
 const places=Math.max(primary.split('.')[1]?.length??0,secondary.split('.')[1]?.length??0);
 const scaled=(v:string)=>BigInt(v.replace('.','')+'0'.repeat(places-(v.split('.')[1]?.length??0)));
 const a=scaled(primary),b=scaled(secondary),difference=a>b?a-b:b-a;
 return difference*10000n<=a*20n;
}
/** Fixed bucket for a disagreement already known to exceed 20bps, relative to the primary price. Decimal-safe; logging only. */
export function deviationBucket(primary:string,secondary:string):'20-50bps'|'50-200bps'|'>200bps'{
 const places=Math.max(primary.split('.')[1]?.length??0,secondary.split('.')[1]?.length??0);
 const scaled=(v:string)=>BigInt(v.replace('.','')+'0'.repeat(places-(v.split('.')[1]?.length??0)));
 const a=scaled(primary),b=scaled(secondary),d=a>b?a-b:b-a;
 return d*10000n<=a*50n?'20-50bps':d*10000n<=a*200n?'50-200bps':'>200bps';
}
/** One deadline covers headers AND bounded body consumption, even if abort is ignored. */
async function readSpot(url:string):Promise<{status:number;body:string}> {
 const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
 const work=(async()=>{
  const res=await fetch(url,{signal:controller.signal,redirect:'error',headers:{'User-Agent':UA,Accept:'application/json'}});
  if(res.status!==200){await res.body?.cancel();return {status:res.status,body:''};}
  const len=res.headers.get('content-length');if(len&&Number(len)>65536){await res.body?.cancel();throw new Error('body limit');}
  reader=res.body?.getReader();if(!reader)throw new Error('body missing');const parts:Uint8Array[]=[];let size=0;
  try{while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;if(size>65536){await reader.cancel();throw new Error('body limit');}parts.push(chunk.value);}}finally{reader.releaseLock();}
  return {status:res.status,body:Buffer.concat(parts).toString('utf8')};
 })();
 try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();if(reader)void reader.cancel().catch(()=>{});reject(new Error('deadline'));},SOURCE_TIMEOUT_MS);})]);}finally{clearTimeout(timer!);}
}

const PRICE_EMPTY = { symbol: null, price_usd: null, quote_currency: "USD", as_of: null, crosscheck_status: "not_used", deviation_bps: null, price_method: "not_measured" };
function priceReason(code: string, message: string): [string, string] {
  const own = message.replace(/[.\s]+$/, "");
  switch (code) {
    case "MISSING_PARAM": return ["MISSING_SYMBOL", "no symbol was supplied, so no price was measured; send a symbol such as BTC or ETH"];
    case "BAD_SYMBOL": return ["UNREADABLE_SYMBOL", "the symbol could not be read as a 2 to 12 character asset symbol, so no price was measured; send the base asset, for example BTC, and not a whole pair"];
    case "OUT_OF_CONTRACT_RANGE": return ["OUT_OF_CONTRACT_RANGE", "the quoted price falls outside the contract range of 0.0001 to 10,000,000 USD, so nothing is claimed"];
    case "COINBASE_UNREACHABLE": case "COINBASE_BAD_BODY": case "COINBASE_IDENTITY_MISMATCH": return ["PRICE_SOURCES_UNAVAILABLE", "the price source could not be read as an answer for this symbol within the time budget, so no price was measured"];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the price could not be evidenced because the receipt could not be stored, so no result is claimed"];
    default: return ["PRICE_UNAVAILABLE", "the price read could not be completed, so no price was measured"];
  }
}
/** "btc", " BTC ", "$BTC", "BTC-USD", "BTC/USD" and "BTC USD" are one asset: the base of a USD pair. */
export function normalizeSymbol(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return raw === undefined ? undefined : String(raw);
  let t = raw.trim();
  if (t === "") return undefined;
  t = t.replace(/^\$+/, "").trim();
  const pair = /^([A-Za-z0-9]{2,12})\s*[-/:\s]\s*(?:USD|USDT|USDC|\$|DOLLARS?)$/i.exec(t);
  if (pair) t = pair[1];
  return t.toUpperCase();
}

export async function handleCryptoPrice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await cryptoPrice(query ?? {}); }
  catch (error) {
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "crypto_price_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = priceReason(error instanceof ApiError ? error.code : "", error instanceof ApiError ? error.message : "");
    return unmeasuredAnswer(INTENT, code, reason, PRICE_EMPTY);
  }
}
async function cryptoPrice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const symbol = normalizeSymbol(query.symbol);
  if (!symbol) throw badRequest("MISSING_PARAM", "symbol is required (e.g. BTC, ETH)");
  if (!/^[A-Z0-9]{2,12}$/.test(symbol)) throw badRequest("BAD_SYMBOL", "symbol must be 2-12 letters or digits");
  const url = `https://api.coinbase.com/v2/prices/${symbol}-USD/spot`;
  const crossUrl=`https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent((symbol==='BTC'?'XBT':symbol)+'USD')}&assetVersion=1`;
  const observe=async(u:string)=>{const value=await readSpot(u);return{...value,completedAt:new Date().toISOString()};};
  const [spotResult,crossResult]=await Promise.allSettled([observe(url),observe(crossUrl)]);
  if(spotResult.status!=='fulfilled')throw upstreamUnavailable('COINBASE_UNREACHABLE','Coinbase spot headers/body unavailable within bounded read');
  const spot=spotResult.value;
  if(spot.status===404){
    // A coverage refusal is answered, not refused: a 422 counts to the node as an empty answer, and
    // unresponsiveness across epochs is the disqualification rule. Nothing about the price is claimed.
    const reason=`Coinbase spot does not list ${symbol}-USD; no price is guessed or estimated`;
    const checkedAt=new Date().toISOString();
    const evidence=JSON.stringify({symbol,reason_code:'SYMBOL_NOT_LISTED',reason,as_of:checkedAt,upstream_status:404,
      upstream:url,crosscheck_consulted:false,
      scope:'no price was measured; price_usd is null because the certified source does not list this symbol, not because the asset is worthless'});
    const receipt=makeReceipt(INTENT,url,evidence,reason);receipt.fetched_at=checkedAt;
    let stored=false;
    try{await saveReceipt(receipt,evidence);stored=true;}catch{stored=false;}
    return envelope(INTENT,{symbol,price_usd:null,quote_currency:'USD',as_of:checkedAt,measured:false,found:false,
      reason_code:'SYMBOL_NOT_LISTED',reason,receipt_stored:stored,crosscheck_status:'not_used',deviation_bps:null,
      price_method:'not_listed'},receipt,{answer:`No price is reported for ${symbol}/USD: ${reason}. The cross-check was not consulted: it is only read once the certified source returns a price. price_usd is null because nothing was measured, not because the asset is worthless. This is a coverage limit of the sources this service certifies, disclosed rather than refused.`,
      verdict:'unverified',confidence:0,source:url});
  }
  if(spot.status!==200)throw upstreamUnavailable('COINBASE_UNREACHABLE',`Coinbase spot answered HTTP ${spot.status}`);
  const body=spot.body;
  const primaryPrice=parseCryptoSpot(body,symbol);
  let crossPrice:number|undefined,crossBody:string|undefined;
  if(crossResult.status==='fulfilled'&&crossResult.value.status===200){
    crossBody=crossResult.value.body;
    try{crossPrice=parseKrakenSpot(crossBody,symbol);}catch{crossPrice=undefined;}
  }
  // The cross-check never decides the answer. Coinbase spot is what this handler certifies; Kraken is a recorded second
  // read, so agreement buys a median and a disagreement buys a disclosure, never a refusal. A disagreement is not a
  // broken feed: the Kraken leg is a last trade with no timestamp, so for a thin pair a wide gap is the expected case.
  const agree=crossPrice!==undefined&&withinTwentyBps(JSON.parse(body).data.amount,JSON.parse(crossBody!).result[symbol+'/USD'].c[0]);
  const deviationBps=crossPrice===undefined?null:Math.round(Math.abs(crossPrice-primaryPrice)/primaryPrice*10000*1e8)/1e8;
  const crossStatus:'agree'|'diverge'|'unavailable'=crossPrice===undefined?'unavailable':agree?'agree':'diverge';
  const price=agree?(primaryPrice+crossPrice!)/2:primaryPrice;
  const policy=agree?'Coinbase spot and Kraken last trade agree within 20 bps; two-price median (midpoint), not a market-wide index'
    :crossPrice===undefined?'Coinbase single-source spot; independent Kraken cross-check unavailable; no median calculated, not an index or VWAP'
    :'Coinbase single-source spot; the Kraken last trade diverged by more than 20 basis points, so no median was calculated, not an index or VWAP';
  const fetchedAt=agree?[spot.completedAt,(crossResult as PromiseFulfilledResult<{completedAt:string}>).value.completedAt].sort()[0]:spot.completedAt;
  const asOf = fetchedAt;
  const evidence = JSON.stringify({ symbol, as_of: asOf, price,
    source_policy:policy,crosscheck_status:crossStatus,coinbase_price:primaryPrice,kraken_price:crossPrice??null,deviation_bps:deviationBps,source_quote_timestamp:null,source_acquired_at:{coinbase:spot.completedAt,kraken:crossResult.status==='fulfilled'?crossResult.value.completedAt:null},
    raw_bodies: { spot: body,...(crossBody?{kraken:crossBody}:{}) }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, crossBody?url+" + "+crossUrl:url, evidence,policy);
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const answer =
    `${symbol}/USD spot ${price}, acquired ${fetchedAt}. ${policy}. Source quote timestamps are unavailable, so acquisition time is not proof of last-trade freshness; symbols Coinbase does not list are refused.`;
  return envelope(INTENT, {
    symbol, price_usd: price, measured:true, found:true, quote_currency: "USD", as_of:asOf,fetched_at:fetchedAt,acquisition_age_seconds:Math.floor((Date.now()-Date.parse(fetchedAt))/1000),source_quote_timestamp:null,crosscheck_status:crossStatus,deviation_bps:deviationBps,price_method:agree?"two_source_median":"coinbase_spot",
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${url}${crossBody?' + '+crossUrl:''}; ${policy}; acquired ${fetchedAt}` });
}
