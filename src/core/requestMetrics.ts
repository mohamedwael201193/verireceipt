import { targetShapeOf, targetOtherClass } from '../handlers/packageSecurity';
import {sanitizeAnswerClass} from "./answerClass";
import {refusalParamClass,requestShape,REFUSAL_INTENTS} from "./refusalClass";
import { hostClassOf } from "./hostClass";
import { WDI_IDS } from "../data/wdiCatalog";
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
  "EVENT_NOT_FOUND", "EVENT_SHAPE_REFUSED", "AMBIGUOUS_EVENT", "NON_BINARY_MARKET", "EVENT_NOT_RESOLVED",
  "UNCLEAN_RESOLUTION", "POLYMARKET_UNREACHABLE", "EVENT_TOO_LONG",
  "UNKNOWN_FORM", "MULTIPLE_FORM_TYPES", "FORM_LIST_SHAPE", "CONFLICTING_FORM_TYPE", "CONFUSABLE_FORM_TYPE",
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
interface Counts { arrived: number; completed: number; total_latency_ms: number; max_latency_ms: number; statuses: Record<string, number> }
const counts = new Map<string, Counts>();
export function intentFor(route: string | undefined): string { return route && Object.hasOwn(ROUTE_INTENTS, route) ? ROUTE_INTENTS[route] : "other"; }

