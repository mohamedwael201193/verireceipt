import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/ssl-lim-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
const state = vi.hoisted(() => ({ failSave: false }));
vi.mock("../src/core/storage", async (orig) => {
  const actual = (await orig()) as Record<string, any>;
  return { ...actual, saveReceipt: async (r: any, e: string) => { if (state.failSave) throw new Error("disk full"); return actual.saveReceipt(r, e); } };
});
vi.mock("node:dns/promises", async (orig) => {
  const actual = (await orig()) as Record<string, any>;
  return { ...actual, lookup: vi.fn(actual.lookup) };
});
import * as dns from "node:dns/promises";
import { handleSsl, resetSslCacheForTests } from "../src/handlers/sslVerification";
afterEach(() => { state.failSave = false; vi.mocked(dns.lookup).mockReset(); resetSslCacheForTests(); });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

it("a completed handshake whose evidence cannot be stored says so, never that no handshake happened", async () => {
  state.failSave = true;
  const out: any = await handleSsl({ host: "google.com" });
  expect(out.answer).toBe("No value was measured: the TLS handshake with google.com on port 443 completed but its evidence could not be stored, so no certificate result is claimed. No result is claimed, and no receipt was written for this answer.");
  expect(out).toMatchObject({ measured: false, reason_code: "RECEIPT_PERSIST_FAILED", certificate_valid: null, host: "google.com", receipt_stored: false, verdict: "unverified", confidence: 0 });
  // The handshake completed and its evidence was not stored, so there is no receipt object at all:
  // not an id, not an audit link, not a placeholder upstream_url standing in for evidence.
  expect(out).not.toHaveProperty("receipt");
  expect(JSON.stringify(out)).not.toContain("local:receipt_persist_failed");
  expect(String(out.answer)).not.toContain("no TLS handshake with");
}, 20000);

it("a name that resolves to no public address is pinned to its own sentence", async () => {
  vi.mocked(dns.lookup).mockResolvedValueOnce([] as never);
  const out: any = await handleSsl({ host: "example.com" });
  expect(out.answer).toBe("No value was measured: the name example.com returned no public IPv4 address, so no TLS handshake was attempted. No result is claimed, and no receipt was written for this answer.");
  expect(out).toMatchObject({ measured: false, reason_code: "TLS_DNS_UNAVAILABLE", certificate_valid: null, host: "example.com", receipt_stored: false });
  expect(out.receipt.quorum_votes).toBeNull();
  expect(JSON.stringify(out)).not.toContain("local:receipt_persist_failed");
});
