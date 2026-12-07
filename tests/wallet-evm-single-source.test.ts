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
import { resetWalletBudgetForTests, resetWalletFailoverForTests, walletCandidates } from "../src/handlers/walletPinnedRpc";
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
  // The denominator is the legs actually asked, primaries plus spares, not the configured primaries.
  const asked = walletCandidates("ethereum", CHAIN_RPCS.ethereum).length;
  expect(String(res.answer)).toContain(`1/${asked} sources asked answered`);
  expect(String(res.answer)).not.toContain(`1/${CHAIN_RPCS.ethereum.length} sources answered`);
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

it("the ERC-20 solo path is served as single_source with the token symbol and balance it read", async () => {
  const answered = CHAIN_RPCS.ethereum[0];
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: any[] };
    if (String(u) !== answered) return Promise.resolve(limited());
    let result: unknown = "0x0";
    if (req.method === "eth_getBlockByNumber") result = { number: "0x1000", hash: "0x" + "a".repeat(64) };
    else if (req.method === "eth_call") {
      const selector = String(req.params[0].data).slice(0, 10);
      result = selector === "0x70a08231" ? "0xf4240" : selector === "0x313ce567" ? "0x6"
        : "0x" + "20".padStart(64, "0") + "4".padStart(64, "0") + Buffer.from("USDC").toString("hex").padEnd(64, "0");
    }
    return Promise.resolve(ok(result));
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum", token: "USDC" }) as any;
  expect(res.verdict).toBe("single_source");
  expect(res.token_symbol).toBe("USDC");
  expect(res.balance).toBe(1);
  expect(res.balance_base_units).toBe("1000000");
  expect(String(res.answer)).toContain("a single source is not a quorum");
  expect(String(res.answer)).not.toContain("finalized heads");
  expect(String(res.answer)).not.toContain("sources agreed");
  expect(String(res.answer)).not.toContain("independently fixed-block agreed");
});

it("a single source whose finalized head is too low to read below is not pinned at a negative block", async () => {
  const answered = CHAIN_RPCS.ethereum[0];
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: any[] };
    if (String(u) !== answered) return Promise.resolve(limited());
    if (req.method === "eth_getBlockByNumber") return Promise.resolve(ok({ number: "0x2", hash: "0x" + "b".repeat(64) }));
    return Promise.resolve(ok("0xde0b6b3a7640000"));
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  expect(res.reason_code).toBe("PIN_HEADS_UNAVAILABLE");
  expect(res.verdict).not.toBe("single_source");
  expect(res.balance ?? null).toBeNull();
});

it("a single-leg pin whose two balance legs agree never claims a head quorum", async () => {
  const [a, b] = CHAIN_RPCS.ethereum;
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: any[] };
    const url = String(u);
    if (req.method === "eth_getBlockByNumber") {
      return Promise.resolve(url === a ? ok({ number: "0x1000", hash: "0x" + "a".repeat(64) }) : Promise.resolve(limited()));
    }
    if (url === a || url === b) return Promise.resolve(ok("0xde0b6b3a7640000"));
    return Promise.resolve(limited());
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  // Two sources agreed on the balance, but only one named the head, so the answer says so in the singular.
  expect(String(res.answer)).toContain("selected below the one observed finalized head");
  expect(String(res.answer)).not.toContain("selected below observed finalized heads");
  expect(String(res.answer)).not.toContain("no second source agreed");
});

it("a two-head pin with one balance answer never renders the pin's scope note into the answer", async () => {
  const [a, b, c] = CHAIN_RPCS.ethereum;
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: any[] };
    const url = String(u);
    if (req.method === "eth_getBlockByNumber") {
      if (url === a || url === b) return Promise.resolve(ok({ number: "0x1000", hash: "0x" + "a".repeat(64) }));
      return Promise.resolve(limited());
    }
    if (req.method === "eth_getBalance") return url === a ? Promise.resolve(ok("0xde0b6b3a7640000")) : Promise.resolve(limited());
    return Promise.resolve(ok("0x0"));
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum" }) as any;
  expect(res.verdict).toBe("single_source");
  // The scope note is an internal string with the plural head wording and an internal retry clause; if it were
  // rendered here the answer would carry both, which is what reviewer 2 measured.
  expect(String(res.answer)).not.toContain("finalized heads");
  expect(String(res.answer)).not.toContain("retry once");
  expect(String(res.answer)).not.toContain("lowest of at least");
  expect(String(res.answer)).toContain("a single source is not a quorum");
  const ev = JSON.parse((await getReceiptEvidence(res.receipt.receipt_id)).evidence!.toString("utf8"));
  expect(ev.block_selection.scope).toContain("lowest of at least 2 observed finalized heads");
});

it("a token's own symbol() cannot put newlines or quotes into the answer or the evidence", async () => {
  const answered = CHAIN_RPCS.ethereum[0];
  const hostile = 'EV\nIL"`<script>';
  vi.stubGlobal("fetch", (u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: any[] };
    if (String(u) !== answered) return Promise.resolve(limited());
    let result: unknown = "0x0";
    if (req.method === "eth_getBlockByNumber") result = { number: "0x1000", hash: "0x" + "a".repeat(64) };
    else if (req.method === "eth_call") {
      const selector = String(req.params[0].data).slice(0, 10);
      const hex = Buffer.from(hostile).toString("hex").padEnd(64, "0");
      result = selector === "0x70a08231" ? "0xf4240" : selector === "0x313ce567" ? "0x6" : "0x" + "20".padStart(64, "0") + (hostile.length).toString(16).padStart(64, "0") + hex;
    }
    return Promise.resolve(ok(result));
  });
  const res = await handleBalance({ address: ADDR, chain: "ethereum", token: "USDC" }) as any;
  const answer = String(res.answer);
  expect(answer).not.toContain("\n");
  expect(answer).not.toContain('"');
  expect(answer).not.toContain("<script>");
  expect(answer).toContain("EVIL");
  const ev = JSON.parse((await getReceiptEvidence(res.receipt.receipt_id)).evidence!.toString("utf8"));
  expect(JSON.stringify(ev.token_symbol)).not.toContain("\\n");
});
