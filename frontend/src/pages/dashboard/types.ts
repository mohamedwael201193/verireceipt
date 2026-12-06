// Shared types for the VeriReceipt Dashboard & Proof Hub.
//
// Response shapes come from the data-layer lib (`../lib/types`, contract
// source: miner.yaml + live responses from https://verireceipt.onrender.com).
// This page re-exports the shapes it renders so it does not depend on the
// lib's internal type names beyond the mandated imports.

import type {
  CryptoPriceResponse,
  MiningHashpriceResponse,
  FilingsResponse,
  CorporateRegistryResponse,
  GridPriceResponse,
  HealthResponse,
  PoolLiquidityResponse,
  Receipt,
  OnchainMetricResponse,
  ReserveAttestationResponse,
  RouteResponse,
  SanctionsScreenResponse,
  StockPriceResponse,
  TokenHoldersResponse,
  TokenSupplyResponse,
  TvlResponse,
  TxResponse,
} from "../../lib/types";

export type {
  CorporateRegistryResponse,
  CryptoPriceResponse,
  MiningHashpriceResponse,
  FilingsResponse,
  GridPriceResponse,
  HealthResponse,
  PoolLiquidityResponse,
  Receipt,
  OnchainMetricResponse,
  ReserveAttestationResponse,
  RouteResponse,
  SanctionsScreenResponse,
  StockPriceResponse,
  TokenHoldersResponse,
  TokenSupplyResponse,
  TvlResponse,
  TxResponse,
};

/** One row of the session ledger: a real call the browser made, nothing else. */
/**
 * What a 2xx body said when the lib refused it for carrying no usable
 * receipt: the service's own measured flag, reason code and whether it
 * stored a receipt. A 200 with measured false and a named reason_code is
 * a clean refusal — never an answer (measured live 2026-12-06).
 */
export interface RefusalNote {
  measured: boolean;
  reasonCode: string;
  receiptStored: boolean;
}

export interface LiveReceipt {
  /**
   * Client-generated React key (per-session counter + server receipt_id).
   * The server receipt_id alone is NOT unique across rows and must never
   * be used as a key (two calls can share one receipt_id).
   */
  key: string;
  /** receipt.receipt_id when the call returned one; `refusal-<rand>` for 422/4xx. */
  id: string;
  /** receipt.fetched_at when present, else the client time the call settled. */
  ts: string;
  intent: string;
  /** Human-readable query, e.g. `0x1b9e…a9d3 (ethereum)` or `protocol=aave-v3`. */
  query: string;
  /** Direct Render URL of the call (used by Copy curl). */
  requestUrl: string;
  /** HTTP status actually returned (0 = network/timeout, never a guess). */
  status: number;
  /** Measured browser-side latency in ms (performance.now around the fetch). */
  latencyMs: number;
  /** Full response body (envelope on 2xx, error body on 4xx/5xx). */
  body: unknown;
  /** The receipt block, or null when the call was refused before receipting. */
  receipt: Receipt | null;
  /**
   * The shared-ledger clear generation captured when the probe started
   * (J2 R6 cross-tab): persistLiveReceiptToSessionLedger drops the row
   * when the ledger was cleared — in this tab or another — while the
   * call was in flight. Undefined for rows built before this field
   * existed (treated as current: no gate).
   */
  ledgerGenAtStart?: number;
  /** Short error code from the API error body / lib ApiError, if any. */
  errorCode?: string;
  /** Human-readable error message, if any. */
  errorMessage?: string;
  /** For a 2xx the lib refused: the body's own measured/reason_code/receipt_stored. */
  refusal?: RefusalNote;
}

/** One live probe outcome, before it is recorded as a LiveReceipt. */
export type ProbeOutcome =
  | {
      ok: true;
      body: unknown;
      receipt: Receipt | null;
      latencyMs: number;
      /** Shared-ledger clear generation at probe start (J2 R6 cross-tab). */
      ledgerGenAtStart: number;
    }
  | {
      ok: false;
      body: unknown;
      latencyMs: number;
      status: number;
      errorCode?: string;
      errorMessage?: string;
      /** For a 2xx the lib refused: the body's own measured/reason_code/receipt_stored. */
      refusal?: RefusalNote;
    };

export type DashboardView = "desk" | "receipts" | "benchmarks" | "status";

/** Latency samples per endpoint series, feeding the Status oscilloscope. */
export interface ScopeSamples {
  tx: number[];
  grid: number[];
  tvl: number[];
  route: number[];
}

export type ScopeSeriesKey = keyof ScopeSamples;

/** Auth mode (2-tier drawer). Values are kept in memory only, never persisted.
 * There is deliberately no BYO-key mode: the miner API is auth:none and
 * there is no authenticated header path, so a key field could never be
 * applied — collecting one would be a fake-apply credential field. */
export type AuthMode = "sponsored" | "mcp";
