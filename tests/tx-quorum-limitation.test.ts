import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAIN_RPCS } from "../src/config/chains";
import { handleTx } from "../src/handlers/txLookup";
// A quorum this server could not settle is a limitation of the sources, so the intent answers it
// with every graded field null, the reason named and no receipt. These tests drive the handler with
// stubbed fetch only - the handler code itself is never mocked - and every leg answers with a
// real-shaped JSON-RPC body (a transaction object, a null result, or a transport error).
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
afterEach(() => vi.unstubAllGlobals());

describe("a quorum that cannot be settled is answered, not refused", () => {
  it("every leg errored: 200 QUORUM_UNREACHABLE with nothing claimed and no receipt", async () => {
    const { requests } = installStub(() => ({ tx: null, receipt: null, throwError: "connection reset" }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({
      reason_code: "QUORUM_UNREACHABLE", status: null, from: null, to: null, block_number: null,
      value_eth: null, measured: false, receipt_stored: false, verdict: "unverified", confidence: 0, tx_hash: null, chain: null,
    });
    expect(String(out.answer)).toContain("neither a confirmation nor a not_found could be established");
    expect(String(out.answer)).toContain("are null, not zero");
    expect(out.receipt).toBeNull();
    // Round 0 (3 legs) plus one re-poll of the 3 errored legs: the answer costs the same fetches
    // it did before and still never claims a value.
    expect(requests.length).toBe(6);
  });

  it("only one of three sources succeeded after one re-poll: 200 QUORUM_UNREACHABLE, never a 502", async () => {
    installStub((url) => (byUrl(url) === 0 ? { tx: txBody("0x193a989"), receipt: null } : { tx: null, receipt: null, throwError: "timeout" }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", status: null, block_number: null, measured: false, receipt_stored: false, quorum_votes: "1/3 sources answered" });
    expect(String(out.answer)).toContain("only 1 of 3 sources succeeded after one re-poll of the errored legs");
  });

  it("answering sources that return nothing beside errored ones: 200 QUORUM_UNREACHABLE naming both", async () => {
    // Two legs answer null and one errors, in round 0 and again on the re-poll: an all-empty vote
    // beside an errored leg is a limitation, never a not_found and never a 502.
    installStub((url) => (byUrl(url) === 2 ? { tx: null, receipt: null, throwError: "boom" } : { tx: null, receipt: null }));
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", status: null, measured: false, quorum_votes: "2/3 sources returned nothing" });
    expect(String(out.answer)).toContain("all 2 answering sources returned nothing while 1 source(s) errored or timed out");
  });

  it("three sources that disagree: 200 QUORUM_DISAGREEMENT, no value and no receipt", async () => {
    installStub((url) => {
      const i = byUrl(url);
      return { tx: txBody(`0x193a98${i + 1}`, { from: `0x${String(i + 1).repeat(40)}` }), receipt: null };
    });
    const out: any = await handleTx({ tx_hash: TX, chain: "ethereum" });
    expect(out).toMatchObject({ reason_code: "QUORUM_DISAGREEMENT", status: null, block_number: null, measured: false, receipt_stored: false, quorum_votes: null });
    expect(String(out.answer)).toContain("quorum disagreement");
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
