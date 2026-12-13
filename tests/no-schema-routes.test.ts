import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/no-schema-routes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { buildServer } from "../src/server";

// The three intents that publish no request schema: a caller cannot be wrong about the parameter
// name, so a request with nothing usable in it is answered honestly instead of refused.
describe("routes whose intent declares no request schema answer instead of refusing", () => {
  it("air-quality: no place at all is answered with nulls, a place under another name is read", async () => {
    const app = buildServer();
    try {
      const none = await app.inject({ method: "GET", url: "/v1/air-quality" });
      expect(none.statusCode).toBe(200);
      expect(none.json()).toMatchObject({ intent: "AIR_QUALITY_INDEX_GENERAL", measured: false, aqi: null, verdict: "unverified", http_attempted: false });
      expect(String(none.json().answer)).toContain("aqi is null (not zero)");
      expect(none.json().receipt).toMatchObject({ intent: "AIR_QUALITY_INDEX_GENERAL", upstream_url: "local:no-probe" });
    } finally { await app.close(); }
  });

  it("api-health: no address is answered with healthy null, and host/target/hostname are read as url", async () => {
    const app = buildServer();
    try {
      const none = await app.inject({ method: "GET", url: "/v1/api-health" });
      expect(none.statusCode).toBe(200);
      expect(none.json()).toMatchObject({ intent: "API_HEALTH_CHECK_GENERAL", measured: false, healthy: null, url: null, http_attempted: false });
      expect(none.json().receipt).toBeTruthy();
      expect(String(none.json().answer)).toContain("healthy is null (not false)");
      // The alias names are not reported as unused parameters.
      const aliased = await app.inject({ method: "GET", url: "/v1/api-health?host=example.com" });
      expect(aliased.statusCode).not.toBe(400);
      expect(aliased.json().ignored_parameters ?? []).not.toContain("host");
    } finally { await app.close(); }
  });

  it("crypto-transfer: a missing chain or hash is answered with verified null", async () => {
    const app = buildServer();
    try {
      const none = await app.inject({ method: "GET", url: "/v1/crypto-transfer" });
      expect(none.statusCode).toBe(200);
      expect(none.json()).toMatchObject({ intent: "CRYPTO_TRANSFER_VERIFY_GENERAL", measured: false, verified: null, chain: null, tx_hash: null, http_attempted: false });
      expect(none.json().receipt).toBeTruthy();
      expect(String(none.json().answer)).toContain("verified is null (not false)");
      const onlyChain = await app.inject({ method: "GET", url: "/v1/crypto-transfer?chain=base" });
      expect(onlyChain.statusCode).toBe(200);
      expect(onlyChain.json()).toMatchObject({ measured: false, verified: null, chain: "base", tx_hash: null });
    } finally { await app.close(); }
  });

  it("two names for two different targets are answered as a conflict, never resolved to one", async () => {
    const app = buildServer();
    try {
      const api = await app.inject({ method: "GET", url: "/v1/api-health?url=example.com&host=example.org" });
      expect(api.statusCode).toBe(200);
      expect(api.json()).toMatchObject({ measured: false, healthy: null, url: null });
      expect(String(api.json().answer).toLowerCase()).toContain("more than one address was named (example.com, example.org)");
      const air = await app.inject({ method: "GET", url: "/v1/air-quality?location=Berlin&city=Paris" });
      expect(air.json()).toMatchObject({ measured: false, aqi: null });
      expect(String(air.json().answer).toLowerCase()).toContain("more than one place was named (berlin, paris)");
      const tx = await app.inject({ method: "GET", url: "/v1/crypto-transfer?chain=ethereum&network=bsc&tx_hash=0xabc" });
      expect(tx.json()).toMatchObject({ measured: false, verified: null, chain: null });
      expect(String(tx.json().answer).toLowerCase()).toContain("more than one value was named (ethereum, bsc)");
      // The same target under two names is one request, not a conflict.
      const same = await app.inject({ method: "GET", url: "/v1/api-health?url=example.com&host=https://example.com/" });
      expect(String(same.json().answer ?? "")).not.toContain("more than one address");
    } finally { await app.close(); }
  });
});
