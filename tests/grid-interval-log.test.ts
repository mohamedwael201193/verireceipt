// The GRID completion line must say which interval was asked for, which one
// the answer covers, and whether they differ. Without that, a direct hit and a
// substitution look identical after the fact (2026-12-20: six GRID requests,
// one pair could not be told apart from the receipt alone).
//
// Logging only: these tests drive recordRequestCompletion and answerDiagnostics
// directly and assert on the emitted line. Nothing here changes what the
// handler answers.

import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmpDir = mkdtempSync(join(tmpdir(), "grid-interval-log-"));
process.env.SQLITE_PATH = join(tmpDir, "test.sqlite");
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

import { recordRequestCompletion } from "../src/core/requestMetrics";
import { answerDiagnostics } from "../src/core/answerClass";
import { GRID_INTERVAL_PARAM_NAMES } from "../src/handlers/gridPrice";
import { saveGridPrice } from "../src/core/db";
import { __setStorageBackendForTests } from "../src/core/storage";
import { buildServer } from "../src/server";

__setStorageBackendForTests("sqlite");
afterEach(() => vi.restoreAllMocks());

/** Run one completion and return the parsed request_complete line. */
function completionLine(details: Record<string, unknown>): Record<string, unknown> {
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation((msg: unknown) => {
    lines.push(String(msg));
  });
  recordRequestCompletion("/v1/grid-price", 200, 12.5, details);
  const parsed = lines.map((l) => JSON.parse(l)).filter((o) => o.event === "request_complete");
  expect(parsed).toHaveLength(1);
  return parsed[0];
}

it("logs the requested interval, the served interval and the substitution flag", () => {
  const line = completionLine({
    query: { node_or_zone: "TH_NP15_GEN-APND", interval_start: "2026-12-20T10:00:00Z" },
    gridIntervals: { served: "2026-12-20T09:00:00.000Z", requested: "2026-12-20T10:00:00.000Z", substituted: true },
  });
  expect(line.grid_requested_interval).toBe("2026-12-20T10:00:00Z");
  expect(line.grid_served_interval).toBe("2026-12-20T09:00:00.000Z");
  expect(line.grid_interval_substituted).toBe(true);
});

it("marks a direct hit as not substituted", () => {
  const line = completionLine({
    query: { node_or_zone: "ZONE_J", interval_start: "2026-12-20T11:35:00Z" },
    gridIntervals: { served: "2026-12-20T11:35:00.000Z", substituted: false },
  });
  expect(line.grid_requested_interval).toBe("2026-12-20T11:35:00Z");
  expect(line.grid_served_interval).toBe("2026-12-20T11:35:00.000Z");
  expect(line.grid_interval_substituted).toBe(false);
});

it("logs a fixed label, never caller text, for a value that is not an instant", () => {
  const hostile = "2026-12-20<script>alert(1)</script>";
  const line = completionLine({
    query: { node_or_zone: "TH_NP15_GEN-APND", interval_start: hostile },
  });
  expect(line.grid_requested_interval).toBe("other");
  expect(line.grid_served_interval).toBe("none");
  expect(line.grid_interval_substituted).toBe(false);
  expect(JSON.stringify(line)).not.toContain("script");
});

it("labels a date-only and an epoch request instead of guessing an instant", () => {
  expect(
    completionLine({ query: { node_or_zone: "EE", interval_start: "2026-12-20" } }).grid_requested_interval,
  ).toBe("date_only");
  expect(
    completionLine({ query: { node_or_zone: "EE", interval_start: "1766200000" } }).grid_requested_interval,
  ).toBe("epoch");
});

it("says absent when the request carried no interval at all", () => {
  const line = completionLine({ query: { node_or_zone: "ZONE_J" } });
  expect(line.grid_requested_interval).toBe("absent");
  expect(line.grid_served_interval).toBe("none");
  expect(line.grid_interval_substituted).toBe(false);
});

it("reads the interval from whichever accepted name the request used", () => {
  const line = completionLine({
    query: { node_or_zone: "EE", intervalStart: "2026-12-20T05:00:00Z" },
    gridIntervals: { served: "2026-12-20T05:00:00.000Z", substituted: false },
  });
  expect(line.grid_requested_interval).toBe("2026-12-20T05:00:00Z");
});

it("keeps its interval key list pinned to the handler's accepted names", () => {
  // The local list exists only to avoid importing the handler into core; this
  // assertion is what keeps the two in step.
  const local = [
    "interval_start", "intervalStart", "interval-start", "interval", "settlement_interval",
    "settlement_interval_start", "settlementIntervalStart", "start_time", "startTime", "start", "start_at",
    "timestamp",
  ];
  expect(local).toEqual([...GRID_INTERVAL_PARAM_NAMES]);
});

it("answerDiagnostics reports the served interval and the substitution flag from the answer", () => {
  const substituted = answerDiagnostics("GRID_POWER_PRICE_GENERAL", {
    interval_start: "2026-12-20T09:00:00.000Z",
    requested_interval_start: "2026-12-20T10:00:00.000Z",
    interval_substitution: "latest_finished",
  });
  expect(substituted.gridIntervals).toEqual({
    served: "2026-12-20T09:00:00.000Z",
    requested: "2026-12-20T10:00:00.000Z",
    substituted: true,
  });

  const direct = answerDiagnostics("GRID_POWER_PRICE_GENERAL", {
    interval_start: "2026-12-20T11:35:00.000Z",
  });
  expect(direct.gridIntervals).toEqual({ served: "2026-12-20T11:35:00.000Z", requested: undefined, substituted: false });

  // Presence is a string, not merely a defined value: a boolean false must read
  // as "not substituted", never as a present flag.
  const booleanFlag = answerDiagnostics("GRID_POWER_PRICE_GENERAL", {
    interval_start: "2026-12-20T11:35:00.000Z",
    interval_substitution: false,
  });
  expect(booleanFlag.gridIntervals?.substituted).toBe(false);

  const stringFlag = answerDiagnostics("GRID_POWER_PRICE_GENERAL", {
    interval_start: "2026-12-20T09:00:00.000Z",
    interval_substitution: "containing_window",
  });
  expect(stringFlag.gridIntervals?.substituted).toBe(true);

  // Other intents do not carry the grid fields.
  expect(answerDiagnostics("TVL_LOOKUP_GENERAL", { interval_start: "x" }).gridIntervals).toBeUndefined();
});

it("emits the three interval fields on the server's own completion line", async () => {
  saveGridPrice("TH_NP15_GEN-APND", "2026-09-13T14:00:00.000Z", 41.5, "CAISO", new Date().toISOString());
  vi.stubGlobal("fetch", () => Promise.reject(new Error("NETWORK MUST NOT BE CALLED")));
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation((msg: unknown) => { lines.push(String(msg)); });
  const app = await buildServer();
  try {
    const r = await app.inject({
      method: "GET",
      url: "/v1/grid-price?node_or_zone=TH_NP15_GEN-APND&interval_start=2026-09-13T14:00:00Z",
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().lmp_usd_per_mwh).toBe(41.5);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
  const line = lines.map((l) => JSON.parse(l)).find((o) => o.event === "request_complete");
  expect(line.grid_requested_interval).toBe("2026-09-13T14:00:00Z");
  expect(line.grid_served_interval).toBe("2026-09-13T14:00:00.000Z");
  expect(line.grid_interval_substituted).toBe(false);
});
