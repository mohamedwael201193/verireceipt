import {isIP} from 'node:net';
import {normalizeMetric} from '../handlers/onchainMetric';
import {dateAgeBucket} from './dateAgeBucket';
import {byteLenBucket} from './answerClass';
import {ACADEMIC_RECENT_RE} from '../handlers/academicSearch';
import {FOOTBALL_WORD_RE} from '../handlers/sportsScore';
import {vendorVatInputClass} from '../handlers/vendorVerify';
import {gridRefusalClass,gridZoneShape,gridLiveFailureFields} from '../handlers/gridPrice';
import {PAST_WEATHER_BINDINGS} from '../handlers/weatherWired';
import {TOKEN_CONTRACTS,ADDRESS_RE} from '../handlers/tokenContracts';
import {liquidityChain,liquidityPair} from './liquiditySelectors';
import {stripTvlWrapper} from '../handlers/tvl';
import {patchInputClass} from '../handlers/codePatchVerify';
// Coarse, fixed-label classes of a rejected input for the refusal_param_class log line.
// Only labels from fixed lists are returned. The raw value, or any part of it outside the lists, is never logged.
const BASE_CHAINS=['gnosis','celo','blast','fantom','linea','scroll','zksync','mantle','metis','moonbeam','moonriver','cronos','aurora','harmony','kava','klaytn','sei','sui','aptos','near','cosmos','tron','ton','cardano','polkadot','tezos','stellar','xrp','ripple','litecoin','dogecoin','bitcoin','solana','avalanche','bsc','bnb','polygon','arbitrum','optimism','base','ethereum','zora','mode','taiko','manta','berachain','sonic','unichain','ink','abstract','hyperliquid','monad'];
// Popular aliases: logging labels only, nothing here changes which chains are served.
const ALIAS_CHAIN_LABELS=['eth','matic','avax','bnbchain','arbitrum-one','op-mainnet','mainnet','polygon-pos','base-mainnet','zkevm','pulsechain','bitcoin-cash','monad','berachain','unichain','sonic','ink','soneium','abstract','taiko','manta','mint','opbnb','arbitrum-nova','polygon-zkevm','linea-mainnet','scroll-mainnet'];
const CHAINS=new Set([...BASE_CHAINS,...ALIAS_CHAIN_LABELS]);
const MACRO_TOKENS=new Set(['gdp','growth','per','capita','real','nominal','inflation','unemployment','rate','cpi','population','trade','debt','interest','other']);
export function chainClass(raw:string|undefined):string{const k=(raw??'').trim().toLowerCase();return CHAINS.has(k)?k:'other';}
const NETWORK_WORDS=new Set(['mainnet','testnet','chain','network','pos','l1','l2','evm']);
/** Fixed-label shape of a chain value. Only labels from fixed lists; the raw text or any part of it outside the lists is never returned. */
export function chainShape(raw:string|undefined):Record<string,unknown>{
 const v=raw??'';
 const n=v.length;
 const tokens=v.toLowerCase().split(/[\s-]+/).filter(Boolean);
 const first=tokens[0]??'';
 return {
  len_bucket:n===0?'0':n<=3?'1-3':n<=8?'4-8':n<=16?'9-16':n<=32?'17-32':'>32',
  has_space:/\s/.test(v),has_hyphen:v.includes('-'),
  ascii:/^[\x00-\x7f]*$/.test(v),
  first_token_known:CHAINS.has(first)?first:'none',
  has_network_word:tokens.some(t=>NETWORK_WORDS.has(t)),
  case_variant:v===v.toLowerCase()?'lower':v===v.toUpperCase()?'upper':'mixed'
 };
}
/** Every request parameter name the miner serves (miner.yaml endpoints plus the logged aliases). Names outside it are only counted. */
const REQUEST_SHAPE_KEYS=new Set(['address','amount','asset','base','bin','block','block_height','chain','chains','cik','company','country','currency','cve','cve_id','date','destination','domain','entity','event','form','form_type','from','from_currency','game','host','indicator','interval_start','ip','jurisdiction','lat','location','lon','metric','name','node_or_zone','origin','patch','pair','period','pool','project','protocol','query','question','quote','record_type','reference','retailer','route_or_flight','service','subject','symbol','target','ticker','to','to_currency','token','topic','transaction','tx_hash','url','validator_index','vat_number','vendor','window_hours','year']);
/** Fixed-label shape of a request's parameters: how many, which closed-list names, and how many others. Never an unlisted name or any value. */
export function requestShape(query:unknown):{param_count:0|1|2|'3+';keys_in_closed_list:string[];unknown_key_count:number}{
 const keys=query!==null&&typeof query==='object'?Object.keys(query as object):[];
 const known=[...new Set(keys.filter(k=>REQUEST_SHAPE_KEYS.has(k)))].sort();
 return {param_count:keys.length>=3?'3+':keys.length as 0|1|2,keys_in_closed_list:known,unknown_key_count:keys.filter(k=>!REQUEST_SHAPE_KEYS.has(k)).length};
}
/** Fixed-label class of a macro `country` value. Never the value. */
export function countryClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(/^[A-Za-z]{2}$/.test(v))return 'iso2';
 if(/^[A-Za-z]{3}$/.test(v))return 'iso3';
 if(/^[A-Za-z][A-Za-z .,'()-]{3,}$/.test(v))return 'name';
 return 'other';
}
/** Fixed-label class of a macro `year` value: yyyy, range or other. Never the value. */
export function yearClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(/^\d{4}$/.test(v))return 'yyyy';
 if(/^\d{4}\s*(?:-|to|\.\.|:)\s*\d{4}$/i.test(v))return 'range';
 return 'other';
}
export function indicatorType(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(/^[0-9a-f]{32}$/i.test(v))return 'md5';if(/^[0-9a-f]{40}$/i.test(v))return 'sha1';if(/^[0-9a-f]{64}$/i.test(v))return 'sha256';
 if(/^https?:\/\//i.test(v))return 'url';
 const ip=isIP(v);if(ip===4)return 'ip4';if(ip===6)return 'ip6';
 if(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(v))return 'domain';
 return 'other';
}
const OTHER_LEN_EDGES:[number,string][]=[[0,'0'],[15,'1-15'],[31,'16-31'],[32,'32'],[39,'33-39'],[40,'40'],[63,'41-63'],[64,'64'],[127,'65-127'],[128,'128'],[256,'129-256']];
/** Closed-vocabulary sub-class of an indicator that indicatorType() called "other". Labels and booleans only; never the value or any part of it. */
export function indicatorOtherClass(raw:string|undefined):Record<string,unknown>{
 const v=(raw??'').trim();
 const len_bucket=OTHER_LEN_EDGES.find(([max])=>v.length<=max)?.[1]??'>256';
 const charset=/^[0-9a-f]+$/i.test(v)?'hex':/^0x[0-9a-f]+$/i.test(v)?'hex_with_prefix':/^[a-z][a-z0-9+.-]*:\/\//i.test(v)?'has_scheme':/\s/.test(v)?'has_space':v.includes('/')?'has_slash':v.includes(':')?'has_colon':v.includes('.')?'has_dot':/^[A-Za-z0-9]+$/.test(v)?'alnum':/^[A-Za-z0-9_-]+$/.test(v)?'base64url':'mixed';
 const prefix_class=/^0x/i.test(v)?'0x':/^cve-/i.test(v)?'cve':/^ghsa-/i.test(v)?'ghsa':/^sha(?:-?\d+)?[:_-]/i.test(v)?'sha_word':/^md5[:_-]/i.test(v)?'md5_word':/^(?:npm|pip|pypi):/i.test(v)?'npm_pip':/^[A-Za-z][A-Za-z0-9]*[:_-]/.test(v)?'other':'none';
 return {len_bucket,charset,prefix_class,has_trailing_dot:v.endsWith('.'),has_upper:/[A-Z]/.test(v),defanged:v.includes('[.]')||/hxxp/i.test(v)};
}
export function macroTokens(raw:string|undefined):{indicator_tokens:string[];token_count:number}{
 const words=(raw??'').toLowerCase().match(/[a-z]+/g)??[];
 return {indicator_tokens:[...new Set(words.filter(w=>MACRO_TOKENS.has(w)))],token_count:words.length};
}
const KNOWN_SYMBOLS=new Set(Object.values(TOKEN_CONTRACTS).flatMap(m=>Object.keys(m)));
/** Fixed-label class of a token-holders `token` value: address, known_symbol, native, name_like or other. Never the value. */
export function tokenClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(ADDRESS_RE.test(v))return 'address';
 const u=v.toUpperCase();
 if(['ETH','POL','MATIC'].includes(u))return 'native';
 if(KNOWN_SYMBOLS.has(u))return 'known_symbol';
 if(/^[A-Za-z][A-Za-z0-9.' -]*$/.test(v)&&(v.includes(' ')||(v.length>=6&&/[a-z]/.test(v))))return 'name_like';
 return 'other';
}
/** Fixed-label class of a liquidity `pool` value: address, pair_alias, name or other. Never the value. */
export function poolClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(/^0x[0-9a-fA-F]{40}$/.test(v))return 'address';
 if(liquidityPair(v)!==null)return 'pair_alias';
 if(/^[A-Za-z][A-Za-z0-9.' %/-]*$/.test(v)&&/[A-Za-z]{3}/.test(v)&&/[ ]/.test(v))return 'name';
 return 'other';
}
const TVL_CHAIN_WORDS=new Set([...BASE_CHAINS,'ethereum','eth','bsc','bnb','polygon','arbitrum','optimism','base','avalanche','solana','sol','fantom','op','arb']);
/** Fixed-label class of a TVL `protocol` value: length bucket and booleans only. Never the value or any substring. */
export function tvlProtocolClass(raw:string|undefined):Record<string,unknown>{
 const v=(raw??'').trim();
 const words=v.toLowerCase().split(/[\s_-]+/).filter(Boolean);
 const last=words.length>1?words[words.length-1]:'';
 return {
  length_bucket:v.length<=8?'<=8':v.length<=16?'9-16':v.length<=32?'17-32':'>32',
  has_space:/\s/.test(v),has_hyphen:v.includes('-'),
  has_chain_suffix:last!==''&&TVL_CHAIN_WORDS.has(last),
  ascii_only:/^[\x00-\x7f]*$/.test(v),
  has_version_suffix:/(?:^|[\s_-])v\d+(?:\.\d+)*$/i.test(v),
  // True when the sentence-style wrapper stripper found something to strip
  // (the 2026-11-28 fix for "total value locked in ..." phrasings). A
  // boolean only, never the wrapper words or any part of the value.
  has_wrapper_phrase:stripTvlWrapper(v)!==null
 };
}
/** The chain a /v1/token-supply refusal asked for: the chain parameter,
 * else the "on <chain>" suffix of the free-text token input (the graded
 * refusals arrive as param_keys ["query"]). Never the value: only the
 * fixed chainClass label is logged. */
function tokenSupplyChainRaw(query:unknown):string|undefined{
 const chain=ownString(query,'chain');
 if(chain!==undefined)return chain;
 const text=ownString(query,'query')??ownString(query,'token');
 if(text===undefined)return undefined;
 // Cap before the suffix scan: the regex is linear per start position,
 // so an unbounded whitespace-heavy input costs quadratic time.
 return /\s+on\s+(.+)$/i.exec(text.slice(0,200))?.[1];
}
// Read lazily: the bindings live in a handler module, and a module-init read here would depend on which
// side of the cycle loads first. The class itself is unchanged.
let boundWeatherLocations:Set<string>|undefined;
const boundLocations=()=>boundWeatherLocations??=new Set(PAST_WEATHER_BINDINGS.map(b=>b.location.trim().toLowerCase()));
/** Fixed-label class of a token-supply token value on an UNSUPPORTED_TOKEN
 * refusal: a 0x contract address, a short symbol-like token, a name-like
 * token, or one containing whitespace. Never the value. Empty input logs
 * no class (an empty token refuses as MISSING_PARAM before this). */
export function supplyTokenClass(raw:string|undefined):string|undefined{
 const v=(raw??'').trim();
 if(!v)return undefined;
 if(ADDRESS_RE.test(v))return 'address';
 if(/\s/.test(v))return 'has_space';
 if(/^[A-Za-z0-9]{2,10}$/.test(v))return 'symbol';
 return 'name';
}
/** Fixed length bucket of a token-supply token value. Never the value. */
export function supplyTokenLenBucket(raw:string|undefined):string{const n=(raw??'').trim().length;return n<=4?'<=4':n<=6?'5-6':n<=12?'7-12':n<=20?'13-20':'>20';}
/** The token a /v1/token-supply refusal asked for: the structured token
 * parameter, or the free-text query with any " on <chain>" suffix removed
 * (the same split tokenSupplyChainRaw uses for the chain side). */
function tokenSupplyTokenRaw(query:unknown):string|undefined{
 const token=ownString(query,'token');
 if(token!==undefined)return token;
 const text=ownString(query,'query');
 if(text===undefined)return undefined;
 const m=/^(.+?)\s+on\s+\S.*$/i.exec(text.trim());
 return m?m[1]:text;
}
/** Fixed-label class of a weather-history `location` value: bound (a reviewed
 * station binding exists), has_comma, unbound_ascii or unbound_nonascii. Never the value. */
export function weatherLocationClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(boundLocations().has(v.toLowerCase()))return 'bound';
 if(v.includes(','))return 'has_comma';
 return /^[\x00-\x7f]*$/.test(v)?'unbound_ascii':'unbound_nonascii';
}
/** Shape of a weather-history `location`: has_comma, has_digits, multi_word or single_word. undefined when absent or empty. Never the value. */
export function weatherLocationShape(raw:string|undefined):string|undefined{
 const v=(raw??'').trim();
 if(!v)return undefined;
 if(v.includes(','))return 'has_comma';
 if(/\d/.test(v))return 'has_digits';
 return /\s/.test(v)?'multi_word':'single_word';
}
/** Fixed length bucket of a weather-history `location` (code points of the trimmed value). undefined when absent or empty. */
export function weatherLocationLenBucket(raw:string|undefined):string|undefined{
 const n=[...(raw??'').trim()].length;
 return n===0?undefined:n<=8?'le_8':n<=16?'le_16':n<=32?'le_32':'gt_32';
}
function ownString(query:unknown,key:string):string|undefined{
 if(!query||typeof query!=='object')return undefined;
 const d=Object.getOwnPropertyDescriptor(query,key);
 return d&&'value' in d&&typeof d.value==='string'?d.value:undefined;
}
// The same US spellings src/handlers/corporateRegistry.ts routes to SEC.
const US_JURISDICTION_ALIASES=new Set(['us','usa','u.s.','u.s.a.','united states','united states of america','america']);
/** Fixed-label class of a corporate-registry jurisdiction value: the input shape
 * the resolver saw. Checked in resolver order; never the value. */
export function jurisdictionClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(US_JURISDICTION_ALIASES.has(v.toLowerCase()))return 'us_alias';
 if(/^[A-Za-z]{2}$/.test(v))return 'iso2';
 if(/^[A-Za-z]{2}-[A-Za-z0-9]{1,3}$/.test(v))return 'iso_with_subdivision';
 if(/^[A-Za-z][A-Za-z .,'()-]{2,}$/.test(v))return 'english_name';
 return 'other';
}
/** Fixed-label length bucket of a corporate-registry company value. Never the value. */
export function companyLengthBucket(raw:string|undefined):string{
 const n=(raw??'').trim().length;
 return n<=20?'<=20':n<=60?'21-60':n<=120?'61-120':'>120';
}
const LEGAL_SUFFIX_TOKENS=new Set(['inc','incorporated','llc','ltd','limited','corp','corporation','company','co','llp','lp','plc','gmbh','ag','sa','nv','bv','sarl','srl','spa','pty','pte','ab','oy','as','se','kg','kgaa']);
/** Fixed-label shape of a corporate-registry company value; first match wins in
 * the listed order (a name that is both non-ascii and suffixed is suffixed).
 * Never the value or any part of it. */
export function companyShape(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(/^\d{1,10}$/.test(v))return 'cik_digits';
 if(/^[A-Z]{1,5}(?:[.-][A-Z]{1,2})?$/.test(v))return 'ticker_like';
 if(v.toLowerCase().split(/[^a-z]+/).some(t=>LEGAL_SUFFIX_TOKENS.has(t)))return 'has_legal_suffix';
 if(/[^\x00-\x7f]/.test(v))return 'has_non_ascii';
 return 'other';
}
/** Fixed-label class of a weather-forecast `location` value. Never the value. */
export function forecastLocationClass(raw:string|undefined):string{
 if(raw===undefined)return 'absent';
 const v=raw.trim();
 if(Buffer.byteLength(v,'utf8')>256)return 'long';
 if(/^-?\d{1,2}(?:\.\d+)?\s*,\s*-?\d{1,3}(?:\.\d+)?$/.test(v))return 'latlon';
 return /^[\x00-\x7f]*$/.test(v)?'ascii_place':'non_ascii';
}
/** Fixed-label class of a weather-forecast `window_hours` value. Never the value. */
export function forecastWindowClass(raw:string|undefined):string{
 if(raw===undefined||raw.trim()==='')return 'absent';
 const v=raw.trim();
 if(!/^\d{1,6}$/.test(v))return 'invalid';
 const n=Number(v);
 return n>=1&&n<=24?'1-24':n>=25&&n<=72?'25-72':n>=73&&n<=240?'73-240':'invalid';
}
function lengthBucket(n:number):string{return n===0?'0':n<=16?'1-16':n<=66?'17-66':n<=256?'67-256':'>256';}
/** Fixed-label shape of a transaction-risk `transaction` value. Never the value. */
export function txShapeClass(raw:string|undefined):string{
 const v=(raw??'').trim();
 if(v.length>256)return 'long';
 if(/^0x[0-9a-fA-F]{64}$/.test(v))return 'hash_0x64';
 if(/^(?:0x)?[0-9a-fA-F]+$/.test(v)||/^0x\S*$/i.test(v))return 'hash_other';
 return 'description';
}
/** Fixed-label length bucket of a transaction-risk `transaction` value. Never the value. */
export function txLengthBucket(raw:string|undefined):string{return lengthBucket((raw??'').trim().length);}
/** Fixed-label class of an onchain-metric `metric` value. Never the value. */
export function metricClass(raw:string|undefined):string{
 if(raw===undefined)return 'absent';
 if(raw==='balance')return 'balance';
 if(raw==='tx_count')return 'tx_count';
 const m=normalizeMetric(raw);
 if(m!==null)return m==='balance'?'balance_alias':'tx_alias';
 const v=raw.trim().toLowerCase().slice(0,100);
 if(v.includes('balance'))return 'other_balance_word';
 if(/count|nonce|txn|tx/.test(v))return 'other_count_word';
 if(v.startsWith('eth_')||v.includes('get'))return 'other_rpc_name';
 if(/usdc|usdt|dai|weth|token|erc20/.test(v))return 'other_token_word';
 return 'other_text';
}
/** Fixed length bucket of an onchain-metric `metric` value. Never the value. */
export function metricLenBucket(raw:string|undefined):string{const n=(raw??'').trim().length;return n<=8?'<=8':n<=16?'9-16':n<=32?'17-32':'>32';}
/** Fixed-label class of an onchain-metric `block` value. Never the value. */
export function blockClass(raw:string|undefined):string{
 if(raw===undefined||raw.trim()==='')return 'absent';
 const full=raw.trim();
 // Over 100 chars, or a pure digit run longer than 20: nothing more is looked at.
 if(full.length>100||/^\d{21,}$/.test(full))return 'too_long';
 const v=full.slice(0,100);
 if(/^\d{14,20}$/.test(v))return 'numeric_over_13';
 if(/^\d{1,13}$/.test(v))return 'numeric';
 if(/^0x[0-9a-f]+$/i.test(v))return 'hex';
 if(/^(?:latest|earliest|pending|safe|finalized)$/i.test(v))return 'tag_word';
 if(/^[\d.,_ ]+$/.test(v)||/^\d+(?:\.\d+)?e\d+$/i.test(v))return 'comma_or_dot';
 if(/^[+-]\d/.test(v))return 'signed';
 return 'other';
}
const MONTHS='jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec';
/** Fixed-label shape of a filings `period` value by a fixed regex vocabulary. Checked in listed order; never the value. */
export function periodShape(raw:string|undefined):string{
 const v=(raw??'').trim().slice(0,100);
 if(/^\d{4}\s*(?:-|to|\.\.|:|\u2013)\s*\d{4}$/i.test(v)||/^\d{4}-\d{2}-\d{2}\s*(?:\.\.|to|:)\s*\d{4}-\d{2}-\d{2}$/i.test(v))return 'range';
 if(/^\d{4}$/.test(v))return 'year4';
 if(/^(?:q[1-4][\s_-]*(?:fy)?[\s_-]*(?:\d{2}|\d{4})|(?:\d{4}|fy[\s_-]*\d{2,4})[\s_-]*q[1-4]|(?:first|second|third|fourth|1st|2nd|3rd|4th)[\s_-]+quarter(?:[\s_-]+(?:of[\s_-]+)?(?:fy[\s_-]*)?\d{2,4})?)$/i.test(v))return 'quarter_like';
 if(/^(?:fy|fiscal(?:[\s_-]*year)?)[\s_-]*\d{2,4}$/i.test(v)||/^\d{4}[\s_-]*(?:fy|fiscal(?:[\s_-]*year)?)$/i.test(v))return 'fiscal_like';
 if(/^(?:(?:last|past|previous|trailing)[\s_-]*)?\d{1,4}[\s_-]*months?$/i.test(v))return 'relative_months';
 if(new RegExp('^(?:'+MONTHS+')[a-z]*\\.?[\\s,_-]*\\d{4}$','i').test(v)||new RegExp('^\\d{4}[\\s,_-]*(?:'+MONTHS+')[a-z]*\\.?$','i').test(v))return 'month_name';
 return periodTextShape(v);
}
const MONTH_WORD='(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTH_DAY_RE=new RegExp('\\b'+MONTH_WORD+'\\b\\.?\\s*\\d{1,2}(?:st|nd|rd|th)?(?!\\d)|(?<!\\d)\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?'+MONTH_WORD+'\\b','i');
const QUARTER_TOKEN_RE=/\bquarter\b|\bq[1-4](?!\d)/i;
/** Second-level vocabulary for a period that matched no first-level shape. Checked in this order on the same trimmed, capped value; first match wins. Never the value. */
function periodTextShape(v:string):string{
 if(/\b(?:latest|recent|current|newest)|\blast\s+filing\b/i.test(v))return 'word_latest';
 // A quarter token wins over a fiscal word: "Q3 FY2026 ended" is a quarter phrase.
 if(!QUARTER_TOKEN_RE.test(v)&&/\bfiscal\b|\bfy(?:\d|\b)/i.test(v))return 'fiscal_word';
 if(QUARTER_TOKEN_RE.test(v))return 'quarter_word';
 if(MONTH_DAY_RE.test(v))return 'month_day';
 if(/^\d{4}-\d{2}-\d{2}$/.test(v))return 'iso_date';
 if(/\d\s*\/\s*\d/.test(v))return 'slash_date';
 if(/(?<!\d)(?:199[3-9]|20\d\d|2100)(?!\d)/.test(v))return 'year_in_text';
 if(/\b(?:ago|since|past|last|previous|trailing)\b/i.test(v))return 'relative_word';
 if(!/[\p{L}\p{N}]/u.test(v))return 'empty_or_symbol';
 return 'other_text';
}
/** Fixed length bucket of a filings period value. Never the value. */
export function periodLenBucket(raw:string|undefined):string{const n=(raw??'').trim().length;return n<=10?'<=10':n<=30?'11-30':n<=100?'31-100':'>100';}
/** Fixed-label class of a route-eta endpoint value: latlon, ascii_place, non_ascii, long (over the handler's 250-char limit) or absent. Never the value. */
export function routePlaceClass(raw:string|undefined):string{
 if(raw===undefined||raw.trim()==='')return 'absent';
 const v=raw.trim();
 if(v.length>250)return 'long';
 if(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*,\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v))return 'latlon';
 return /^[\x00-\x7f]*$/.test(v)?'ascii_place':'non_ascii';
}
/** Fixed-label class of a /v1/balance `address` value (the part before any " on <chain>"): ens_name, evm_address, solana_address, other or absent. Never the value. */
export function balanceAddressClass(raw:string|undefined):string{
 const v=(raw??'').trim().split(/\s+on\s+/i)[0].trim();
 if(v==='')return 'absent';
 if(ADDRESS_RE.test(v))return 'evm_address';
 if(v.length>=32&&v.length<=44&&/^[1-9A-HJ-NP-Za-km-z]+$/.test(v))return 'solana_address';
 if(v.length<=255&&/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/i.test(v))return 'ens_name';
 return 'other';
}
/** The chain a /v1/balance refusal asked for: the chain parameter, else the " on <x>" suffix of the address. Never logged raw. */
function balanceChainRaw(query:unknown):string|undefined{
 const chain=ownString(query,'chain');
 if(chain!==undefined&&chain.trim()!=='')return chain;
 const a=ownString(query,'address');
 return a===undefined?undefined:/^\S+\s+on\s+(.+)$/i.exec(a.trim().slice(0,300))?.[1];
}
/** The extra fields of a refusal_param_class line for this route and error, or null when the route/error has no class. */
// Shapes of free-text inputs for the academic, sports and vendor refusal lines. Fixed labels and booleans only, never the text.
const wordBucket=(n:number,edges:[number,number,number]):string=>n<=edges[0]?'1':n<=edges[1]?'2-3':n<=edges[2]?'4-8':'>8';
function academicShape(query:unknown):Record<string,unknown>{
 const q=(ownString(query,'query')??'').trim(),words=q.split(/\s+/).filter(Boolean).length;
 return {query_len_bucket:byteLenBucket(q),query_word_bucket:wordBucket(words,[1,3,8]),has_non_ascii:/[^\x00-\x7f]/.test(q),has_year_param:ownString(query,'year')!==undefined,year_in_text:/\b(?:19|20)\d{2}\b/.test(q),has_recent_word:ACADEMIC_RECENT_RE.test(q)};
}
const SPORTS_DATE_RE=/\b\d{4}-\d{2}-\d{2}\b/g,SPORTS_FILLER_RE=/\b(?:what|was|is|the|score|of|game|result|today|yesterday|nhl|mlb|on|please)\b/g;
function sportsShape(query:unknown):Record<string,unknown>{
 const g=(ownString(query,'game')??'').trim(),lower=g.toLowerCase();
 const dates=new Set([...(g.match(SPORTS_DATE_RE)??[]),...(/\byesterday\b/i.test(g)?['yesterday']:[]),...(/\btoday\b/i.test(g)?['today']:[])]);
 const separator=/\s+(?:vs\.?|versus|v\.?)\s+/.test(lower)?'vs':/\s+at\s+|@/.test(lower)?'at':/\s[-\u2013\u2014]\s/.test(g)?'dash':'none';
 const teamWords=lower.replace(SPORTS_DATE_RE,' ').replace(SPORTS_FILLER_RE,' ').split(/\s+(?:vs\.?|versus|v\.?|at)\s+|@|\s[-\u2013\u2014]\s/).join(' ').split(/[^a-z0-9]+/).filter(Boolean).length;
 return {game_len_bucket:byteLenBucket(g),separator_class:separator,has_date_token:dates.size>0,has_second_date:dates.size>1,football_word:FOOTBALL_WORD_RE.test(g),team_word_count:teamWords<=1?'1':teamWords===2?'2':teamWords<=4?'3-4':'>4'};
}
function vendorShape(query:unknown):Record<string,unknown>{
 const vendor=(ownString(query,'vendor')??'').trim(),vat=(ownString(query,'vat_number')??'').trim(),c=vendorVatInputClass(vat);
 return {vendor_len_bucket:byteLenBucket(vendor),vat_has_country_prefix:c.vat_has_country_prefix,vat_len_bucket:c.vat_length_bucket,has_vendor:vendor!=='',has_vat:vat!==''};
}
const MAJOR_TICKERS=new Set(['BTC','ETH','SOL','XRP','ADA','DOGE','AVAX','DOT','LINK','MATIC','LTC','BCH','ATOM','UNI','XLM','ETC','FIL','NEAR','APT','ARB','OP','INJ','SUI','TON','TRX']);
/** Fixed label for a refused crypto symbol; never the symbol text. First match wins. */
export function symbolClass(raw:string|undefined):string{
 const v=(raw??'').trim().toUpperCase();
 if(v==='')return 'empty';
 if(MAJOR_TICKERS.has(v))return 'major_ticker';
 if(/\d/.test(v))return 'digit_mixed';
 if(/^[A-Z]{3,12}$/.test(v))return 'name_word';
 return 'other';
}
/** Closed-label shape of a dotted indicator after the same trailing-dot strip validateThreatIndicator applies. Labels only; never the value or a part of it. */
export function indicatorLabelShape(raw:string|undefined):{after_strip_label_count_bucket:'1'|'2'|'3+';last_label_class:'alpha'|'alnum'|'other'}{
 let v=(raw??'').trim();
 if(v.endsWith('.')&&/[a-z]/i.test(v))v=v.slice(0,-1);
 const labels=v.split('.'),last=labels[labels.length-1];
 return {after_strip_label_count_bucket:labels.length>=3?'3+':labels.length===2?'2':'1',last_label_class:/^[a-z]+$/i.test(last)?'alpha':/^[a-z0-9]+$/i.test(last)?'alnum':'other'};
}
/** Closed-label shape of a refused code-patch reference. No URL text, owner, repo or ref. Shorthand forms (owner/repo@ref, owner/repo#n) are read as GitHub references, as the parser does. */
export function patchShape(raw:string|undefined):{url_kind:'pull'|'commit'|'repo'|'other';host_class:'github'|'other';has_trailing_slash:boolean;len_bucket:string}{
 const v=(raw??'').trim();
 const isUrl=/^https?:\/\//i.test(v),host_class=isUrl&&!/^https?:\/\/github\.com\//i.test(v)?'other':'github';
 const url_kind=/\/pull\/\d/.test(v)||/^[^/\s]+\/[^/\s]+#\d/.test(v)?'pull':/\/commit\/[0-9a-f]/i.test(v)||/^[^/\s]+\/[^/\s]+@/.test(v)?'commit':/^(?:https?:\/\/github\.com\/)?[^/\s]+\/[^/\s]+\/?$/i.test(v)?'repo':'other';
 return {url_kind,host_class,has_trailing_slash:v.endsWith('/'),len_bucket:patchInputClass(v).length_bucket};
}
/** Closed-label shape of a refused CVE id (logging only). Works on the raw trimmed value, never uppercased; labels and booleans only, never any part of the value. */
export function cveIdShape(raw:string|undefined):Record<string,unknown>{
 const v=(raw??'').trim();
 const m=/(cve)([-_\s]*)(\d*)([-_\s]*)(\d*)/i.exec(v)??/()()(\d*)([-_\s]*)(\d*)/.exec(v)!;
 const hasPrefix=/^cve/i.test(v),tok=hasPrefix||m[1]!==''?m[1]:'';
 const kinds=new Set<string>();
 for(const ch of m[2]+m[4])kinds.add(ch==='-'?'dash':ch==='_'?'underscore':'space');
 const year=m[3].length,seq=m[5].length,n=v.length;
 return {
  has_cve_prefix:hasPrefix,
  prefix_case:!hasPrefix?'none':tok==='CVE'?'upper':tok==='cve'?'lower':'mixed',
  year_digits_bucket:year===0?'0':year<=3?'1-3':year===4?'4':'5+',
  seq_digits_bucket:seq===0?'0':seq<=3?'1-3':seq<=19?'4-19':'20+',
  separator_class:kinds.size===0?'none':kinds.size===1?[...kinds][0]:'mixed',
  has_whitespace_inside:/\s/.test(v),
  has_non_ascii:/[^\x00-\x7f]/.test(v),
  len_bucket:n===0?'0':n<=8?'1-8':n<=16?'9-16':n<=24?'17-24':'25+',
  extra_text:m[1]!==''&&(m.index>0||m[0].length<v.length),
  is_empty:v===''
 };
}
export function refusalParamClass(route:string|undefined,errorCode:string,query:unknown,errorLabel?:string,errorFields?:unknown):Record<string,unknown>|null{
 if(route==='/v1/crypto-price'&&(errorCode==='SYMBOL_NOT_LISTED'||errorCode==='BAD_SYMBOL'||errorCode==='MISSING_PARAM')){const sym=ownString(query,'symbol');return {symbol_len_bucket:supplyTokenLenBucket(sym),ascii_only:!/[^\x00-\x7f]/.test(sym??''),has_dash_or_digit:/[-\d]/.test(sym??''),symbol_class:symbolClass(sym)};}
 if(route==='/v1/gas-price'&&errorCode==='CHAIN_NOT_SERVED'){const chain=ownString(query,'chain');return {chain_class:chainClass(chain),...chainShape(chain)};}
 if(route==='/v1/threat-indicator'||route==='/v1/malware-hash'){const raw=ownString(query,'indicator'),indicator_type=indicatorType(raw);const base=indicator_type==='other'?{indicator_type,indicator_other_class:indicatorOtherClass(raw)}:{indicator_type};return errorCode==='UNSUPPORTED_INDICATOR_TYPE'?{...base,...indicatorLabelShape(raw)}:base;}
 if(route==='/v1/macro'&&errorCode==='UNSUPPORTED_INDICATOR')return {...macroTokens(ownString(query,'indicator')),country_class:countryClass(ownString(query,'country')),year_class:yearClass(ownString(query,'year'))};
 if(route==='/v1/academic-search')return academicShape(query);
 if(route==='/v1/sports-score')return sportsShape(query);
 if(route==='/v1/vendor-verify')return vendorShape(query);
 if(route==='/v1/grid-price')return {...gridRefusalClass(ownString(query,'node_or_zone')),...(errorCode==='UNSUPPORTED_ZONE'?{zone_shape:gridZoneShape(ownString(query,'node_or_zone'))}:{}),...(errorCode==='GRID_CACHE_MISS'?gridLiveFailureFields(errorFields):{})};
 if(route==='/v1/liquidity')return {pool_class:poolClass(ownString(query,'pool')),chain_class:chainClass(liquidityChain(ownString(query,'chain')??''))};
 if(route==='/v1/token-holders')return {token_class:tokenClass(ownString(query,'token')),chain_class:chainClass(ownString(query,'chain'))};
 if(route==='/v1/tvl')return tvlProtocolClass(ownString(query,'protocol'));
 if(route==='/v1/token-supply'){
  const chain_class=chainClass(tokenSupplyChainRaw(query));
  if(errorCode==='UNSUPPORTED_TOKEN'){
   const token_class=supplyTokenClass(tokenSupplyTokenRaw(query));
   return token_class===undefined?{chain_class}:{chain_class,token_class};
  }
  if(errorCode==='MISSING_PARAM'){
   const rawToken=tokenSupplyTokenRaw(query),token_class=supplyTokenClass(rawToken);
   if(token_class===undefined)return {chain_class};
   const t=(rawToken??'').trim();
   return {chain_class,token_class,token_len:supplyTokenLenBucket(t),ascii_only:/^[\x00-\x7f]*$/.test(t),has_dash_or_digit:/[-\d]/.test(t)};
  }
  return {chain_class};
 }
 if(route==='/v1/corporate-registry'){
  const cls:Record<string,unknown>={jurisdiction_class:jurisdictionClass(ownString(query,'jurisdiction')),company_length_bucket:companyLengthBucket(ownString(query,'company')),company_shape:companyShape(ownString(query,'company'))};
  // The two AMBIGUOUS_COMPANY branches in gleifRegistry.ts tag the thrown
  // error with this fixed label; anything else logs no reason.
  if(errorCode==='AMBIGUOUS_COMPANY'&&(errorLabel==='multi_exact'||errorLabel==='page_incomplete'))cls.ambiguity_reason=errorLabel;
  return cls;
 }
 if(route==='/v1/route-eta'){const o=ownString(query,'origin'),d=ownString(query,'destination');return {origin_place_class:routePlaceClass(o),origin_has_comma:(o??'').includes(','),destination_place_class:routePlaceClass(d),destination_has_comma:(d??'').includes(',')};}
 if(route==='/v1/balance'&&['UNSUPPORTED_CHAIN','MISSING_PARAM','UNSUPPORTED_TOKEN','INVALID_ADDRESS'].includes(errorCode)){
  const tokenRaw=ownString(query,'token'),token_class=supplyTokenClass(tokenRaw);
  return {chain_shape:chainShape(balanceChainRaw(query)),address_class:balanceAddressClass(ownString(query,'address')),has_token:(tokenRaw??'').trim()!=='',...(token_class===undefined?{}:{token_class})};
 }
 if(route==='/v1/weather-history'){
  const loc=ownString(query,'location'),shape=weatherLocationShape(loc),len=weatherLocationLenBucket(loc);
  const tried=errorFields!==null&&typeof errorFields==='object'&&Object.getOwnPropertyDescriptor(errorFields,'archive_path_tried')?.value===1;
  return {location_class:weatherLocationClass(loc),date_age_bucket:dateAgeBucket(ownString(query,'date')),...(shape===undefined?{}:{location_shape:shape}),...(len===undefined?{}:{location_len_bucket:len}),archive_path_tried:tried};
 }
 if(route==='/v1/weather-forecast')return {location_class:forecastLocationClass(ownString(query,'location')),window_class:forecastWindowClass(ownString(query,'window_hours'))};
 if(route==='/v1/transaction-risk'){const t=ownString(query,'transaction');return {tx_shape:txShapeClass(t),length_bucket:txLengthBucket(t)};}
 if(route==='/v1/onchain-metric'&&(errorCode==='UNSUPPORTED_CHAIN'||errorCode.startsWith('INVALID_'))){
  const chain=ownString(query,'chain');
  return {chain_class:chain===undefined?'absent':chainClass(chain),...(errorCode==='UNSUPPORTED_CHAIN'?{chain_shape:chainShape(chain)}:{}),metric_class:metricClass(ownString(query,'metric')),metric_has_space:/\s/.test((ownString(query,'metric')??'').trim()),metric_len_bucket:metricLenBucket(ownString(query,'metric')),block_class:blockClass(ownString(query,'block')),has_free_text_query:ownString(query,'query')!==undefined};
 }
 if(route==='/v1/code-patch'&&errorCode==='PATCH_NOT_FOUND')return {patch_shape:patchShape(ownString(query,'patch'))};
 if(route==='/v1/cve'&&errorCode==='INVALID_CVE')return {cve_shape:cveIdShape(ownString(query,'cve_id'))};
 if(route==='/v1/vulnerability-triage'&&errorCode==='INVALID_CVE'){
  // The handler reads cve_id, else the first CVE-like token of the free-text `query` (queryFallback); label the same source.
  const id=ownString(query,'cve_id'),text=ownString(query,'query');
  return {cve_shape:cveIdShape(id!==undefined?id:text?.trim().match(/CVE-\d{4}-\d{4,}/i)?.[0]),has_free_text_query:text!==undefined};
 }
 if(route==='/v1/filings'&&(errorCode==='INVALID_PERIOD'||errorCode==='PERIOD_TOO_BROAD'))return {period_shape:periodShape(ownString(query,'period')),period_len_bucket:periodLenBucket(ownString(query,'period')),has_form_type:(ownString(query,'form_type')??ownString(query,'form')??'').trim()!==''};
 return null;
}
export const REFUSAL_INTENTS:Record<string,string>={'/v1/academic-search':'ACADEMIC_SEARCH_GENERAL','/v1/sports-score':'SPORTS_SCORE_GENERAL','/v1/vendor-verify':'VENDOR_VERIFY_GENERAL','/v1/gas-price':'GAS_PRICE_GENERAL','/v1/crypto-price':'CRYPTO_PRICE_USD','/v1/threat-indicator':'THREAT_INTELLIGENCE_INDICATOR','/v1/malware-hash':'MALWARE_DETECTION_HASH','/v1/macro':'MACRO_ECONOMIC_INDICATOR_GENERAL','/v1/token-holders':'TOKEN_HOLDER_COUNT_GENERAL','/v1/liquidity':'LIQUIDITY_DEPTH_VERIFY_GENERAL','/v1/grid-price':'GRID_POWER_PRICE_GENERAL','/v1/tvl':'TVL_LOOKUP_GENERAL','/v1/token-supply':'TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL','/v1/weather-history':'WEATHER_FORECAST_VERIFY_GENERAL','/v1/corporate-registry':'CORPORATE_REGISTRY_LOOKUP_GENERAL','/v1/route-eta':'ROUTE_ETA_GENERAL','/v1/balance':'WALLET_BALANCE_CHECK_GENERAL','/v1/weather-forecast':'WEATHER_FORECAST_GENERAL','/v1/transaction-risk':'TRANSACTION_RISK_GENERAL','/v1/onchain-metric':'ONCHAIN_METRIC_VERIFY_GENERAL','/v1/filings':'REGULATORY_FILING_MONITOR_GENERAL','/v1/cve':'CVE_LOOKUP_CVSS','/v1/vulnerability-triage':'VULNERABILITY_TRIAGE_GENERAL','/v1/code-patch':'CODE_PATCH_VERIFY_GENERAL'};
