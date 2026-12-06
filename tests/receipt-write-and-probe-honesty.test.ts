import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Storage fails on demand: B1 is about what the handler serves when the write throws, and B2 is about what the
 *  stored evidence says, so the mock has to do both. */
let failWrite = false;
vi.mock("../src/core/storage", () => ({
  saveReceipt: vi.fn(async () => { if (failWrite) throw new Error("disk full"); }),
}));
import { saveReceipt } from "../src/core/storage";
import { handleReserveAttestation } from "../src/handlers/reserveAttestation";
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
import { CHAIN_RPCS } from "../src/config/chains";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); failWrite = false; });

const decBody = readFileSync(join(__dirname, "fixtures/reserve-attestation/wbtc-decimals-blastapi.json"), "utf8");
const roundBody = readFileSync(join(__dirname, "fixtures/reserve-attestation/wbtc-round-blastapi.json"), "utf8");
const rpcs = CHAIN_RPCS.ethereum;

/** A healthy three-leg PoR feed: every leg answers both selectors. */
function stubHealthyFeed(): void {
  vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
    const data = JSON.parse(String(init?.body ?? "{}")).params?.[0]?.data;
    return new Response(data === "0x313ce567" ? decBody : roundBody);
  });
}

describe("a storage failure never costs the answer", () => {
  it("a reserve we did read is served with its number when the receipt write throws", async () => {
    stubHealthyFeed();
    failWrite = true;
    const out = (await handleReserveAttestation({ asset: "WBTC" })) as Record<string, unknown>;
    // The number is the answer and the receipt is its evidence: a disk error must not turn a good reserve into a 5xx.
    expect(typeof out.attested_reserve).toBe("number");
    expect(out.attested_reserve).toBe(116144745100);
    expect(out.receipt_status).toBe("persist_failed");
    const receipt = out.receipt as Record<string, unknown>;
    expect(receipt.receipt_id).toBeUndefined();
    expect(receipt.audit_url).toBeUndefined();
    expect(String(out.source)).toContain("could not be persisted");
  });
});

describe("a stage that never ran reports no count", () => {
  it("a failed sanctions fetch stores probe_errors null, not zero", async () => {
    // Only the sanctions leg fails; the locator never runs, so there is no probe error count to report.
    vi.stubGlobal("fetch", async (url: unknown) => {
      if (String(url).includes("ofac.treas.gov")) return new Response("upstream error", { status: 503 });
      throw new Error("unexpected call: the locator must not run without screening");
    });
    const out = (await handleTransactionRisk({ transaction: "0x" + "7a".repeat(32) })) as Record<string, unknown>;
    expect(out.reason_code).toBe("SANCTIONS_UNAVAILABLE");
    expect(out.risk_level).toBeNull();
    const evidence = JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1]));
    expect(evidence.probe_errors).toBeNull();
    expect(evidence.scope).toContain("no chain was settled");
    // The class bucket is omitted rather than claiming "0 errors" about a measurement that did not happen.
    expect(JSON.stringify(out)).not.toContain('"probe_errors_bucket"');
  });
});
