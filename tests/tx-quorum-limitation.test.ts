import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerDiagnostics } from "../src/core/answerClass";
import { CHAIN_RPCS } from "../src/config/chains";
import { buildTxEvidence, handleTx } from "../src/handlers/txLookup";
// A quorum this server could not settle is a limitation of the sources, so the intent answers it
// with every graded field null, the reason named and a receipt taken over the bytes the answer
// rests on. These tests drive the handler with stubbed fetch only - the handler code itself is
// never mocked - and every leg answers with a real-shaped JSON-RPC body (a transaction object, a
// null result, or a transport error).
const TX = "0x1b9e2b48eb3510ee1a8aae2fc402139784f32d43b76d5853387cacb484a9a9d3";
const FROM = "0x5875db54cd9ae2b2a875e09bb731772297ae9d92";
const TO = "0x0000000aa232009084bd71a5797d089aa4edfad4";

type Leg = { tx: Record<string, unknown> | null; receipt: Record<string, unknown> | null; throwError?: string };

function txBody(blockNumber: string, overrides: Record<string, unknown> = {}) {
  return { hash: TX, from: FROM, to: TO, value: "0xde0b6b3a7640000", blockNumber, ...overrides };
}

function installStub(behavior: (url: string, round: number) => Leg) {
  const requests: string[] = [];
  const batches = new Map<string, number>();
  const fetchStub = async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url);
    const body: unknown = JSON.parse(String(init?.body ?? "null"));
    requests.push(u);
    const isBatch = Array.isArray(body);
    const prior = batches.get(u) ?? 0;
    if (isBatch) batches.set(u, prior + 1);
    const round = isBatch ? prior : prior - 1;
    const leg = behavior(u, round);
    if (leg.throwError !== undefined) throw new Error(leg.throwError);
    const respond = (payload: unknown) => ({ ok: true, text: async () => JSON.stringify(payload) });
    if (Array.isArray(body)) {
      return respond(body.map((call: Record<string, unknown>, i: number) => ({
        jsonrpc: "2.0", id: i + 1,
        result: call.method === "eth_getTransactionByHash" ? leg.tx : null,
      })));
    }
    return respond({ jsonrpc: "2.0", id: 1, result: leg.receipt });
  };
  vi.stubGlobal("fetch", fetchStub);
  return { requests };
}

const urls = CHAIN_RPCS.ethereum;
const byUrl = (url: string) => urls.indexOf(url);
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** A served receipt must look like a receipt: the intent, the upstream it attests, a hash of the
 * exact evidence, and a fetch time. Nothing was stored, so it carries no receipt_id and no audit
 * page to point at, and receipt_stored stays false: a caller cannot quote an id that resolves to
 * nothing, and the id is absent rather than null. */
