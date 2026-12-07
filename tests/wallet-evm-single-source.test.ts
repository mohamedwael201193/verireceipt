// WALLET_BALANCE_CHECK_GENERAL on EVM: one source answering a real balance at a block it named is served as
// single_source, named and with no quorum claimed, instead of a null balance and a 502. A 502 is a guaranteed
// zero; a disclosed single source with a real number is not. Two sources that disagree still refuse, and no
// source answering a finalized head still answers PIN_HEADS_UNAVAILABLE.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/evm-single-source-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleBalance } from "../src/handlers/walletBalance";
import { resetWalletBudgetForTests, resetWalletFailoverForTests } from "../src/handlers/walletPinnedRpc";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";
const ADDR = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const limited = () => new Response(JSON.stringify({ error: { code: -32005, message: "rate limited" } }), { status: 429 });
beforeEach(() => { resetWalletBudgetForTests(); resetWalletFailoverForTests(); });
afterEach(() => vi.unstubAllGlobals());
const oneLeg = () => {
  const answered = CHAIN_RPCS.ethereum[0];
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: unknown[] };
    if (String(u) !== answered) return Promise.resolve(limited());
    if (req.method === "eth_getBlockByNumber") return Promise.resolve(ok({ number: "0x1000", hash: "0x" + "a".repeat(64) }));
    if (req.method === "eth_getBalance") return Promise.resolve(ok("0xde0b6b3a7640000"));
    return Promise.resolve(ok("0x0"));
  });
  return new URL(answered).hostname.replace(/^www\./, "");
};
it("one source answering a finalized head and a balance is served as single_source, named, no quorum claimed", async () => {
  const host = oneLeg();
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  expect(res.verdict).toBe("single_source");
  expect(res.confidence).toBe(0.6);
  expect(res.balance).toBe(1);
  expect(res.balance_base_units).toBe("1000000000000000000");
  expect(res.reason_code).toBeUndefined();
  expect(String(res.answer)).toContain("a single source is not a quorum");
  expect(String(res.answer)).toContain(host);
  // A single-leg pin is never described as certified by a quorum.
  expect(String(res.answer)).not.toContain("finalized heads");
  expect(String(res.answer)).not.toContain("sources agreed");
  // Nothing agreed on this path: the shared context_scope sentence ("balance remains independently fixed-block
  // agreed") is walletContext's wording for a case where the balance DID have a quorum, so it must not appear here.
  expect(String(res.answer)).not.toContain("fixed-block agreed");
  expect(String(res.answer)).toContain("no second source agreed");
  expect(String(res.answer)).not.toContain("independently fixed-block agreed");
  expect(String(res.source)).toContain("single source");
  expect(String(res.source)).toContain(host);
  const ev = JSON.parse((await getReceiptEvidence(res.receipt.receipt_id)).evidence!.toString("utf8"));
  expect(ev.single_source).toBe(true);
  expect(ev.sources_answered).toBe(1);
  expect(ev.sources_unanswered).toBeGreaterThan(0);
  expect(ev.rpc_url).toBe(CHAIN_RPCS.ethereum[0]);
});
it("no source answering a finalized head still answers PIN_HEADS_UNAVAILABLE, not a single-source guess", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(limited()));
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  expect(res.reason_code).toBe("PIN_HEADS_UNAVAILABLE");
  expect(res.balance).toBeNull();
  expect(res.verdict).toBe("unverified");
});
it("two sources answering different balances still refuse with QUORUM_DISAGREEMENT", async () => {
  const a = CHAIN_RPCS.ethereum[0], b = CHAIN_RPCS.ethereum[1];
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: unknown[] };
    if (String(u) !== a && String(u) !== b) return Promise.resolve(limited());
    if (req.method === "eth_getBlockByNumber") return Promise.resolve(ok({ number: "0x1000", hash: "0x" + "a".repeat(64) }));
    if (req.method === "eth_getBalance") return Promise.resolve(ok(String(u) === a ? "0xde0b6b3a7640000" : "0xde0b6b3a7640001"));
    return Promise.resolve(ok("0x0"));
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  expect(res.reason_code).toBe("QUORUM_DISAGREEMENT");
  expect(res.balance).toBeNull();
  expect(res.verdict).toBe("unverified");
});
