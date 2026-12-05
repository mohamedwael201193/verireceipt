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

  it("CODE_PATCH_VERIFY refuses an input that resolves to no GitHub ref with a receipt, a hashed patch and no upstream read", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out = await handleCodePatchVerify({ patch: "abcdef1" }) as Record<string, any>;
    expect(out.passed).toBe(false);
    expect(out.conclusion).toBe("neutral");
    expect(out.verdict).toBe("unverified");
    expect(out.confidence).toBe(0);
    const receipt = out.receipt as Record<string, any>;
    expect(String(receipt?.receipt_id)).toMatch(/^rcpt_/);
    expect(receipt?.upstream_url).toBe("no upstream read (input did not resolve to a GitHub ref)");
    expect(f).not.toHaveBeenCalled();
    expect(saveReceipt).toHaveBeenCalledTimes(1);
    const evidence = evidenceOf();
    expect(evidence).toContain(sha256Hex("abcdef1"));
    expect(evidence).toContain('"patch_input_class":"sha_only"');
    expect(evidence).not.toContain('"patch":"abcdef1"');
  });

  it("CROSS_CHAIN_STATE fails the refusal when its receipt cannot be stored", async () => {
    vi.mocked(saveReceipt).mockRejectedValueOnce(new Error("storage down"));
    await expect(handleCrossChainState({ reference: "4NwXq7JgZ9AbcD123base58Signature", chains: "solana" }))
      .rejects.toMatchObject({ code: "RECEIPT_PERSIST_FAILED" });
  });

  it("CODE_PATCH_VERIFY fails the refusal when its receipt cannot be stored", async () => {
    vi.mocked(saveReceipt).mockRejectedValueOnce(new Error("storage down"));
    await expect(handleCodePatchVerify({ patch: "abcdef1" }))
      .rejects.toMatchObject({ code: "RECEIPT_PERSIST_FAILED" });
  });
});