// GRID INTERVAL LOGGING (2026-12-20). A GRID answer covers one settlement interval, and the receipt covers only the
// interval actually served. Without the interval asked for and a substitution flag on the completion line, a direct
// hit and a substitution are indistinguishable after the fact: six GRID requests on 2026-12-20 included one pair that
// could not be told apart, which is the difference between the next fix being the clock rule and being something else.
// The keys are the names the handler accepts for interval_start; a test pins this list to GRID_INTERVAL_PARAM_NAMES so
// the two cannot drift. Values are logged only when they are ISO-8601 instants; every other shape is a fixed label,
// never the caller's text.
const GRID_INTERVAL_KEYS = ["interval_start", "intervalStart", "interval-start", "interval", "settlement_interval", "settlement_interval_start", "settlementIntervalStart", "start_time", "startTime", "start", "start_at", "timestamp"];
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
function gridIntervalLabel(raw: unknown): string {
  if (typeof raw !== "string") return "absent";
  const value = raw.trim();
  if (value === "") return "absent";
  if (ISO_INSTANT_RE.test(value)) return value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "date_only";
  if (/^\d{9,13}$/.test(value)) return "epoch";
  return "other";
}
function gridIntervalLog(query: unknown, grid?: { served?: string; requested?: string; substituted?: boolean }): Record<string, unknown> {
  const q = query !== null && typeof query === "object" ? (query as Record<string, unknown>) : {};
  const key = GRID_INTERVAL_KEYS.find((name) => typeof q[name] === "string" && (q[name] as string).trim() !== "");
  return {
    grid_requested_interval: key === undefined ? "absent" : gridIntervalLabel(q[key]),
    grid_served_interval: grid?.served === undefined ? "none" : gridIntervalLabel(grid.served),
    grid_interval_substituted: grid?.substituted === true,
  };
}
function bucket(intent: string): Counts {
  let value = counts.get(intent);
  if (!value) { value = { arrived: 0, completed: 0, total_latency_ms: 0, max_latency_ms: 0, statuses: {} }; counts.set(intent, value); }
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
/** MACRO asks only: the three parameters that decide the answer, logged as values because each is bounded and none is
 *  free text. country is a two- or three-letter ISO code, indicator is a World Bank series id (dot-separated), year is
 *  four digits. Anything that does not already match is DROPPED rather than truncated or sanitised into something
 *  misleading: a country NAME is free text, so a routed ask that names its country logs no country at all, and that
 *  absence is itself the diagnostic. No body, no other query value, no credential can reach this line. */
function macroAsk(query: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const country = ownString(query, "country");
  if (country !== undefined && /^[A-Za-z]{2,3}$/.test(country)) out.macro_country = country.toUpperCase();
  // The series id is checked against the CATALOG, not just against a shape (2026-12-18, reviewer): a shape test
  // accepted "john.smith.is.here", which is the caller's own words reaching the log. Only an id the catalog carries is
  // logged, in the catalog's canonical upper case, so what the line says is a series id and not a string that looks
  // like one. A lower-case ask is resolved to its canonical form rather than dropped; anything else is dropped.
  const indicator = ownString(query, "indicator");
  if (indicator !== undefined && /^[A-Za-z]{2,8}(?:\.[A-Za-z0-9]{1,8}){1,4}$/.test(indicator)) {
    const canonical = WDI_IDS.has(indicator) ? indicator : WDI_IDS.has(indicator.toUpperCase()) ? indicator.toUpperCase() : undefined;
    if (canonical !== undefined) out.macro_indicator = canonical;
  }
  const year = ownString(query, "year");
  if (year !== undefined && /^(?:19|20)\d{2}$/.test(year)) out.macro_year = Number(year);
  return out;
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
/** Closed route-shape label for a path that maps to no intent. The path text itself is never stored or logged, with one
 * exception added 2026-12-21: a health-shaped path carries its own path (see UNMAPPED_LOG_EVERY_MS_HEALTH). */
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
// HEALTH-SHAPED PATHS CARRY THEIR PATH, AND THE OUTCOME CARRIES ITS STATUS (2026-12-21). A 404 on a health form is a
// silent failure on the caller's side: a monitor pointed at "/health/" or "/health/live" gets a 404 and we never learn
// which form it asked for. The 60 s floor could not tell those apart - it records that the SHAPE fired in a minute,
// never which form, and the arrival line cannot carry a status at all because the status does not exist yet. Health
// paths are public and carry nothing personal, so this is the one shape that logs its path; every other shape keeps
// the 60 s floor and stays pathless. The outcome line is what separates a served /health from a 404'd /health/live.
const UNMAPPED_LOG_EVERY_MS_HEALTH = 5_000;
const UNMAPPED_PATH_MAX_CHARS = 120;
/** Path only: the query string and the fragment are dropped entirely, anything outside a URL-path charset is masked,
 * and the result is capped at 120 characters. A path is caller-supplied, so it is the one place a secret could arrive
 * without us choosing it: no query string, ever, and no unbounded string in a log line. */
export function unmappedPathForLog(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) return undefined;
  const masked = rawUrl.split("?")[0].split("#")[0].replace(/[^A-Za-z0-9/._~-]/g, "?");
  return masked.length > UNMAPPED_PATH_MAX_CHARS ? `${masked.slice(0, UNMAPPED_PATH_MAX_CHARS)}...` : masked;
}
/**
 * The TVL ask itself, logged verbatim (2026-12-15). Every other route logs only the shape of its input, and that
 * rule stays: this is the one exception, and it is deliberate. Without the protocol string a resolution cannot be
 * audited after the fact - the log records that an ask arrived and what it resolved to, never what was asked, so a
 * wrong resolution is invisible and indistinguishable from a right one at scoring time. Input string only: no
 * headers, no addresses, nothing personal, and a public protocol identifier is not personal data.
 */
function tvlAsk(
  route: string | undefined,
  query: unknown,
  served: { status?: number; receiptId?: unknown; reasonCode?: unknown } = {},
  answerClass?: unknown,
): Record<string, string> {
  if (route !== "/v1/tvl" || query === null || typeof query !== "object") return {};
  // THE ASK IS A TRACKED NAME OR A HASH, NEVER CALLER TEXT (2026-12-17, parent 13:21 EET). The raw request value is not
  // read here at all: a printable-ASCII bound was not enough, because "total value locked in Zq31337 on ethereum" is 38
  // printable characters and is a sentence, not a protocol name. The handler decides what may travel - the name it
  // actually resolved, or the fact that nothing matched plus a stable short hash so identical asks group together - and
  // this function only copies those fields. If the handler attached no class, nothing readable is logged.
  const cls = answerClass !== null && typeof answerClass === "object" ? (answerClass as Record<string, unknown>) : undefined;
  const match = cls?.tvl_ask_match === "tracked" || cls?.tvl_ask_match === "untracked" ? String(cls.tvl_ask_match) : undefined;
  const tracked = typeof cls?.tvl_tracked_name === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(cls.tvl_tracked_name) ? cls.tvl_tracked_name : undefined;
  const sha12 = typeof cls?.tvl_ask_sha12 === "string" && /^[0-9a-f]{12}$/.test(cls.tvl_ask_sha12) ? cls.tvl_ask_sha12 : undefined;
  const resolution = cls?.tvl_resolution === "resolved" || cls?.tvl_resolution === "not_found" || cls?.tvl_resolution === "ambiguous" ? String(cls.tvl_resolution) : undefined;
  const candidates = typeof cls?.candidates_considered === "string" && /^(0|1-9|10-99|100\+)$/.test(cls.candidates_considered) ? cls.candidates_considered : undefined;
  const out: Record<string, string> = {};
  // The name is recorded only when the resolver matched one it tracks. The query's own text never appears.
  if (tracked !== undefined && match === "tracked") out.protocol = tracked;
  if (match !== undefined) out.protocol_match = match;
  if (sha12 !== undefined) out.ask_sha12 = sha12;
  // A chain ask names a chain, not a protocol (2026-12-18). The value is the name the provider's own /v2/chains list
  // returned, so it is a closed public vocabulary rather than caller text; the bound still applies, and a name outside
  // it is dropped rather than truncated. Without this a chain ask logged a receipt id and nothing else.
  const chain = typeof cls?.tvl_chain === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(cls.tvl_chain) ? cls.tvl_chain : undefined;
  if (chain !== undefined) out.chain = chain;
  if (resolution !== undefined) out.tvl_resolution = resolution;
  if (candidates !== undefined) out.candidates_considered = candidates;
  return out;
}

/**
 * SLOW-REQUEST RECORDS (2026-12-17). A named threshold, and a request that crosses it produces exactly ONE structured
 * record: the route, the wall time, the time in each phase the server itself measures, and which phase dominated.
 * There is no sampling, so a tail cannot be hidden: if the threshold is crossed, it is recorded.
 */
export const SLOW_REQUEST_THRESHOLD_MS = 2000;

export function recordSlowRequest(
  route: string | undefined,
  elapsedMs: number,
  phases: { routing_ms: number; handler_ms: number; serialize_ms: number },
): void {
  try {
    const wall = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
    if (wall < SLOW_REQUEST_THRESHOLD_MS) return;
    const round = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : 0);
    const measured = { routing_ms: round(phases.routing_ms), handler_ms: round(phases.handler_ms), serialize_ms: round(phases.serialize_ms) };
    const dominant_phase = (Object.entries(measured) as [string, number][]).sort((a, b) => b[1] - a[1])[0][0].replace(/_ms$/, "");
    console.info(JSON.stringify({ event: "slow_request", intent: intentFor(route), path: route ?? "unmapped",
      elapsed_ms: round(wall), threshold_ms: SLOW_REQUEST_THRESHOLD_MS, phases: measured, dominant_phase }));
  } catch { /* observability never changes a response */ }
}