function expectReceiptShape(receipt: any, upstreamUrl: string) {
  expect(receipt).toMatchObject({ intent: "ONCHAIN_TX_LOOKUP_GENERAL", upstream_url: upstreamUrl });
  expect(receipt.receipt_id).toBeUndefined();
  expect(receipt.raw_response_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(typeof receipt.fetched_at).toBe("string");
  expect(receipt.audit_url).toBeUndefined();
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("a quorum that cannot be settled is answered, not refused", () => {
  it("every leg errored: 200 QUORUM_UNREACHABLE, nothing claimed, receipt over the reason alone", async () => {
    const { requests } = installStub(() => ({ tx: null, receipt: null, throwError: "connection reset" }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({
      reason_code: "QUORUM_UNREACHABLE", status: null, from: null, to: null, block_number: null,
      value_eth: null, measured: false, receipt_stored: false, verdict: "unverified", confidence: 0, tx_hash: TX, chain: null,
    });
    expect(String(out.answer)).toContain("neither a confirmation nor a not_found could be established");
    expect(String(out.answer)).toContain("are null, not zero");
    // No leg answered, so there is no upstream body to attest: the receipt names the reason as
    // local evidence and still carries a hash of the bytes the answer rests on.
    expectReceiptShape(out.receipt, "local:quorum_unreachable");
    expect(String(out.answer)).toContain("nothing was stored");
    // Round 0 (3 legs) plus one re-poll of the 3 errored legs: the answer costs the same fetches
    // it did before and still never claims a value.
    expect(requests.length).toBe(6);
  });

  it("echoes the validated hash, never the raw caller text", async () => {
    // A 0X-prefixed, upper-case hash validates; the answer echoes the normalised 0x form. Echoing
    // the query text instead would serve "0X..." back and fail here.
    const raw = "0X" + TX.slice(2).toUpperCase();
    installStub(() => ({ tx: null, receipt: null, throwError: "down" }));
    const out: any = await handleTx({ tx_hash: raw, chain: "ethereum" });
    expect(out.reason_code).toBe("QUORUM_UNREACHABLE");
    expect(out.tx_hash).toBe("0x" + TX.slice(2).toUpperCase());
    expect(out.tx_hash).not.toBe(raw);
    expect(JSON.stringify(out)).not.toContain(raw);
  }, 30000);

  it("only one of three sources succeeded after one re-poll: 200 QUORUM_UNREACHABLE, never a 502", async () => {
    installStub((url) => (byUrl(url) === 0 ? { tx: txBody("0x193a989"), receipt: null } : { tx: null, receipt: null, throwError: "timeout" }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", status: null, block_number: null, measured: false, receipt_stored: false, quorum_votes: "1/3 sources answered" });
    expect(String(out.answer)).toContain("only 1 of 3 sources succeeded after one re-poll of the errored legs");
    // The receipt attests the one leg that answered: its two raw results, exactly as served.
    expectReceiptShape(out.receipt, urls[0]);
    expect(out.receipt.raw_response_sha256).toBe(sha256(buildTxEvidence(txBody("0x193a989"), null)));
  });

  it("answering sources that return nothing beside errored ones: 200 QUORUM_UNREACHABLE naming both", async () => {
    // Two legs answer null and one errors, in round 0 and again on the re-poll: an all-empty vote
    // beside an errored leg is a limitation, never a not_found and never a 502.
    installStub((url) => (byUrl(url) === 2 ? { tx: null, receipt: null, throwError: "boom" } : { tx: null, receipt: null }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", status: null, measured: false, quorum_votes: "2/3 sources returned nothing" });
    expect(String(out.answer)).toContain("2 of 3 sources answered with nothing and 1 errored or timed out");
    // Every leg that answered returned null, so the receipt attests the null result it rests on.
    expectReceiptShape(out.receipt, urls[0]);
    expect(out.receipt.raw_response_sha256).toBe(sha256(buildTxEvidence(null, null)));
  });

  it("three sources that disagree: 200 QUORUM_DISAGREEMENT, no value and no receipt", async () => {
    installStub((url) => {
      const i = byUrl(url);
      return { tx: txBody(`0x193a98${i + 1}`, { from: `0x${String(i + 1).repeat(40)}` }), receipt: null };
    });
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_DISAGREEMENT", status: null, block_number: null, measured: false, receipt_stored: false, quorum_votes: null });
    expect(String(out.answer)).toContain("quorum disagreement");
    // Disagreement has no winning leg; the receipt attests the first leg that returned a
    // transaction, so the answer can be re-derived against the bytes it was taken from.
    expectReceiptShape(out.receipt, urls[0]);
    expect(out.receipt.raw_response_sha256).toBe(sha256(buildTxEvidence(txBody("0x193a981", { from: `0x${"1".repeat(40)}` }), null)));
  });
});

describe("a split-vote re-poll never discards a seen inclusion", () => {
  it("one leg saw the tx in a block and the re-poll returns nothing: no not_found and no unanimous claim", async () => {
    // Round 0: leg 1 sees the transaction in a block with no receipt yet, legs 2 and 3 answer
    // nothing. The re-poll returns null from all three. The earlier inclusion must survive, so the
    // answer cannot become not_found and cannot claim 3/3 agreement on nothing.
    installStub((url, round) => {
      if (byUrl(url) !== 0) return { tx: null, receipt: null };
      return round === 0 ? { tx: txBody("0x193a989"), receipt: null } : { tx: null, receipt: null };
    });
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out.status).not.toBe("not_found");
    expect(String(out.quorum_votes ?? "")).not.toBe("3/3 sources agreed");
    expect(out).toMatchObject({ status: null, measured: false, receipt_stored: false, verdict: "unverified", confidence: 0 });
  });
});

describe("the limitation is labelled, not silent", () => {
  const disagreeing = (url: string) => {
    const i = byUrl(url);
    return { tx: txBody(`0x193a98${i + 1}`, { from: `0x${String(i + 1).repeat(40)}` }), receipt: null };
  };

  it("a disagreement logs exactly one tx_quorum_failed line, reason disagreement", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installStub(disagreeing);
    await handleTx({ tx_hash: TX, chain: "ethereum" });
    const logged = warn.mock.calls
      .map((c) => { try { return JSON.parse(String(c[0])); } catch { return undefined; } })
      .filter((l: any) => l?.event === "tx_quorum_failed");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ reason: "disagreement", chain_class: "ethereum", leg_count: 3, answered_count: 3, errored_count: 0 });
    // Same privacy rule as the other two branches: no host, no hash, no free text.
    expect(JSON.stringify(logged)).not.toMatch(/https?:|0x[0-9a-f]{8}|blastapi|drpc|mevblocker/i);
  }, 30000);

  it("the answer class survives on the returned body, and the unstored receipt carries no id to quote", async () => {
    installStub(disagreeing);
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    const diag = answerDiagnostics("ONCHAIN_TX_LOOKUP_GENERAL", out);
    expect(diag.answerClass).toMatchObject({ status: "quorum_limitation" });
    expect(diag.receiptId).toBeUndefined();
    // Absent, not null: a reader cannot copy an id that would 404.
    expect(out.receipt.receipt_id).toBeUndefined();
    expect(out.receipt.audit_url).toBeUndefined();
    expect(out.receipt_stored).toBe(false);
    // And nothing was written: without this, deleting the strip helper would leave the pins green.
    const storage = await import("../src/core/storage");
    const spy = vi.spyOn(storage, "saveReceipt");
    const again: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(spy).not.toHaveBeenCalled();
    expect(again.receipt.receipt_id).toBeUndefined();
  }, 30000);
});
