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

describe("the TVL request line carries a tracked name or a hash, never caller text", () => {
  it("a tracked ask logs the name the resolver matched, not the sentence the caller typed", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 4, {
      query: { protocol: "total value locked in aave on ethereum" },
      reasonCode: "DEFILLAMA_UNAVAILABLE_TIMEOUT",
      answerClass: { tvl_ask_match: "tracked", tvl_tracked_name: "aave-v3", tvl_ask_sha12: "0123456789ab", tvl_resolution: "resolved" },
    });
    const row = completes(lines)[0];
    expect(row).toMatchObject({ intent: "TVL_LOOKUP_GENERAL", protocol: "aave-v3", protocol_match: "tracked", ask_sha12: "0123456789ab", reason_code: "DEFILLAMA_UNAVAILABLE_TIMEOUT", latency_ms: 4 });
    expect(JSON.stringify(row)).not.toContain("total value locked");
  });

  it("an untracked ask records that it did not match and a stable hash, and no readable text", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 200, 5, {
      query: { protocol: "total value locked in Zq31337 on ethereum" },
      reasonCode: "PROTOCOL_NOT_FOUND",
      answerClass: { tvl_ask_match: "untracked", tvl_ask_sha12: "abcdef012345", tvl_resolution: "not_found", candidates_considered: "100+" },
    });
    const row = completes(lines)[0];
    expect(row).toMatchObject({ protocol_match: "untracked", ask_sha12: "abcdef012345", tvl_resolution: "not_found", candidates_considered: "100+" });
    expect(row.protocol).toBeUndefined();
    const all = JSON.stringify(lines);
    expect(all).not.toContain("Zq31337");
    expect(all).not.toContain("total value locked");
  });

  it("the same unknown ask recurs with the same hash, and a different one does not collide", () => {
    const { lines } = capture();
    const cls = (h: string) => ({ tvl_ask_match: "untracked", tvl_ask_sha12: h, tvl_resolution: "not_found" });
    recordRequestCompletion("/v1/tvl", 200, 5, { query: { protocol: "zzz-one" }, reasonCode: "PROTOCOL_NOT_FOUND", answerClass: cls("111111111111") });
    recordRequestCompletion("/v1/tvl", 200, 5, { query: { protocol: "zzz-one" }, reasonCode: "PROTOCOL_NOT_FOUND", answerClass: cls("111111111111") });
    recordRequestCompletion("/v1/tvl", 200, 5, { query: { protocol: "zzz-two" }, reasonCode: "PROTOCOL_NOT_FOUND", answerClass: cls("222222222222") });
    expect(completes(lines).map((r) => r.ask_sha12)).toEqual(["111111111111", "111111111111", "222222222222"]);
  });

  it("an ask the handler never classified logs nothing readable, whatever the query holds", () => {
    const { lines } = capture();
    recordRequestCompletion("/v1/tvl", 422, 5, { query: { protocol: "Secret-Protocol-Zq31337 Polygon" }, errorCode: "PROTOCOL_NOT_FOUND" });
    expect(completes(lines)[0].protocol).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain("Secret");
  });

  it("the answer class only lets a bounded tracked name and a hex hash through", () => {
    expect(sanitizeAnswerClass("TVL_LOOKUP_GENERAL", { tvl_ask_match: "tracked", tvl_tracked_name: "aave-v3", tvl_ask_sha12: "0123456789ab" }))
      .toEqual({ tvl_ask_match: "tracked", tvl_tracked_name: "aave-v3", tvl_ask_sha12: "0123456789ab" });
    expect(sanitizeAnswerClass("TVL_LOOKUP_GENERAL", { tvl_tracked_name: "total value locked in Zq31337 on ethereum" })).toBeUndefined();
    expect(sanitizeAnswerClass("TVL_LOOKUP_GENERAL", { tvl_ask_sha12: "not-a-hash" })).toBeUndefined();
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
