// The base URL answers 200 with a fixed body.
//
// Until this route existed, https://<host>/ returned 404 {"error":"NOT_FOUND"} while /health returned 200, so anyone
// who typed the hostname - a judge, a reviewer, a person following a link - landed on a 404 from a service that was up.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const scratch = mkdtempSync(join(tmpdir(), "root-index-"));
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { buildServer } from "../src/server";

describe("the root route", () => {
  it("answers 200 with a body that parses and names the service and where to go next", async () => {
    const app = buildServer();
    const r = await app.inject({ url: "/" });
    expect(r.statusCode).toBe(200);
    const body = r.json() as Record<string, unknown>;
    expect(body.service).toBe("verireceipt");
    expect(body.status).toBe("ok");
    expect(typeof body.git_sha).toBe("string");
    expect(typeof body.what_this_is).toBe("string");
    const endpoints = body.endpoints as Record<string, string>;
    // Only paths this service actually serves: /health is 200, and the receipt routes are registered.
    expect(endpoints.health).toBe("/health");
    expect(endpoints.receipts).toBe("/receipts/{receipt_id}");
    await app.close();
  });

  it("still serves /health, so the pointer is real rather than aspirational", async () => {
    const app = buildServer();
    const health = await app.inject({ url: "/health" });
    expect(health.statusCode).toBe(200);
    await app.close();
  });
});
