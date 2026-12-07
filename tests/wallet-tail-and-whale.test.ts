// WALLET_BALANCE_CHECK_GENERAL: the three changes of the 2026-12-07 wallet patch.
// The Solana body below is the REAL reply both sources gave live on 2026-12-07 for 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM
// getBalance at finalized (context slot elided to the digits seen; value is the exact lamport count). The transport is a stub.
import { it, expect, vi, afterEach } from "vitest";
import { readSource } from "../src/handlers/solanaRpc";
import { isThrottleOrTimeout, hedgeQuorum } from "../src/handlers/walletPinnedRpc";
import { walletContext } from "../src/handlers/walletContext";

afterEach(() => vi.unstubAllGlobals());

const WHALE_BODY = '{"jsonrpc":"2.0","result":{"context":{"apiVersion":"4.5.0-rc.1","slot":478508484},"value":9300003432458005},"id":1}';
const reply = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

it("a lamport count above 2^53 is read exactly, not refused as unsafe", async () => {
  const r = await readSource("https://stub.invalid", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", null, reply(WHALE_BODY));
  expect(r).toMatchObject({ ok: true, notFound: false });
  expect(r.ok && !r.notFound ? r.amount : null).toBe(9300003432458005n);
});

it("a count below 2^53 is unchanged and a negative or non-numeric value is still a failure", async () => {
  const ok = await readSource("https://stub.invalid", "a", null, reply('{"result":{"context":{"slot":1},"value":1939001168},"id":1}'));
  expect(ok.ok && !ok.notFound ? ok.amount : null).toBe(1939001168n);
  expect(await readSource("https://stub.invalid", "a", null, reply('{"result":{"context":{"slot":1},"value":-5}}'))).toEqual({ ok: false, failure: "other" });
  expect(await readSource("https://stub.invalid", "a", null, reply('{"result":{"context":{"slot":1},"value":"7"}}'))).toEqual({ ok: false, failure: "other" });
});

it("a 5xx or our own capacity refusal earns a spare; a 4xx other than 429 and an envelope fault still do not", () => {
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC HTTP"), { status: 500 }))).toBe(true);
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC HTTP"), { status: 502 }))).toBe(true);
  expect(isThrottleOrTimeout(Error("wallet RPC capacity"))).toBe(true);
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC HTTP"), { status: 404 }))).toBe(false);
  expect(isThrottleOrTimeout(Error("wallet RPC envelope"))).toBe(false);
});

it("a capacity refusal on one leg starts the spare instead of ending the round", async () => {
  const urls = ["u1", "u2", "u3", "spare"];
  const run = async (u: string) => { if (u === "u1") throw Error("wallet RPC capacity"); return 7; };
  const out = await hedgeQuorum(urls, 2, run, (a, b) => a === b, 1000);
  expect(out.values).toEqual([7, 7, 7]);
  expect(out.used).toContain("spare");
});

it("account context is bounded: a hung leg costs the context, not the request, and answers within the deadline", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const t = Date.now();
  const ctx = await walletContext(["https://a.invalid", "https://b.invalid"], "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "0x1940dd6", 300);
  expect(Date.now() - t).toBeLessThan(1500);
  expect(ctx.account_type).toBe("unknown");
  expect(ctx.transaction_count).toBeNull();
});

// ---- r3: pins for the three guards of the wallet patch ------------------------------------------------------------

it("guard 1: a context 'value' before the result value cannot be served as the balance; the read refuses when text and parse disagree", async () => {
  // SYNTHETIC body (shape of the real reply, with an extra "value" inside context): the first "value" digits are 5, the result value is 7.
  const body = '{"jsonrpc":"2.0","result":{"context":{"apiVersion":"4.5.0-rc.1","slot":478508484,"value":5},"value":7},"id":1}';
  const r = await readSource("https://stub.invalid", "a", null, reply(body));
  expect(r).toEqual({ ok: false, failure: "other" });
  // The same body shape with agreeing numbers is served, so the refusal above is the equality gate and not the regex failing to match.
  const agree = await readSource("https://stub.invalid", "a", null, reply('{"result":{"context":{"slot":1,"value":7},"value":7},"id":1}'));
  expect(agree.ok && !agree.notFound ? agree.amount : null).toBe(7n);
});

it("guard 3a: a 500 (not 503) starts a spare and the round settles on the spare's value", async () => {
  const urls = ["u1", "u2", "u3", "spare"];
  const run = async (u: string) => { if (u === "u1") throw Object.assign(Error("wallet RPC HTTP"), { status: 500 }); return 7; };
  const out = await hedgeQuorum(urls, 2, run, (a, b) => a === b, 1000);
  expect(out.used).toContain("spare");
  expect(out.errors.map((e) => e.url)).toEqual(["u1"]);
});

it("guard 3b: the exact message 'wallet RPC capacity' starts a spare; a 404 does not", async () => {
  const urls = ["u1", "u2", "u3", "spare"];
  const cap = await hedgeQuorum(urls, 2, async (u) => { if (u === "u1") throw new Error("wallet RPC capacity"); return 7; }, (a, b) => a === b, 1000);
  expect(cap.used).toContain("spare");
  const notFound = await hedgeQuorum(urls, 2, async (u) => { if (u === "u1") throw Object.assign(Error("wallet RPC HTTP"), { status: 404 }); return 7; }, (a, b) => a === b, 1000);
  expect(notFound.used).not.toContain("spare");
});

it("guard 2: through handleBalance, hung context legs cannot hold the request: the balance is served, account_type is unknown, inside the deadline", async () => {
  process.env.SQLITE_PATH = "/tmp/wallet-tail-whale.sqlite";
  const { handleBalance } = await import("../src/handlers/walletBalance");
  const { resetWalletBudgetForTests, resetWalletFailoverForTests } = await import("../src/handlers/walletPinnedRpc");
  resetWalletBudgetForTests(); resetWalletFailoverForTests();
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  vi.stubGlobal("fetch", (_u: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body) as { method: string; params: unknown[] };
    if (req.method === "eth_getBlockByNumber" && req.params[0] === "finalized") return Promise.resolve(ok({ number: "0x1000", hash: "0x" + "a".repeat(64) }));
    if (req.method === "eth_getBalance") return Promise.resolve(ok("0xde0b6b3a7640000"));
    return new Promise(() => {}); // block-at-fixed-tag, nonce and code never answer
  });
  const t = Date.now();
  const res = await handleBalance({ address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", chain: "ethereum" });
  const took = Date.now() - t;
  expect(res).toMatchObject({ balance: 1, chain: "ethereum", verdict: "verified", account_type: "unknown", transaction_count: null });
  expect(took).toBeLessThan(3500);
});
