import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { handleCrossChainState } from "../src/handlers/crossChainState";
import { handleCodePatchVerify } from "../src/handlers/codePatchVerify";
import { sha256Hex } from "../src/core/receipt";

// A refusal is an answer: it must carry a receipt, and the evidence must record the
// input as a hash plus closed labels rather than echoing what the caller sent.
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
const evidenceOf = () => String(vi.mocked(saveReceipt).mock.calls[0]?.[1] ?? "");

describe("refusals carry receipts", () => {
  it("CROSS_CHAIN_STATE refuses an unusable reference with a receipt, a hashed reference and no upstream read", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const reference = "4NwXq7JgZ9AbcD123base58Signature";
    const out = await handleCrossChainState({ reference, chains: "solana" }) as Record<string, any>;
    expect(out.status).toBe("not verifiable here");
    expect(out.verdict).toBe("unverified");
    expect(out.confidence).toBe(0);
    const receipt = out.receipt as Record<string, any>;
    expect(String(receipt?.receipt_id)).toMatch(/^rcpt_/);
    expect(receipt?.upstream_url).toBe("no upstream read (request refused before any chain query)");
    expect(f).not.toHaveBeenCalled();
    expect(saveReceipt).toHaveBeenCalledTimes(1);
    const evidence = evidenceOf();
    expect(evidence).toContain(sha256Hex(reference.toLowerCase()));
    expect(evidence).not.toContain(reference);
    expect(evidence).toContain('"reference_type":"unsupported"');
    expect(evidence).toContain("no upstream read");
  });

  it("CROSS_CHAIN_STATE refuses a well-formed reference with no supported chain and still receipts it", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const reference = "0x" + "a".repeat(64);
    const out = await handleCrossChainState({ reference, chains: "solana" }) as Record<string, any>;
    expect(out.status).toBe("not verifiable here");
    expect((out.receipt as Record<string, any>)?.receipt_id).toMatch(/^rcpt_/);
    expect(f).not.toHaveBeenCalled();
    const evidence = evidenceOf();
    expect(evidence).toContain('"reference_type":"transaction-receipt-status"');
    expect(evidence).not.toContain(reference);
  });

  it("CODE_PATCH_VERIFY answers an input that resolves to no GitHub ref with nothing measured and writes no receipt row", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out = await handleCodePatchVerify({ patch: "abcdef1" }) as Record<string, any>;
    expect(out.answer).toBe("No value was measured: the input does not resolve to a GitHub repository, commit, pull request or Actions run, so no CI result was read. No result is claimed, and no receipt was written for this answer.");
    expect(out).toMatchObject({ conclusion: null, passed: null, commit: null, pipeline: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false });
    expect(f).not.toHaveBeenCalled();
    expect(saveReceipt).not.toHaveBeenCalled();
  });

  it("CROSS_CHAIN_STATE fails the refusal when its receipt cannot be stored", async () => {
    vi.mocked(saveReceipt).mockRejectedValueOnce(new Error("storage down"));
    await expect(handleCrossChainState({ reference: "4NwXq7JgZ9AbcD123base58Signature", chains: "solana" }))
      .rejects.toMatchObject({ code: "RECEIPT_PERSIST_FAILED" });
  });
});
