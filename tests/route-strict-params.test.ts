// External QA-09 (2026-11-21): /v1/route?pair=ETH/USDC&amount=2 returned 200
// with a 1-ETH quote — the unsupported economic parameter was silently
// ignored. pair is the only declared parameter (miner.yaml). A key that
// changes what the quote means is refused before any RPC work, because a
// one-unit quote handed back for amount=2 is the wrong number with a
// footnote. Other undeclared keys are still never applied to the quote, and
// the served answer says which ones it did not read.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { ApiError } from "../src/core/errors";
import { handleRouteWithRpcs } from "../src/handlers/optimalRoute";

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
  it.each(["amount", "amount_in", "slippage", "recipient", "token", "chain"])("%s is a 400 UNKNOWN_PARAM with no RPC call", async (key) => {
    const before = rpcHits;
    const err = await handleRouteWithRpcs({ pair: "ETH/USDC", [key]: "1" }, [rpcUrl, rpcUrl, rpcUrl]).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe("UNKNOWN_PARAM");
    expect(rpcHits).toBe(before);
  });

  it("an uppercase spelling of a meaning-changing key is refused the same way", async () => {
    const err = await handleRouteWithRpcs({ pair: "ETH/USDC", Amount: "2" }, [rpcUrl]).catch((e) => e);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe("UNKNOWN_PARAM");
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
