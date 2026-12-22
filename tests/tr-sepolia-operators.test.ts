// The sepolia quorum legs are three OPERATORS, not three hostnames.
//
// Until 2026-12-22 two of the three legs were publicnode under different hostnames (ethereum-sepolia-rpc and
// ethereum-sepolia), so "two of three agreed" could be one operator answering twice. On the 210 floor it was exactly
// that: both publicnode legs split from each other, one present and one null, and the answer was refused with
// RPC_QUORUM_DISAGREEMENT while two independent providers held the same transaction.
import { describe, expect, it } from "vitest";
import { CHAIN_RPCS } from "../src/config/chains";

/** The operator behind a host, by the suffix that owns it. Two hostnames of one operator must map to one value, which
 *  is the whole point: a hostname count of three is not an operator count of three. */
function operatorOf(url: string): string {
  const host = new URL(url).hostname;
  if (host.endsWith("publicnode.com")) return "publicnode";
  if (host.endsWith("tenderly.co")) return "tenderly";
  if (host.endsWith("drpc.org")) return "drpc";
  return host;
}

describe("sepolia quorum legs", () => {
  it("are three distinct operators, not three hostnames", () => {
    const legs = CHAIN_RPCS.sepolia;
    expect(legs).toHaveLength(3);
    const operators = legs.map(operatorOf);
    expect(new Set(operators).size).toBe(3);
    // Named so a future edit that reintroduces a second publicnode leg fails here with a readable message.
    expect(operators.sort()).toEqual(["drpc", "publicnode", "tenderly"]);
  });

  it("no other chain's legs are two hostnames of one operator", () => {
    for (const [chain, legs] of Object.entries(CHAIN_RPCS)) {
      const operators = legs.map(operatorOf);
      // Two-leg chains are a 2-of-2 quorum, so two operators there is the requirement; more than two legs must not
      // contain a duplicate operator.
      expect(new Set(operators).size, chain + " has duplicate operators: " + operators.join(",")).toBe(operators.length);
    }
  });
});
