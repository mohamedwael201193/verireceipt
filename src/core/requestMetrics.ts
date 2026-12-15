import { targetShapeOf, targetOtherClass } from '../handlers/packageSecurity';
import {sanitizeAnswerClass} from "./answerClass";
import {refusalParamClass,requestShape,REFUSAL_INTENTS} from "./refusalClass";
import { hostClassOf } from "./hostClass";
import { budgetMsFor } from "./requestBudget";
// Fixed-label observability. Only route-owned closed enums may expose canonical values.
// Never retain free text, URL/query strings, bodies, headers, IPs or user ids.
import { EDGAR_FORM_TYPES } from "../handlers/edgarFormTypes";
const ROUTE_INTENTS: Record<string, string> = {
  "/v1/weather-history":"WEATHER_FORECAST_VERIFY_GENERAL",
  "/v1/return-policy":"RETURN_POLICY_VERIFY_GENERAL",
  "/v1/security-review": "SECURITY_REVIEW_GENERAL",
  "/v1/onchain-metric": "ONCHAIN_METRIC_VERIFY_GENERAL",
  "/v1/tx": "ONCHAIN_TX_LOOKUP_GENERAL", "/v1/tvl": "TVL_LOOKUP_GENERAL",
  "/v1/grid-price": "GRID_POWER_PRICE_GENERAL", "/v1/filings": "REGULATORY_FILING_MONITOR_GENERAL",
  "/v1/route": "OPTIMAL_EXECUTION_ROUTE_GENERAL", "/v1/validator": "VALIDATOR_PERFORMANCE_VERIFY_GENERAL",
  "/v1/gas-price": "GAS_PRICE_GENERAL",
  "/v1/transaction-risk": "TRANSACTION_RISK_GENERAL",
  "/v1/financial-data": "FINANCIAL_DATA_GENERAL",
  "/v1/cross-chain-state": "CROSS_CHAIN_STATE_VERIFY_GENERAL",
  "/v1/reserve-attestation": "ASSET_RESERVE_ATTESTATION_GENERAL", "/v1/threat-indicator": "THREAT_INTELLIGENCE_INDICATOR", "/v1/url-scan": "URL_SCAN_VERDICT", "/v1/weather-forecast": "WEATHER_FORECAST_GENERAL", "/v1/vendor-verify": "VENDOR_VERIFY_GENERAL", "/v1/payment-method": "PAYMENT_METHOD_VERIFY_GENERAL", "/v1/url-safe": "URL_SAFE_GENERAL", "/v1/malware-hash": "MALWARE_DETECTION_HASH", "/v1/sla-compliance": "SLA_COMPLIANCE_GENERAL", "/v1/sports-score": "SPORTS_SCORE_GENERAL", "/v1/balance": "WALLET_BALANCE_CHECK_GENERAL",
  "/v1/token-supply": "TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL", "/v1/macro": "MACRO_ECONOMIC_INDICATOR_GENERAL",
  "/v1/dns": "DNS_RECORD_LOOKUP_GENERAL", "/v1/ssl": "SSL_VERIFICATION_CERT",
  "/v1/cve": "CVE_LOOKUP_CVSS", "/v1/fx": "CURRENCY_EXCHANGE_CONVERT", "/v1/fx-now": "FX_NOW_EUR/CAD/SEK",
  "/v1/wash-trading": "WASH_TRADING_DETECTION_GENERAL", "/v1/token-holders": "TOKEN_HOLDER_COUNT_GENERAL", "/v1/email-security": "EMAIL_SECURITY_GENERAL",
  "/v1/vulnerability-triage": "VULNERABILITY_TRIAGE_GENERAL",
  "/v1/academic-search": "ACADEMIC_SEARCH_GENERAL",
  "/v1/code-patch": "CODE_PATCH_VERIFY_GENERAL",
  "/v1/stock-price": "STOCK_PRICE_US_EQUITY",
  "/v1/sanctions-screen": "SANCTIONS_SCREENING_MATCH_GENERAL",
  "/v1/ip-geolocation": "IP_GEOLOCATION_GENERAL",
  "/v1/game-result": "GAME_RESULT_GENERAL",
  "/v1/corporate-registry": "CORPORATE_REGISTRY_LOOKUP_GENERAL",
  "/v1/air-quality": "AIR_QUALITY_INDEX_GENERAL",
  "/v1/storm-alert": "STORM_ALERT_GENERAL",
  "/v1/news-headlines": "NEWS_HEADLINES_GENERAL",
  "/v1/news-search": "NEWS_SEARCH_GENERAL",
  "/v1/route-eta": "ROUTE_ETA_GENERAL",
  "/v1/api-health": "API_HEALTH_CHECK_GENERAL",
  "/v1/server-uptime": "SERVER_UPTIME_MONITOR_GENERAL",
  "/v1/mining-hashprice": "MINING_HASHPRICE_VERIFY_GENERAL",
  "/v1/crypto-price": "CRYPTO_PRICE_USD",
  "/v1/crypto-transfer": "CRYPTO_TRANSFER_VERIFY_GENERAL",
  "/v1/weather-check": "WEATHER_CHECK_TEMPERATURE",
  "/v1/event-outcome": "EVENT_OUTCOME_RESOLUTION_GENERAL",
  "/v1/travel-disruption": "TRAVEL_DISRUPTION_GENERAL",
};
// Only known parameter NAMES are emitted, including rejected aliases. Never values
// or unknown names: callers can put a credential into an arbitrary query key.
const KNOWN_QUERY_KEYS = [
  "vendor", "vat_number", "date", "retailer", "address", "asset", "amount", "base", "bin", "block", "block_height", "chain", "chains", "country", "cve", "domain",
  "company", "entity", "event", "form_type", "form", "cik", "patch", "from", "game", "jurisdiction", "destination", "host", "indicator", "lat", "location", "lon", "window_hours", "ip", "interval_start", "node_or_zone",
  "service", "metric", "origin", "pair", "period", "symbol", "protocol", "query", "question", "quote", "record_type", "reference", "route_or_flight",
  "target", "ticker", "to", "token", "topic", "url", "transaction", "tx_hash", "validator_index", "year",
] as const;
// Fixed internal categories only. A regex alone could admit a secret-looking code.
const DIAGNOSTIC_ERROR_CODES = new Set([
  "RATE_LIMITED", "PORT_NOT_CHECKED", "PRIVATE_HOST", "BAD_URL", "BAD_SCHEME", "PROBE_BUDGET",
  "QUERY_TOO_LONG", "CROSSREF_UNREACHABLE", "CROSSREF_BAD_BODY",
  "AMBIGUOUS_DATE", "INVALID_GAME", "AMBIGUOUS_GAME", "SCORE_NOT_FINAL", "FOOTBALL_UNAVAILABLE", "NHL_SCOREBOARD_UNAVAILABLE", "MLB_SCOREBOARD_UNAVAILABLE", "SPORTS_HISTORY_UNAVAILABLE",
  "AMBIGUOUS_VAT", "INVALID_VENDOR", "INVALID_VAT", "VIES_SCOPE", "VIES_UNREACHABLE", "VIES_MALFORMED", "VIES_ERROR",
  "INVALID_LOCATION", "INVALID_DATE", "APPROVED_SOURCES_UNAVAILABLE",
  "ALL_QUOTERS_FAILED", "AMBIGUOUS_AMOUNT", "AMOUNT_TOO_PRECISE", "INVALID_AMOUNT", "AMOUNT_UNREPRESENTABLE",
  "AMBIGUOUS_COMPANY", "COMPANY_TOO_LONG", "EDGAR_BAD_BODY", "GLEIF_UNAVAILABLE", "INVALID_JURISDICTION", "FILING_INDEX_MISMATCH", "SEC_UNAVAILABLE", "ESEF_UNAVAILABLE",
  "PROTOCOL_NOT_FOUND", "CHAIN_TVL_NONE", "TOKEN_LIQUIDITY_NOT_FOUND", "TOKEN_LIQUIDITY_UNAVAILABLE",
  "EVENT_NOT_FOUND", "AMBIGUOUS_EVENT", "NON_BINARY_MARKET", "EVENT_NOT_RESOLVED",
  "UNCLEAN_RESOLUTION", "POLYMARKET_UNREACHABLE", "EVENT_TOO_LONG",
  "UNKNOWN_FORM", "MULTIPLE_FORM_TYPES", "CONFLICTING_FORM_TYPE", "CONFUSABLE_FORM_TYPE",
  "ENTITY_NOT_FOUND", "AMBIGUOUS_ENTITY", "ENTITY_CIK_MISMATCH", "INVALID_CIK",
  "INVALID_PERIOD", "FISCAL_PERIOD_UNSUPPORTED", "MISSING_ENTITY", "MISSING_PERIOD", "INVALID_FORM_TYPE",
  "CHAIN_MISMATCH",
  "FORECAST_MALFORMED", "FORECAST_WINDOW_UNCOVERED", "GEOCODER_MALFORMED", "INVALID_WINDOW", "PLACE_NOT_FOUND", "UPSTREAM_UNREACHABLE",
  "INVALID_TRANSACTION", "SANCTIONS_UNAVAILABLE", "TX_NOT_FOUND", "AMBIGUOUS_CHAIN", "TX_RECEIPT_BLOCK_MISMATCH",
  "INVALID_BLOCK", "INVALID_METRIC", "METRIC_QUORUM_UNAVAILABLE",
  "CIK_CONFLICT", "FORM_PHRASE_AMBIGUOUS", "INVALID_ENTITY", "MAX_PARAM_SIZE", "PERIOD_TOO_BROAD", "RECEIPT_STORE_FAILED", "SEC_DOCUMENT_TOO_LARGE", "SEC_TIMEOUT", "SEC_USER_AGENT_MISSING", "UNSUPPORTED_FORM_PARAM",
  "CIRCUIT_OPEN",
  "COUNTRY_NOT_FOUND",
  "CVE_ASSESSMENTS_DISAGREE",
  "CVE_SOURCES_DOWN",
  "DNS_RESOLVERS_DISAGREE",
  "DNS_RESOLVERS_DOWN",
  "DUPLICATE_PARAM",
  "EMAIL_DNS_SOURCES_DOWN",
  "EMAIL_DNS_STATUS_DISAGREEMENT",
  "ENS_CONFLICT",
  "ENS_UNREACHABLE",
  "EVIDENCE_CORRUPT",
  "FUTURE_INTERVAL",
  "FX_SOURCES_DISAGREE",
  "FX_SOURCES_DOWN",
  "GRID_CACHE_INVALID",
  "GRID_CACHE_MISS",
  "GRID_CACHE_STALE",
  "INDEXER_UNREACHABLE",
  "INTERNAL",
  "INVALID_ADDRESS",
  "INVALID_AMOUNT",
  "INVALID_CURRENCY",
  "INVALID_CVE",
  "INVALID_DOMAIN",
  "INVALID_HOST",
  "INVALID_INTERVAL",
  "INVALID_JSON",
  "INVALID_NAME",
  "INVALID_NODE",
  "INVALID_PAGE_INDEX",
  "INVALID_PAIR",
  "INVALID_RECEIPT_ID",
  "INVALID_RECORD_TYPE",
  "INVALID_TX_HASH",
  "ECOSYSTEM_NOT_COVERED",
  "INVALID_TARGET",
  "NO_ADVISORY_COVERAGE",
  "OSV_UNAVAILABLE",
  "INVALID_VALIDATOR_INDEX",
  "INVALID_YEAR",
  "MAX_PARAM_VALUE",
  "MISSING_PARAM",
  "NO_CVSS_V3",
  "NO_DATA",
  "OFF_BOUNDARY_INTERVAL",
  "PRIVATE_HOST",
  "QUORUM_CONFLICT",
  "QUORUM_DISAGREEMENT",
  "QUORUM_UNREACHABLE",
  "RECEIPT_CORRUPT",
  "RECEIPT_PERSIST_FAILED",
  "ROUTE_DEADLINE",
  "RPC_CONFIG",
  "STALE_BLOCK_PIN",
  "TLS_DNS_UNAVAILABLE",
  "TLS_PROBE_UNAVAILABLE",
  "TLS_UNVERIFIABLE",
  "TOKEN_CONTRACT_MISMATCH",
  "TOKEN_SYMBOL_MISMATCH",
  "STALE_ATTESTATION",
  "UNKNOWN_PARAM",
  "UNSUPPORTED_CHAIN",
  "UNSUPPORTED_DNS_QUERY",
  "UNSUPPORTED_INDICATOR",
  "UNSUPPORTED_TOKEN",
  "UNSUPPORTED_ZONE",
  "VALIDATOR_NOT_FOUND",
  "WORLD_BANK_UNAVAILABLE",
  "ABOVE_TIP",
  "ACCURACY_UNAVAILABLE",
  "AMBIGUOUS_ASSET",
  "AMBIGUOUS_IP_HOST",
  "AMBIGUOUS_LOCATION",
  "AMBIGUOUS_SUBJECT",
  "AMBIGUOUS_VALIDATOR_ID",
  "AMBIGUOUS_ZONE",
  "AMOUNT_UNREPRESENTABLE",
  "AQI_GRID_MISMATCH",
  "ASSET_SEARCH_UNAVAILABLE",
  "BACKING_QUORUM_UNAVAILABLE",
  "BAD_ASSET",
  "BAD_BLOCK",
  "BAD_COORDINATE",
  "BAD_HEIGHT",
  "BAD_LOCATION",
  "BAD_MARKET_DATA",
  "BAD_PRICE",
  "BAD_SYMBOL",
  "BAD_WINDOW",
  "BINLIST_DEGRADED",
  "BINLIST_MALFORMED",
  "BINLIST_UNREACHABLE",
  "BIN_COVERAGE_INCOMPLETE",
  "BIN_SOURCES_UNAVAILABLE",
  "CEX_BUDGET",
  "CEX_DEPTH_UNAVAILABLE",
  "CHAIN_NOT_SERVED",
  "CHAIN_SPLIT_UNAVAILABLE",
  "COINBASE_BAD_BODY",
  "COINBASE_IDENTITY_MISMATCH",
  "COINBASE_UNREACHABLE",
  "CONFLICTING_ASSET",
  "CONFLICTING_RETAILER",
  "CONS_LIST_DEGRADED",
  "CONTENT_TOO_LARGE",
  "CVE_REJECTED",
  "CVE_VERSION_DISAGREEMENT",
  "DATE_REQUIRED",
  "DEFILLAMA_BAD_RESPONSE",
  "DEFILLAMA_RESPONSE_TOO_LARGE",
  "DEFILLAMA_UNAVAILABLE",
  "DNS_UNRESOLVABLE",
  "ESPN_UNREACHABLE",
  "EVENT_RECORD_INCOMPLETE",
  "EVENT_SOURCE_CAPACITY",
  "EVENT_SOURCE_TIMEOUT",
  "EVENT_SOURCE_UNAVAILABLE",
  "EVIDENCE_NOT_FOUND",
  "EXTRACTION_BRIEF_TOO_LONG",
  "EXTRACTION_FIELD_AMBIGUOUS",
  "EXTRACTION_FIELD_MISSING",
  "FAA_CLOSURE_WINDOW_UNRESOLVED",
  "FAA_UNREACHABLE",
  "FEED_BAD_BODY",
  "FRED_UNAVAILABLE",
  "FEED_UNREADABLE",
  "FIELDS_TOO_LONG",
  "FORM_TOKEN_UNCONSUMED",
  "FX_OBSERVATION_STALE",
  "FX_RATE_OUT_OF_RANGE",
  "GAME_NOT_FINAL",
  "GAME_NOT_FOUND",
  "GAME_TOO_LONG",
  "GEOCODER_BUSY",
  "GEOCODER_UNREACHABLE",
  "GEO_BAD_BODY",
  "GEO_IP_MISMATCH",
  "GEO_NO_RESULT",
  "GEO_SOURCES_DOWN",
  "GITHUB_BAD_BODY",
  "GITHUB_RATE_LIMITED",
  "GITHUB_UNREACHABLE",
  "HASHLOOKUP_DEGRADED",
  "HASHLOOKUP_MALFORMED",
  "HASHLOOKUP_UNREACHABLE",
  "HISTORICAL_NOT_SERVED",
  "HOLDER_COUNT_NOT_PUBLISHED",
  "HOLDER_DEADLINE",
  "IMPLAUSIBLE_VALUE",
  "IMPLAUSIBLE_ZERO",
  "INCIDENT_LOG_SHALLOW",
  "INCONSISTENT_FINAL_RESULT",
  "INVALID_AQI_OBSERVATION",
  "INVALID_BIN",
  "INVALID_DAYS",
  "INVALID_FIELDS",
  "INVALID_INDICATOR",
  "INVALID_IP",
  "INVALID_PARAM",
  "INVALID_PATCH",
  "INVALID_RETAILER",
  "INVALID_ROUTE",
  "INVALID_SENSOR_METRIC",
  "INVALID_SERVICE",
  "INVALID_SOURCE_BODY",
  "INVALID_SPOT_PAIR",
  "INVALID_SUBJECT",
  "INVALID_SYMBOL",
  "INVALID_TICKER",
  "INVALID_URL",
  "INVALID_VALIDATOR_PUBKEY",
  "INVALID_VENUE",
  "INVALID_VESSEL",
  "MALFORMED_LOG",
  "METADATA_RPC_FAILED",
  "METAR_UNREACHABLE",
  "MISSING_PROTOCOL",
  "MULTIPLE_EVENT_WINNERS",
  "NAME_TOO_LONG",
  "NEWS_INDEXES_UNREACHABLE",
  "NOT_US_EQUITY",
  "NO_CVSS_V3_1",
  "NO_RECENT_TRADES",
  "NO_ROUTE",
  "NO_SHARES_DATA",
  "NO_USABLE_ALERTS",
  "NO_USABLE_AQI",
  "NO_USABLE_ATTESTATION",
  "NO_USABLE_FEES",
  "NO_USABLE_HASHRATE",
  "NO_USABLE_OBSERVATION",
  "NO_USABLE_PRICE",
  "NO_USABLE_ROUTE",
  "NO_USABLE_SCORE",
  "NO_USABLE_SPOT",
  "NO_USABLE_STATUS",
  "NO_USABLE_TIP",
  "OPEN_METEO_UNREACHABLE",
  "OSRM_UNREACHABLE",
  "OUT_OF_CONTRACT_RANGE",
  "PAGE_NOT_FOUND",
  "PATCH_NOT_FOUND",
  "POLICY_BUDGET",
  "POLICY_REVIEW_EXPIRED",
  "POLICY_UNVERIFIED",
  "POLYMARKET_BAD_PAYLOAD",
  "PRIVATE_IP",
  "PUBLIC_SOURCE_HTTP",
  "QUORUM_NOT_REACHED",
  "QUOTE_OBSERVATION_TOO_OLD",
  "RECEIPT_NOT_FOUND",
  "RECEIPT_UNAVAILABLE",
  "ROUTE_ENDPOINT_MISMATCH",
  "RPC_CODE_QUORUM_UNREACHABLE",
  "RPC_QUORUM_DISAGREEMENT",
  "RPC_QUORUM_UNREACHABLE",
  "SANCTIONS_LISTS_UNREACHABLE",
  "SDN_LIST_DEGRADED",
  "SEC_MALFORMED",
  "SOURCE_EXPIRED",
  "SOURCE_UNREACHABLE",
  "SPOT_PRICE_CONFLICT",
  "SPOT_UNAVAILABLE",
  "STATIONINFO_MALFORMED",
  "STATION_NOT_FOUND",
  "STATUSPAGE_CAPACITY",
  "STATUSPAGE_MALFORMED",
  "STATUSPAGE_UNREACHABLE",
  "STORM_FORECAST_UNAVAILABLE",
  "SUBJECT_NOT_A_POOL_OR_TOKEN",
  "SUBJECT_TOO_LONG",
  "SYMBOL_NOT_LISTED",
  "TEAMS_REQUIRED",
  "THREAT_FEED_DEGRADED",
  "TICKER_NOT_FOUND",
  "TOKEN_INPUT_CONFLICT",
  "TOPIC_TOO_LONG",
  "TVL_LISTS_UNAVAILABLE",
  "UNSUPPORTED_ASSET",
  "UNSUPPORTED_CONTENT",
  "UNSUPPORTED_FIELD_VALUE",
  "UNSUPPORTED_INDICATOR_TYPE",
  "UNSUPPORTED_IP_VERSION",
  "UNSUPPORTED_SUBJECT",
  "UN_LIST_DEGRADED",
  "URL_TOO_LONG",
  "WASH_DEADLINE",
  "WIKIDATA_BAD_PAYLOAD",
  "WIKIPEDIA_BAD_PAYLOAD",
  "YAHOO_BAD_BODY",
  "YAHOO_MALFORMED",
  "YAHOO_UNREACHABLE",
]);
export function diagnosticErrorCode(value: unknown): string {
  return typeof value === "string" && DIAGNOSTIC_ERROR_CODES.has(value) ? value : "OTHER_ERROR";
}
interface Counts { arrived: number; completed: number; total_latency_ms: number; max_latency_ms: number; statuses: Record<string, number>; near_deadline: number; over_budget: number }
const counts = new Map<string, Counts>();
export function intentFor(route: string | undefined): string { return route && Object.hasOwn(ROUTE_INTENTS, route) ? ROUTE_INTENTS[route] : "other"; }
function bucket(intent: string): Counts {
  let value = counts.get(intent);
  if (!value) { value = { arrived: 0, completed: 0, total_latency_ms: 0, max_latency_ms: 0, statuses: {}, near_deadline: 0, over_budget: 0 }; counts.set(intent, value); }
  return value;
}
const CHAIN_ROUTES = new Set(["/v1/tx", "/v1/gas-price", "/v1/transaction-risk", "/v1/balance", "/v1/token-supply", "/v1/token-holders", "/v1/onchain-metric"]);
// Labels only, never the value. This must name every chain the gas handler actually serves, or a served chain logs as
// "other" and a declined one is indistinguishable from it: gasPrice's SUPPORTED_CHAINS carries fourteen (ethereum, base,
// arbitrum, optimism, polygon, sepolia, base-sepolia, avalanche, bsc, linea, scroll, zksync-era, mantle, gnosis) and this
// set had ten of them, so linea, scroll, zksync-era and mantle were all logged as "other". The chains we deliberately do
// not serve get their own labels for the same reason: a question we decline should be nameable in the logs.
const CHAINS = new Set([
  "ethereum", "base", "arbitrum", "optimism", "polygon", "bsc", "avalanche", "gnosis", "sepolia", "base-sepolia",
  "linea", "scroll", "zksync-era", "mantle",
  "solana", "tron", "celo", "blast", "sui",
]);
const FORMS = new Set(EDGAR_FORM_TYPES);
/** Own data properties only: diagnostics never execute request getters. */
function ownString(query: unknown, key: string): string | undefined {
  if (!query || typeof query !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(query, key);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string" ? descriptor.value : undefined;
}
export function safeRequestEnums(route: string, query: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const pick = (key: string, allowed: Set<string>, upper = false) => {
    const raw = ownString(query, key); if (raw === undefined) return;
    const value = upper ? raw.trim().toUpperCase() : raw.trim().toLowerCase();
    out[key] = allowed.has(value) ? value : "other";
  };
  if (CHAIN_ROUTES.has(route)) pick("chain", CHAINS);
  if (route === "/v1/dns") pick("record_type", new Set(["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "CAA", "PTR"]), true);
  if (route === "/v1/fx" || route === "/v1/fx-now") {
    for (const key of ["base", "quote"]) pick(key, new Set(["USD", "EUR", "CAD", "SEK", "GBP", "JPY", "CHF", "AUD", "NZD", "CNY"]), true);
  }
  if (route === "/v1/filings") {
    for (const key of ["form_type", "form"]) pick(key, FORMS, true);
    const period = ownString(query, "period");
    if (period !== undefined) {
      const value = period.trim().toLowerCase();
      out.period_kind = /^\d{4}$/.test(value) ? "year" : /^(?:last|past|trailing)?[ _-]*\d+[ _-]*(?:months?|years?)$/.test(value) ? "relative_months"
        : /^(?:year[ _-]*to[ _-]*date|y[ _-]*t[ _-]*d)$/.test(value) ? "ytd" : /quarter|^q[1-4] /.test(value) ? "quarter_like"
        : /^\d{4}-\d{2}-\d{2}(?:\.\.| to )\d{4}-\d{2}-\d{2}$/.test(value) ? "date_range" : "other";
    }
  }
  return out;
}
export type UnmappedRouteShape = "v1_prefix_unknown" | "non_v1" | "root" | "health" | "receipts" | "api" | "other";
export type UnmappedMethodClass = "get" | "post" | "head" | "options" | "other";
/** Closed route-shape label for a path that maps to no intent. The path text itself is never stored or logged. */
export function unmappedRouteShape(rawUrl: unknown): UnmappedRouteShape {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) return "other";
  const p = rawUrl.split("?")[0].split("#")[0];
  if (p === "/") return "root";
  if (p === "/health" || p.startsWith("/health/")) return "health";
  if (p === "/receipts" || p.startsWith("/receipts/") || p === "/v1/receipts" || p.startsWith("/v1/receipts/")) return "receipts";
  if (p === "/api" || p.startsWith("/api/")) return "api";
  if (p === "/v1" || p.startsWith("/v1/")) return "v1_prefix_unknown";
  return "non_v1";
}
export function unmappedMethodClass(method: unknown): UnmappedMethodClass {
  const m = typeof method === "string" ? method.toUpperCase() : "";
  return m === "GET" ? "get" : m === "POST" ? "post" : m === "HEAD" ? "head" : m === "OPTIONS" ? "options" : "other";
}
const UNMAPPED_LOG_EVERY_MS = 60_000;
/**
 * THE CALLER'S PROTOCOL STRING IS NOT LOGGED (2026-12-15, restored). A branch added it verbatim - "the one exception,
 * and it is deliberate" - and two tests that are live today, tvl-refusal-class and tvl-wrapper, exist precisely because
 * this rule was broken before: they assert that the /v1/tvl completion line never carries the caller's text. The
 * exception contradicted the promise the service makes, and the tests are the authority for that promise, so the
 * function is gone rather than argued with.
 *
 * If the resolution needs auditing later, the shape is a CLOSED label - a bucketed class, the way every other route
 * records its input - never the caller's string. That is a decision to make on purpose, with a test that names it.
 */

const unmappedLastLogged = new Map<UnmappedRouteShape, number>();
export function recordRequestArrival(route?: string, query?: unknown, shape?: { method?: unknown; url?: unknown }): void {
  try {
    const intent = intentFor(route); bucket(intent).arrived++;
    if (intent === "other" && shape !== undefined) {
      const route_shape = unmappedRouteShape(shape.url), now = Date.now(), last = unmappedLastLogged.get(route_shape);
      if (last === undefined || now - last >= UNMAPPED_LOG_EVERY_MS) {
        unmappedLastLogged.set(route_shape, now);
        console.info(JSON.stringify({ event: "unmapped_request", method_class: unmappedMethodClass(shape.method), route_shape }));
      }
    }
    if (intent !== "other") console.info(JSON.stringify({ event: "request_start", intent, path: route,
      param_keys: query && typeof query === "object" ? KNOWN_QUERY_KEYS.filter(key => Object.hasOwn(query, key)) : [],
      ...(route === "/v1/security-review" ? { target_shape: targetShapeOf(ownString(query, "target")) } : {}),
      ...(route === "/v1/server-uptime" ? { host_class: hostClassOf(ownString(query, "host")) } : {}),
      input_enums: safeRequestEnums(route!, query) }));
  } catch { /* observability never changes a response */ }
}

export function recordRequestCompletion(route: string | undefined, status: number, latencyMs: number, details: { query?: unknown; errorCode?: unknown; receiptId?:unknown; answerClass?:unknown; reasonCode?:unknown; rawErrorCode?:unknown; errorLabel?:unknown; errorFields?:unknown; disclosedNull?:unknown; nullStatus?:unknown; resolvedChain?:unknown } = {}): void {
  try {
    const intent = intentFor(route), row = bucket(intent);
    const code = Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "other";
    const latency = Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs * 10) / 10) : 0;
    row.completed++; row.total_latency_ms += latency; row.max_latency_ms = Math.max(row.max_latency_ms, latency);
    // How close an answer came to its own ceiling. A mean cannot answer this and a max answers it only for the single
    // worst request, so the count is the instrument: an answer inside 500 ms of its budget is one step from a refusal,
    // and a climbing counter is the warning that a feed is about to be lost. Two integer increments, no allocation.
    const budget = budgetMsFor(intent);
    if (latency >= budget) row.over_budget += 1;
    else if (latency >= budget - 500) row.near_deadline += 1;
    row.statuses[code] = (row.statuses[code] ?? 0) + 1;
    // Emitted just before request_complete so the completion line stays the last line of a request.
    const nullAnswer=status===200&&route==='/v1/liquidity'&&details.disclosedNull===true;
    if((status>=400||nullAnswer)&&route!==undefined&&Object.hasOwn(REFUSAL_INTENTS,route)){
      const errorCode=nullAnswer?'DISCLOSED_NULL':typeof details.rawErrorCode==='string'?details.rawErrorCode:typeof details.errorCode==='string'?details.errorCode:'';
      const cls=refusalParamClass(route,errorCode,details.query,typeof details.errorLabel==='string'?details.errorLabel:undefined,details.errorFields);
      if(cls)console.info(JSON.stringify({event:'refusal_param_class',intent:REFUSAL_INTENTS[route],error_code:/^[A-Z][A-Z0-9_]{2,47}$/.test(errorCode)?errorCode:'OTHER_ERROR',status:code,...cls,...(nullAnswer?{data_status:details.nullStatus==='no_data'||details.nullStatus==='source_unavailable'?details.nullStatus:'other'}:{})}));
    }
    if (intent !== "other") {
      const query = details.query;
      const param_keys = query !== null && typeof query === "object" ? KNOWN_QUERY_KEYS.filter(key => Object.hasOwn(query, key)) : [];
      const transaction = route === "/v1/transaction-risk" && status === 400 && details.errorCode === "INVALID_TX_HASH"
        && query !== null && typeof query === "object" ? (query as Record<string, unknown>).transaction : undefined;
      const input = typeof transaction === "string" ? transaction.trim() : undefined;
      const prefix = input?.startsWith("0x") ? "0x" : input?.startsWith("0X") ? "0X" : "none";
      const tail = input === undefined ? "" : prefix === "none" ? input : input.slice(2);
      const input_shape = input === undefined ? undefined : {
        length: input.length, prefix,
        charset: /^[0-9a-f]+$/i.test(tail) ? (/[a-f]/.test(tail) && /[A-F]/.test(tail) ? "hex_mixed_case" : "hex") : "other",
        hex_digits: (tail.match(/[0-9a-f]/gi) ?? []).length,
        has_whitespace_inside: /\s/.test(input),
      };
      const receiptId=status===200&&typeof details.receiptId==='string'&&/^rcpt_[A-Z0-9]{26}$/.test(details.receiptId)?details.receiptId:undefined;
      const refused=status>=400 ? intent==='EVENT_OUTCOME_RESOLUTION_GENERAL'?{outcome:'refused',source:'none'}:intent==='ONCHAIN_METRIC_VERIFY_GENERAL'?{metric_kind:ownString(details.query,'metric')??'balance',leg:'none',result:'refused',refusal_reason:status===400?'invalid_input':'other'}:undefined:undefined;
      // Fixed input shape only. Never log the prefix itself, its length or unknown keys.
      const paymentBin=intent==='PAYMENT_METHOD_VERIFY_GENERAL'?ownString(details.query,'bin'):undefined;
      const paymentClass=intent==='PAYMENT_METHOD_VERIFY_GENERAL'?{input_class:paymentBin===undefined||paymentBin.trim()===''?'missing':/^\d{6,8}$/.test(paymentBin.trim())?'prefix':/^\d{12,256}$/.test(paymentBin.trim())?'checksum':'invalid'}:undefined;
      // Error-code constants only; no resolver messages or DNS input values inspected.
      const dnsReasons:Record<string,string>={DNS_RESOLVERS_DISAGREE:'resolver_disagreement',DNS_RESOLVERS_DOWN:'inconclusive',INVALID_RECORD_TYPE:'bad_type',MISSING_PARAM:'missing_param',INVALID_NAME:'invalid_name',RECEIPT_PERSIST_FAILED:'persistence_failed',INTERNAL:'internal'};
      const dnsClass=intent==='DNS_RECORD_LOOKUP_GENERAL'&&status>=400?{dns_refusal_reason:typeof details.errorCode==='string'&&Object.hasOwn(dnsReasons,details.errorCode)?dnsReasons[details.errorCode]:'other'}:undefined;
      const answerClass=sanitizeAnswerClass(intent,details.answerClass??dnsClass??paymentClass??refused);
      console.info(JSON.stringify({ event: "request_complete", intent, path: route, param_keys, request_shape: requestShape(query),
        ...(route === "/v1/security-review" ? { target_shape: targetShapeOf(ownString(details.query, "target")) } : {}),
        ...(route === "/v1/security-review" && status === 400 && details.errorCode === "INVALID_TARGET" && targetShapeOf(ownString(details.query, "target")) === "other" ? { target_other_class: targetOtherClass(ownString(details.query, "target")) } : {}),
        ...(route === "/v1/server-uptime" ? { host_class: hostClassOf(ownString(details.query, "host")) } : {}),
        // TWO DIFFERENT FACTS, DELIBERATELY NOT CONFUSABLE: `input_enums.chain` on the arrival line is the INPUT
        // classification (the caller's string bucketed to a closed name or "other"), and `resolved_chain` here is OUR
        // resolution - the chain the handler resolved. Same cause-versus-vocabulary split recorded for
        // WEATHER_SOURCE_BUSY and WEATHER_SOURCES_BUSY.
        // NAMED resolved_chain, not served_chain, because the quorum-refusal branch resolves a chain and then fails to
        // serve a value: the row carries resolved_chain beside measured false and gas_price_gwei null, and "served"
        // would read as a claim that we served a quote for it. resolved_chain is accurate on both paths and keeps the
        // useful fact on a refusal - which chain we resolved before failing.
        // WHY THIS IS CLEAR OF THE UNTRUSTED-TEXT POLICY: the protocol field had to stay out of the log because it echoed
        // what the caller typed, and a caller's string can be anything. This value is written POST-VALIDATION through the
        // log vocabulary's chain enum, so the field means "resolved to a chain the service knows" - NOT "a chain this
        // handler serves". The enum is deliberately wider than this route (it holds linea, scroll, zksync-era and mantle
        // beside the seven gas serves), and it is not narrowed here, because the wide set is what makes the guard safe for
        // any caller: the worst a second caller can do is log a wrong-but-closed value, never the caller's text. Anything
        // outside the enum lands in "other", and the caller's raw string never appears on the line. A refusal that never
        // resolved a chain attaches nothing, so the key is absent - omission is the record, not a guess, and it matches
        // receipt_id (omitted when there is none) rather than error_code (always present, null when empty).
        ...(route === "/v1/gas-price" && typeof details.resolvedChain === "string" ? { resolved_chain: CHAINS.has(details.resolvedChain) ? details.resolvedChain : "other" } : {}),
        ...(input_shape ? { input_shape } : {}), ...(receiptId?{receipt_id:receiptId}:{}), ...(typeof details.reasonCode==='string'&&/^[A-Z][A-Z0-9_]{2,47}$/.test(details.reasonCode)?{reason_code:details.reasonCode}:{}), ...(answerClass?{answer_class:answerClass}:{}),
        error_code: details.errorCode == null ? null : diagnosticErrorCode(details.errorCode), status: code, latency_ms: latency }));
    }
  } catch { /* never log an exception or request content */ }
}
export function requestMetricsSnapshot(): Record<string, unknown> {
  return Object.fromEntries([...counts].map(([intent, row]) => [intent, {
    arrived: row.arrived, completed: row.completed, in_flight: Math.max(0, row.arrived - row.completed),
    statuses: { ...row.statuses }, max_latency_ms: row.max_latency_ms,
    mean_latency_ms: row.completed ? Math.round(row.total_latency_ms / row.completed * 10) / 10 : 0,
    near_deadline: row.near_deadline, over_budget: row.over_budget,
  }]));
}
/** Refusals that happened BEFORE any upstream request was made, because an in-flight key for that feed was still held.
 *  Invisible in every other surface: from the outside it is indistinguishable from an upstream failure, and from the
 *  inside it used to leave no trace at all. Keyed by fixed labels only (feed, leg host, selector), bounded so a broken
 *  feed cannot grow the map without limit. */
const FEED_REFUSAL_LIMIT = 64;
interface FeedRefusal { count: number; last_holder_age_ms: number; last_at: string }
const feedRefusals = new Map<string, FeedRefusal>();
export function recordFeedReadRefusal(feed: string, leg: string, selector: string, holderAgeMs: number, now = new Date()): void {
  try {
    const key = `${feed}|${leg}|${selector}`;
    const row = feedRefusals.get(key);
    // A NEGATIVE age is meaningful and is preserved: -1 means "there is no holder to age" (the budget was already spent,
    // or the guard keeps no start time). Clamping it to 0 would make it indistinguishable from a holder that started
    // this instant, which is the opposite of what the reader needs to know.
    const age = Number.isFinite(holderAgeMs) ? Math.round(holderAgeMs) : -1;
    if (row) { row.count += 1; row.last_holder_age_ms = age; row.last_at = now.toISOString(); return; }
    if (feedRefusals.size >= FEED_REFUSAL_LIMIT) return; // bounded: an unbounded key space is a memory leak, not a metric
    feedRefusals.set(key, { count: 1, last_holder_age_ms: age, last_at: now.toISOString() });
  } catch { /* observability never changes a response */ }
}
/** A second identical read that JOINED a live holder instead of issuing another upstream call. Counted beside the
 *  refusals so the dedupe the lease preserves is visible: a healthy system shows shares climbing and refusals at zero.
 *  The parameters are accepted and NOT recorded: shared_total is a single global count, and pretending to break it down
 *  by feed while throwing the label away would be the same defect as a label that names the wrong thing. */
const feedShares = { count: 0 };
export function recordFeedReadShare(_feed: string, _leg: string, _selector: string, _holderAgeMs: number): void {
  try { feedShares.count += 1; } catch { /* observability never changes a response */ }
}
export function feedReadRefusalSnapshot(): Record<string, unknown> {
  return {
    total: [...feedRefusals.values()].reduce((n, r) => n + r.count, 0),
    shared_total: feedShares.count,
    by_feed_leg_selector: Object.fromEntries([...feedRefusals].map(([k, r]) => [k, { ...r }])),
  };
}
export function resetRequestMetricsForTests(): void { counts.clear(); unmappedLastLogged.clear(); feedRefusals.clear(); feedShares.count = 0; }