const unmappedLastLogged = new Map<UnmappedRouteShape, number>();
const unmappedHealthLastLogged = new Map<string, number>();
export function recordRequestArrival(route?: string, query?: unknown, shape?: { method?: unknown; url?: unknown }): void {
  try {
    const intent = intentFor(route); bucket(intent).arrived++;
    if (intent === "other" && shape !== undefined) {
      const route_shape = unmappedRouteShape(shape.url), now = Date.now(), last = unmappedLastLogged.get(route_shape);
      const every = route_shape === "health" ? UNMAPPED_LOG_EVERY_MS_HEALTH : UNMAPPED_LOG_EVERY_MS;
      if (last === undefined || now - last >= every) {
        unmappedLastLogged.set(route_shape, now);
        const logged_path = route_shape === "health" ? unmappedPathForLog(shape.url) : undefined;
        console.info(JSON.stringify({ event: "unmapped_request", method_class: unmappedMethodClass(shape.method), route_shape, ...(logged_path === undefined ? {} : { path: logged_path }) }));
      }
    }
    if (intent !== "other") console.info(JSON.stringify({ event: "request_start", intent, path: route,
      param_keys: query && typeof query === "object" ? KNOWN_QUERY_KEYS.filter(key => Object.hasOwn(query, key)) : [],
      ...(route === "/v1/security-review" ? { target_shape: targetShapeOf(ownString(query, "target")) } : {}),
      ...(route === "/v1/server-uptime" ? { host_class: hostClassOf(ownString(query, "host")) } : {}),
      ...tvlAsk(route, query),
      input_enums: safeRequestEnums(route!, query) }));
  } catch { /* observability never changes a response */ }
}

