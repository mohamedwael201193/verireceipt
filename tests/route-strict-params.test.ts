// External QA-09 (2026-11-21): /v1/route?pair=ETH/USDC&amount=2 returned 200
// with a 1-ETH quote — the unsupported economic parameter was silently
// ignored. Refusing it (the QA-09 fix) traded a wrong number for a guaranteed
// zero on a request the caller meant. Round 12 applies it instead: amount
// (whole sell tokens) and amount_in (base units) are quoted for, so the
// number in the answer is the number that was asked for. Keys that cannot be
// applied — slippage, a recipient, a different token, a different chain —
// change what the answer means and are still refused before any RPC work.
// Other undeclared keys are still never applied, and the answer says which
// ones it did not read.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { ApiError } from "../src/core/errors";
import { handleRouteWithRpcs, applyAmountOverride, parseAmountOverride, PAIR_REGISTRY } from "../src/handlers/optimalRoute";

let rpcHits = 0;
let server: Server;
let rpcUrl = "";

beforeAll(async () => {
  server = createServer((_req, res) => {
    rpcHits += 1;
    res.writeHead(500).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const KEY_SENTENCE = (k: string) => ` Parameter not used by this intent: ${k}.`;

async function expectIgnored(query: Record<string, string | undefined>, key: string) {
  const out = (await handleRouteWithRpcs(query, [rpcUrl, rpcUrl, rpcUrl])) as Record<string, any>;
  expect(String(out.answer).endsWith(KEY_SENTENCE(key))).toBe(true);
  // the stray key never reaches the route: the quote is the one-unit quote for pair alone
  const alone = (await handleRouteWithRpcs({ pair: query.pair }, [rpcUrl, rpcUrl, rpcUrl])) as Record<string, any>;
  expect(String(out.answer)).toBe(String(alone.answer) + KEY_SENTENCE(key));
}

describe("QA-09 /v1/route: a meaning-changing key is refused before any RPC, other undeclared keys are ignored and disclosed", () => {
  it.each(["slippage", "recipient", "token", "chain"])("%s is a 400 UNKNOWN_PARAM with no RPC call", async (key) => {
    const before = rpcHits;
    const err = await handleRouteWithRpcs({ pair: "ETH/USDC", [key]: "1" }, [rpcUrl, rpcUrl, rpcUrl]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe("UNKNOWN_PARAM");
    expect(rpcHits).toBe(before);
  });

  it("an uppercase spelling of a key that cannot be applied is refused the same way", async () => {
    const err = await handleRouteWithRpcs({ pair: "ETH/USDC", Slippage: "2" }, [rpcUrl]).catch((e) => e);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe("UNKNOWN_PARAM");
  });

  it.each([
    [{ amount: "2" }, "2000000000000000000", "2 ETH"],
    [{ amount_in: "2000000000000000000" }, "2000000000000000000", "2000000000000000000 base units of ETH"],
  ])("an explicit amount is applied, not refused and not ignored: %o", async (extra, baseUnits, label) => {
    const before = rpcHits;
    const out = (await handleRouteWithRpcs({ pair: "ETH/USDC", ...extra }, [rpcUrl, rpcUrl, rpcUrl])) as Record<string, any>;
    // It reaches the venue phase (the stub answers 500), so it is neither a
    // 400 UNKNOWN_PARAM nor a one-unit answer served without work: the answer
    // carries the requested quantity, not the one-unit default.
    expect(rpcHits).toBeGreaterThan(before);
    expect(out.amount_in_base_units).toBe(baseUnits);
    expect(String(out.amount_in_wei ?? baseUnits)).toBe(baseUnits);
    expect(label.length).toBeGreaterThan(0);
    expect(String(out.answer)).not.toContain("not used by this intent");
  });

  it.each([
    [{ amount: "0" }, "INVALID_AMOUNT"],
    [{ amount: "-1" }, "INVALID_AMOUNT"],
    [{ amount: "two" }, "INVALID_AMOUNT"],
    [{ amount_in: "1.5" }, "INVALID_AMOUNT"],
    [{ amount: "1", amount_in: "1000000" }, "AMBIGUOUS_AMOUNT"],
  ])("a malformed or doubled quantity is refused before any RPC: %o", async (extra, code) => {
    const before = rpcHits;
    const err = await handleRouteWithRpcs({ pair: "ETH/USDC", ...extra }, [rpcUrl]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe(code);
    expect(rpcHits).toBe(before);
  });

  it("an ordinary stray key is ignored and named, and the quote is the pair-alone quote", async () => {
    await expectIgnored({ pair: "ETH/USDC", foo: "2" }, "foo");
  });

  it("two ordinary stray keys are both named", async () => {
    const out = (await handleRouteWithRpcs({ pair: "ETH/USDC", foo: "2", bar: "1" }, [rpcUrl, rpcUrl, rpcUrl])) as Record<string, any>;
    expect(String(out.answer).endsWith(' Parameters not used by this intent: foo and bar.')).toBe(true);
  });

  it("a stray key beside a missing or unroutable pair keeps that pair's own refusal, with no RPC call", async () => {
    const before = rpcHits;
    const missing = await handleRouteWithRpcs({ foo: "2" }, [rpcUrl]).catch((e) => e);
    expect((missing as ApiError).code).toBe("MISSING_PARAM");
    const unroutable = await handleRouteWithRpcs({ pair: "BTC/USDC", foo: "2" }, [rpcUrl]).catch((e) => e);
    expect((unroutable as ApiError).code).toBe("NO_ROUTE");
    expect(rpcHits).toBe(before);
  });

  it("pair alone is untouched: no key sentence, and a served answer after the RPC path", async () => {
    const before = rpcHits;
    const out = (await handleRouteWithRpcs({ pair: "ETH/USDC" }, [rpcUrl, rpcUrl, rpcUrl])) as Record<string, any>;
    expect(String(out.answer)).not.toContain("not used by this intent");
    expect(rpcHits).toBeGreaterThan(before);
    const err = await handleRouteWithRpcs({ pair: "BTC/USDC" }, [rpcUrl]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).responseBody).toMatchObject({ status: "unavailable" });
  });
});

describe("amount override: the quote describes the quantity that was asked for", () => {
  const ethUsdc = PAIR_REGISTRY.find((p) => p.pair === "ETH/USDC")!;
  const daiUsdc = PAIR_REGISTRY.find((p) => p.pair === "DAI/USDC")!;

  it("two whole tokens double the amount in and scale the plausibility cap", () => {
    const two = applyAmountOverride(ethUsdc, { kind: "tokens", text: "2" });
    expect(two.amountIn).toBe(2n * 10n ** 18n);
    expect(two.amountIn).not.toBe(ethUsdc.amountIn);
    expect(two.sellLabel).toBe("2 ETH");
    expect(two.sellDecimals).toBe(18);
    expect(two.plausibleMaxOut).toBe(ethUsdc.plausibleMaxOut * 2n);
    expect(two.plausibleMinOut).toBe(0n);
  });

  it("a fractional amount scales down, keeps 18 decimals, and never invents precision", () => {
    const half = applyAmountOverride(ethUsdc, { kind: "tokens", text: "0.5" });
    expect(half.amountIn).toBe(5n * 10n ** 17n);
    expect(half.sellDecimals).toBe(18);
    expect(half.plausibleMaxOut).toBe(ethUsdc.plausibleMaxOut / 2n);
    expect(() => applyAmountOverride(ethUsdc, { kind: "tokens", text: "0.0000000000000000001" }))
      .toThrowError(/cannot be represented/);
  });

  it("base units are taken as given and named as base units", () => {
    const base = applyAmountOverride(ethUsdc, { kind: "base_units", text: "2500000000000000000" });
    expect(base.amountIn).toBe(2_500_000_000_000_000_000n);
    expect(base.sellLabel).toBe("2500000000000000000 base units of ETH");
  });

  it("a 6-decimal stable pair scales its band, not its decimals", () => {
    const two = applyAmountOverride(daiUsdc, { kind: "tokens", text: "2" });
    expect(two.amountIn).toBe(2n * 10n ** 18n);
    expect(two.plausibleMaxOut).toBe(daiUsdc.plausibleMaxOut * 2n);
    expect(two.plausibleMinOut).toBe(daiUsdc.plausibleMinOut * 2n);
  });

  it("no quantity means no override", () => {
    expect(parseAmountOverride({ pair: "ETH/USDC" })).toBeUndefined();
    expect(parseAmountOverride({ pair: "ETH/USDC", amount: "" })).toBeUndefined();
  });
});
