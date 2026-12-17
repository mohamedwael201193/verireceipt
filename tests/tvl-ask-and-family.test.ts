import { afterEach, describe, expect, it, vi } from "vitest";
import { recordRequestCompletion } from "../src/core/requestMetrics";
import { sanitizeAnswerClass } from "../src/core/answerClass";
import { candidateBucket } from "../src/handlers/tvl";
import { chainFamilyOf, limitationClass } from "../src/handlers/transactionRisk";

afterEach(() => vi.restoreAllMocks());

function capture(): { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { /* ignore */ }
  });
  return { lines };
}
const completes = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "request_complete");

describe("the TVL request line carries the ask and what it resolved to", () => {
  it("a miss names the protocol as asked, the resolution and the candidate count", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 4, {
      query: { protocol: "Suilend" },
      reasonCode: "PROTOCOL_NOT_FOUND",
      answerClass: { tvl_resolution: "not_found", candidates_considered: "100+" },
    });
    const row = completes(lines)[0];
    expect(row).toMatchObject({ intent: "TVL_LOOKUP_GENERAL", protocol: "Suilend", tvl_resolution: "not_found", candidates_considered: "100+", reason_code: "PROTOCOL_NOT_FOUND" });
  });

  it("a served answer keeps the shape it had, without inventing a resolution it was not given", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 4, { query: { protocol: "aave-v3" }, receiptId: "rcpt_BMLRYAJC3CGBZ7QL9N4QHD5348" });
    const row = completes(lines)[0];
    expect(row).toMatchObject({ protocol: "aave-v3" });
    expect(row.tvl_resolution).toBeUndefined();
  });


  it("an ask that resolved and then failed upstream still records the ask and the failure", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 4200, { query: { protocol: "suilend" }, reasonCode: "DEFILLAMA_UNAVAILABLE_TIMEOUT" });
    const row = completes(lines)[0];
    expect(row).toMatchObject({ intent: "TVL_LOOKUP_GENERAL", protocol: "suilend", reason_code: "DEFILLAMA_UNAVAILABLE_TIMEOUT", latency_ms: 4200 });
  });

  it("a protocol value that is not a plain name is never logged as text", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 4, {
      query: { protocol: "<script>alert(1)</script>" },
      reasonCode: "PROTOCOL_NOT_FOUND",
      answerClass: { tvl_resolution: "not_found" },
    });
    const row = completes(lines)[0];
    expect(row.protocol).toBeUndefined();
    expect(row.tvl_resolution).toBe("not_found");
  });

  it("the answer class survives sanitising for this intent, and the candidate bucket is a class not a figure", () => {
    expect(sanitizeAnswerClass("TVL_LOOKUP_GENERAL", { tvl_resolution: "not_found", candidates_considered: "10-99", protocol: "Suilend" }))
      .toEqual({ tvl_resolution: "not_found", candidates_considered: "10-99" });
    expect([candidateBucket(0), candidateBucket(1), candidateBucket(9), candidateBucket(10), candidateBucket(9999)]).toEqual(["0", "1-9", "1-9", "10-99", "100+"]);
  });
});

describe("a transaction-risk miss names the chain family", () => {
  it("distinguishes an EVM hash, a Solana signature and anything else", () => {
    expect(chainFamilyOf("0x6ed42787fef7f854a1e8c95924a2f68b6ec113f48e141e95fe2dda1393b27005")).toBe("evm");
    expect(chainFamilyOf("5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW")).toBe("solana");
    expect(chainFamilyOf("not-a-hash")).toBe("other");
  });

  it("both limitation paths carry the family, and the one that never probed carries no error count", () => {
    const evmMiss = limitationClass("none", "0x6ed42787fef7f854a1e8c95924a2f68b6ec113f48e141e95fe2dda1393b27005", { errors: 2 });
    expect(evmMiss).toMatchObject({ found_chain: "none", chain_family: "evm", probe_errors_bucket: "1+" });
    const solanaMiss = limitationClass("solana", "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW", null);
    expect(solanaMiss).toMatchObject({ found_chain: "solana", chain_family: "solana" });
    expect(solanaMiss.probe_errors_bucket).toBeUndefined();
  });

  it("the family survives sanitising for the transaction-risk intent", () => {
    expect(sanitizeAnswerClass("TRANSACTION_RISK_GENERAL", { mode: "hash_lookup", found_chain: "none", chain_family: "solana" }))
      .toMatchObject({ found_chain: "none", chain_family: "solana" });
  });
});
