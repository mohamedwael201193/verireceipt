// in_flight must return to zero when a client goes away (2026-12-15).
//
// WHY: in_flight is derived as arrived - completed, and completed was only ever incremented from onResponse. A client
// that disconnects before its response is sent never reaches that hook, so the difference grew by one and stayed - the
// live service reported ONCHAIN_TX_LOOKUP_GENERAL in_flight 1 for half an hour on a process whose requestTimeout is 25 s,
// while a fresh call to the same route answered in 954 ms. A signal that can only grow is not a signal.
import { mkdtempSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.SQLITE_PATH = join(mkdtempSync("/tmp/inflight-"), "receipts.sqlite");

import { recordRequestAbort, recordRequestArrival, recordRequestCompletion, requestMetricsSnapshot, resetRequestMetricsForTests } from "../src/core/requestMetrics";
import { buildServer } from "../src/server";

afterEach(() => { resetRequestMetricsForTests(); vi.unstubAllGlobals(); });

describe("the arithmetic", () => {
  it("counts an aborted request out of in_flight without calling it a completion", () => {
    const route = "/v1/tx";
    recordRequestArrival(route, {}, {});
    recordRequestAbort(route);
    const row = requestMetricsSnapshot().ONCHAIN_TX_LOOKUP_GENERAL as Record<string, number>;
    expect(row.arrived).toBe(1);
    expect(row.completed).toBe(0);
    expect(row.aborted).toBe(1);
    expect(row.in_flight).toBe(0);
    // An abort is not an answer: it must not appear in the status table.
    expect(Object.keys((requestMetricsSnapshot().ONCHAIN_TX_LOOKUP_GENERAL as Record<string, unknown>).statuses as object)).toHaveLength(0);
  });
  it("never reports a negative in_flight if a completion arrives without an arrival", () => {
    recordRequestCompletion("/v1/tx", 200, 5);
    const row = requestMetricsSnapshot().ONCHAIN_TX_LOOKUP_GENERAL as Record<string, number>;
    expect(row.in_flight).toBe(0);
  });
});

describe("a destroyed socket is recorded, so in_flight returns to zero", () => {
  it("in_flight is 0 after the client aborts a slow request", async () => {
    // The upstream hangs, so the handler is still working when the client goes away.
    vi.stubGlobal("fetch", async () => await new Promise<Response>(() => {}));
    const app = buildServer();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    expect(port).toBeGreaterThan(0);
    const before = requestMetricsSnapshot().ONCHAIN_TX_LOOKUP_GENERAL as Record<string, number> | undefined;
    expect((before?.in_flight ?? 0)).toBe(0);

    await new Promise<void>((resolve) => {
      const client = http.request({ host: "127.0.0.1", port, path: "/v1/tx?tx_hash=0x" + "ab".repeat(32) + "&chain=ethereum" }, () => resolve());
      client.on("error", () => resolve());
      client.end();
      // Give the server the request, then destroy the socket before the response exists.
      setTimeout(() => { client.destroy(); resolve(); }, 50);
    });
    // The close event is asynchronous; give it a moment to land.
    await new Promise((r) => setTimeout(r, 100));
    const after = requestMetricsSnapshot().ONCHAIN_TX_LOOKUP_GENERAL as Record<string, number>;
    expect(after.arrived).toBeGreaterThanOrEqual(1);
    expect(after.completed).toBe(0);
    expect(after.aborted).toBeGreaterThanOrEqual(1);
    expect(after.in_flight, "a disconnected client must not stay in flight").toBe(0);
    await app.close();
  }, 20000);
});