export function recordRequestCompletion(route: string | undefined, status: number, latencyMs: number, details: { query?: unknown; errorCode?: unknown; receiptId?:unknown; answerClass?:unknown; reasonCode?:unknown; rawErrorCode?:unknown; errorLabel?:unknown; errorFields?:unknown; disclosedNull?:unknown; nullStatus?:unknown; requestId?:unknown; caller?:unknown; paid?:unknown; gridIntervals?:{served?:string;requested?:string;substituted?:boolean} } = {}): void {
  try {
    const intent = intentFor(route), row = bucket(intent);
    const code = Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "other";
    const latency = Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs * 10) / 10) : 0;
    row.completed++; row.total_latency_ms += latency; row.max_latency_ms = Math.max(row.max_latency_ms, latency);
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
        ...tvlAsk(route, details.query, { status, receiptId: details.receiptId, reasonCode: details.reasonCode }, answerClass),
        ...(input_shape ? { input_shape } : {}), ...(receiptId?{receipt_id:receiptId}:{}), ...(typeof details.reasonCode==='string'&&/^[A-Z][A-Z0-9_]{2,47}$/.test(details.reasonCode)?{reason_code:details.reasonCode}:{}), ...(answerClass?{answer_class:answerClass}:{}),
        ...(typeof details.requestId==='string'&&/^[A-Za-z0-9._:-]{1,64}$/.test(details.requestId)?{request_id:details.requestId}:{}),
        ...(typeof details.caller==='string'&&/^[A-Za-z0-9._:@-]{1,64}$/.test(details.caller)?{caller:details.caller}:{}),
        ...(route === "/v1/macro" ? macroAsk(query) : {}),
        ...(intent === "GRID_POWER_PRICE_GENERAL" ? gridIntervalLog(query, details.gridIntervals) : {}),
        paid: details.paid===true,
        error_code: details.errorCode == null ? null : diagnosticErrorCode(details.errorCode), status: code, latency_ms: latency }));
    }
  } catch { /* never log an exception or request content */ }
}
export function requestMetricsSnapshot(): Record<string, unknown> {
  return Object.fromEntries([...counts].map(([intent, row]) => [intent, {
    arrived: row.arrived, completed: row.completed, in_flight: Math.max(0, row.arrived - row.completed),
    statuses: { ...row.statuses }, max_latency_ms: row.max_latency_ms,
    mean_latency_ms: row.completed ? Math.round(row.total_latency_ms / row.completed * 10) / 10 : 0,
  }]));
}
/**
 * The outcome of a health-shaped path that mapped to no intent and was REFUSED, with the status the arrival line
 * cannot know. One line per (path, status) per 5 s: the question this answers is "which health form is 404ing", and
 * until this existed a served /health and a 404'd /health/live were the same line. Nothing but the path and the status
 * is recorded.
 */
export function recordUnmappedHealthOutcome(rawUrl: unknown, status: number): void {
  try {
    // A served health answer needs no second line: the arrival line already carries it. What has no other witness is a
    // health form that was REFUSED, so this line exists for status >= 400 and nothing else.
    if (!Number.isFinite(status) || status < 400) return;
    if (unmappedRouteShape(rawUrl) !== "health") return;
    const path = unmappedPathForLog(rawUrl);
    if (path === undefined) return;
    const key = `${path} ${status}`, now = Date.now(), last = unmappedHealthLastLogged.get(key);
    if (last !== undefined && now - last < UNMAPPED_LOG_EVERY_MS_HEALTH) return;
    unmappedHealthLastLogged.set(key, now);
    console.info(JSON.stringify({ event: "unmapped_health", path, status }));
  } catch { /* observability never changes a response */ }
}
export function resetRequestMetricsForTests(): void { counts.clear(); unmappedLastLogged.clear(); unmappedHealthLastLogged.clear(); }

/**
 * CALLER-ABORT ELAPSED TIME (2026-12-17). The only route to a caller's real patience: a request the caller gave up on
 * never reaches request_complete, so the only trace of it today is an in_flight count that never falls. One record per
 * aborted request, carrying the route, the elapsed milliseconds at the abort and the phase the server was in.
 * It can never fire twice for one request, and it never fires for a response we delivered: the caller states delivery
 * and the phase it saw, and a delivered request is refused here even if a socket close arrives afterwards.
 */
const abortsLogged = new WeakSet<object>();
export function recordCallerAbort(key: object, route: string | undefined, elapsedMs: number, delivered: boolean, headersSent = false): void {
  try {
    if (delivered || abortsLogged.has(key)) return;
    abortsLogged.add(key);
    const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs * 10) / 10) : 0;
    // Three phases the server can tell apart without a handler's help: nothing matched yet, the handler is running, and
    // the reply is already on the wire. A handler that knows more has to mark it; guessing here would be a field that lies.
    const phase = headersSent ? "sending" : route === undefined ? "before_handler" : "in_handler";
    console.info(JSON.stringify({ event: "caller_abort", intent: intentFor(route), path: route ?? "unmapped", elapsed_ms: elapsed, phase }));
  } catch { /* observability never changes a response */ }
}
