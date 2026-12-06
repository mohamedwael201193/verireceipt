// /v1/gas-price used to refuse every key except `chain` with a 400
// UNKNOWN_PARAM. A caller who spells the chain the way the chain is called
// ("network=base", "chain_id=8453") got a guaranteed zero for a request that
// was perfectly clear. The aliases are applied now, a stray key is ignored and
// disclosed rather than refused, and only two different chains in one request
// are refused, because picking one would answer a question nobody asked.
import { expect, it } from "vitest";
import { handleGasPrice } from "../src/handlers/gasPrice";

const NOT_SERVED = "zz-not-a-chain";

it("network, chain_id, chainid and chain_name are the same request as chain", async () => {
  for (const key of ["network", "chain_id", "chainid", "chain_name"]) {
    const out: any = await handleGasPrice({ [key]: NOT_SERVED });
    // The named-but-unserved chain is answered, not refused: the ask is
    // legitimate and a 400 would score nothing.
    expect(out.reason_code).toBe("CHAIN_NOT_SERVED");
    expect(String(out.answer)).toContain(NOT_SERVED);
    expect(String(out.answer)).not.toContain("not used by this intent");
  }
});

it("an alias and chain naming the same chain are not ambiguous", async () => {
  const out: any = await handleGasPrice({ chain: NOT_SERVED, network: NOT_SERVED });
  expect(out.reason_code).toBe("CHAIN_NOT_SERVED");
});

it("two different chains in one request are refused as ambiguous, not picked between", async () => {
  const err: any = await handleGasPrice({ chain: "base", network: "ethereum" }).catch((e) => e);
  expect(err.status).toBe(422);
  expect(err.code).toBe("AMBIGUOUS_CHAIN");
});

it("an undeclared key is ignored and disclosed, never a 400", async () => {
  const out: any = await handleGasPrice({ chain: NOT_SERVED, foo: "1" });
  expect(out.reason_code).toBe("CHAIN_NOT_SERVED");
  expect(String(out.answer)).toContain("Parameter not used by this intent: foo.");
  expect(out.ignored_parameters).toEqual(["foo"]);
});
