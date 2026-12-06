import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/asset-reserve-limitation-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
import { handleReserveAttestation } from "../src/handlers/reserveAttestation";
import { CHAIN_RPCS } from "../src/config/chains";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

const decBody = readFileSync(join(__dirname, "fixtures/reserve-attestation/wbtc-decimals-blastapi.json"), "utf8");
const roundBody = readFileSync(join(__dirname, "fixtures/reserve-attestation/wbtc-round-blastapi.json"), "utf8");
const RPCS = CHAIN_RPCS.ethereum;

/** The PoR read with only some legs answering: `answering` URLs return the real bodies, the rest are dead. */
function stubLegs(answering: string[]): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    if (!answering.includes(String(url))) throw new Error("rpc leg unreachable");
    return new Response(String(url) === RPCS[0] && answering.length ? decBody : roundBody);
  });
}
/** Only the first leg answers, for both selectors. */
function stubOneLeg(): void {
  const only = RPCS[0];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    if (String(url) !== only) throw new Error("rpc leg unreachable");
    const data = JSON.parse(String(init?.body ?? "{}")).params?.[0]?.data;
    return new Response(data === "0x313ce567" ? decBody : roundBody);
  });
}

describe("ASSET_RESERVE when the quorum cannot be read", () => {
  it("one answering leg of three answers 200 with the limitation, naming the legs", async () => {
    stubOneLeg();
    const out = (await handleReserveAttestation({ asset: "WBTC" })) as Record<string, unknown>;
    // A 502 scores nothing and counts toward taking the intent out; a 200 that says what could not be read does not
    // assert a reserve it never measured, so every field that would is null.
    expect(out.attested_reserve).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_QUORUM_UNREACHABLE");
    expect(out.legs_answered).toEqual([RPCS[0]]);
    expect((out.legs_failed as string[]).sort()).toEqual(RPCS.slice(1).sort());
    expect(out.legs_total).toBe(3);
    const answer = String(out.answer);
    expect(answer).toContain("fewer than two of 3 ethereum RPC legs returned");
    expect(answer).toContain("null, not zero");
    // The receipt is real and resolves: an id that resolves to nothing would assert a stored artifact that is not there.
    const receipt = out.receipt as Record<string, unknown>;
    expect(receipt.upstream_url).toBe("local:asset-reserve-limitation");
    const stored = await getReceiptEvidence(String(receipt.receipt_id));
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain("legs_failed");
  });

  it("legs that hang are cut by the request ceiling and say the budget expired", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", async () => new Promise<Response>(() => {}));
    const pending = handleReserveAttestation({ asset: "WBTC" });
    await vi.advanceTimersByTimeAsync(9000);
    const out = (await pending) as Record<string, unknown>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(String(out.answer)).toContain("9000 ms request budget expired");
    expect(out.attested_reserve).toBeNull();
  });

});
