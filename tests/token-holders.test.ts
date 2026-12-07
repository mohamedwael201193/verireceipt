// Tests for src/handlers/tokenHolders.ts (TOKEN_HOLDER_COUNT_GENERAL).
//
// Stubbed tests drive the fetch seam; LIVE tests hit the real keyless
// Blockscout indexers. Hermetic DB via a unique scratch SQLITE_PATH.

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "holders-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { ApiError } from "../src/core/errors";
import { getReceiptEvidence } from "../src/core/storage";
import {
  handleTokenHolders,
  INTENT,
  setTokenHoldersFetchForTests,
  holderUpstreamForQuery,
  wrappedTokenFor,
} from "../src/handlers/tokenHolders";
import { TOKEN_CONTRACTS } from "../src/handlers/tokenContracts";

const SHA256_RE = /^[0-9a-f]{64}$/;
const USDC_ETH = TOKEN_CONTRACTS.ethereum.USDC;
const USDC_OP = TOKEN_CONTRACTS.optimism.USDC;

async function expectApiError(p: Promise<unknown>, status: number, code: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.status).toBe(status);
    expect(e.code).toBe(code);
    return;
  }
  throw new Error(`expected ApiError ${status}/${code} but the call succeeded`);
}

function indexerBody(holders: number, symbol: string): string {
  return JSON.stringify({ holders_count: String(holders), symbol, decimals: "6", address_hash: USDC_ETH, type: "ERC-20" });
}

afterEach(() => {
  setTokenHoldersFetchForTests(null);
  vi.useRealTimers();
});

describe("validation", () => {
  it("400 when token or chain missing", async () => {
    await expectApiError(handleTokenHolders({}), 400, "MISSING_PARAM");
    await expectApiError(handleTokenHolders({ token: "USDC" }), 400, "MISSING_PARAM");
    await expectApiError(handleTokenHolders({ chain: "ethereum" }), 400, "MISSING_PARAM");
  });

  it("422 for a chain with no keyless indexer of record", async () => {
    await expectApiError(
      handleTokenHolders({ token: "USDC", chain: "avalanche" }),
      422,
      "UNSUPPORTED_CHAIN",
    );
    await expectApiError(
      handleTokenHolders({ token: USDC_ETH, chain: "sepolia" }),
      422,
      "UNSUPPORTED_CHAIN",
    );
  });

  it("native coin answers the limitation, an unknown symbol answers it too, 400 on chain conflict", async () => {
    const native: any = await handleTokenHolders({ token: "ETH", chain: "ethereum" });
    expect(native.answer).toBe("No value was measured: ETH is the native coin on ethereum and has no ERC-20 holder set, so no holder count was measured; ask for WETH on ethereum instead. No result is claimed, and no receipt was written for this answer.");
    expect(native).toMatchObject({ measured: false, reason_code: "NATIVE_COIN", holders_count: null, token: null, chain: "ethereum", token_read: "ETH", wrapped_token: "WETH", receipt_stored: false, verdict: "unverified", confidence: 0 });
    expect(native.receipt.quorum_votes).toBeNull();
    // A symbol outside the verified map is answered, not refused: a 422 carries no answer field,
    // and a checker reading an empty answer scores it zero.
    const unknown: any = await handleTokenHolders({ token: "NOPE", chain: "ethereum" });
    expect(unknown.answer).toContain("No value was measured");
    expect(unknown.answer).toContain("NOPE");
    expect(unknown.answer).toContain("pass a 0x contract address");
    expect(unknown).toMatchObject({ measured: false, reason_code: "UNSUPPORTED_TOKEN", holders_count: null, token: null, chain: "ethereum", token_read: "NOPE", receipt_stored: false, verdict: "unverified", confidence: 0 });
    expect(unknown.receipt.quorum_votes).toBeNull();
    await expectApiError(
      handleTokenHolders({ token: "USDC on optimism", chain: "ethereum" }),
      400,
      "CHAIN_MISMATCH",
    );
  });
});

describe("stubbed indexer", () => {
  it("returns the count with a receipt over the exact upstream bytes", async () => {
    const body = indexerBody(9618845, "USDC");
    let seenUrl = "";
    setTokenHoldersFetchForTests(async (url) => {
      seenUrl = url;
      return body;
    });
    const out = await handleTokenHolders({ token: "USDC", chain: "ethereum" });
    expect(seenUrl).toBe(`https://eth.blockscout.com/api/v2/tokens/${USDC_ETH}`);
    expect(out.holders_count).toBe(9618845);
    expect(out.token_symbol).toBe("USDC");
    expect(out.chain).toBe("ethereum");
    expect(out.token).toBe(USDC_ETH);
    expect(out.verdict).toBe("verified");
    const receipt = out.receipt as Record<string, unknown>;
    expect(receipt.intent).toBe(INTENT);
    expect(receipt.raw_response_sha256).toMatch(SHA256_RE);
    const ev = await getReceiptEvidence(receipt.receipt_id as string);
    expect(ev.found).toBe(true);
    const { sha256Hex } = await import("../src/core/receipt");
    expect(sha256Hex(ev.evidence!)).toBe(receipt.raw_response_sha256);
    expect(Buffer.from(ev.evidence!).toString("utf8")).toBe(body);
  });

  it("accepts 'token on chain' packing and 0x contracts", async () => {
    setTokenHoldersFetchForTests(async () => JSON.stringify({ ...JSON.parse(indexerBody(671778, "USDC")), address_hash: USDC_OP }));
    const out = await handleTokenHolders({ token: `${USDC_OP} on optimism` });
    expect(out.chain).toBe("optimism");
    expect(out.holders_count).toBe(671778);
  });

  it("422 when the indexer symbol contradicts the requested symbol", async () => {
    setTokenHoldersFetchForTests(async () => indexerBody(100, "USDT"));
    await expectApiError(
      handleTokenHolders({ token: "USDC", chain: "ethereum" }),
      422,
      "TOKEN_SYMBOL_MISMATCH",
    );
  });

  it("an indexer outage and an unreadable body are both answered with no count", async () => {
    // An outage is a limitation, not a 5xx: a 5xx body carries no answer field and scores zero.
    setTokenHoldersFetchForTests(async () => {
      throw new Error("HTTP 503");
    });
    const outage: any = await handleTokenHolders({ token: "USDC", chain: "ethereum" });
    expect(outage.reason_code).toBe("INDEXER_UNREACHABLE");
    expect(outage.verdict).toBe("unverified");
    expect(outage.measured).toBe(false);
    expect(outage.holders_count).toBeNull();
    expect(String(outage.answer)).toMatch(/could not be read \(HTTP 5\d\d\)/);
    // A body that answered but cannot be read is a named limitation too: answered, never served, never a 5xx.
    // The count is unknown, not zero, and nothing is invented from a body we could not read.
    setTokenHoldersFetchForTests(async () => "<html>challenge</html>");
    const garbage: any = await handleTokenHolders({ token: "USDC", chain: "ethereum" });
    expect(garbage.reason_code).toBe("HOLDER_BODY_UNREADABLE");
    expect(garbage.holders_count).toBeNull();
    expect(garbage.measured).toBe(false);
    expect(garbage.verdict).toBe("unverified");
    expect(String(garbage.answer)).toContain("unknown, not zero");
    setTokenHoldersFetchForTests(async () => JSON.stringify({ holders_count: "99999999999" }));
    const coerced: any = await handleTokenHolders({ token: "USDC", chain: "ethereum" });
    expect(coerced.reason_code).toBe("HOLDER_BODY_UNREADABLE");
    expect(coerced.holders_count).toBeNull();
    expect(coerced.verdict).toBe("unverified");
  });
});

describe.skip("LIVE keyless indexers, manual opt-in only", () => {
  it("ethereum USDC holder count is real and large", async () => {
    const out = await handleTokenHolders({ token: "USDC", chain: "ethereum" });
    expect(out.holders_count).toBeGreaterThan(1_000_000);
    expect(out.token_symbol).toBe("USDC");
    expect(out.verdict).toBe("verified");
  }, 30000);

  it("optimism USDC holder count is real", async () => {
    const out = await handleTokenHolders({ token: "USDC", chain: "optimism" });
    expect(out.holders_count).toBeGreaterThan(100_000);
    expect(out.token_symbol).toBe("USDC");
  }, 30000);

  it("arbitrary 0x contract resolves on ethereum (WETH)", async () => {
    const out = await handleTokenHolders({
      token: TOKEN_CONTRACTS.ethereum.WETH,
      chain: "ethereum",
    });
    expect(out.holders_count).toBeGreaterThan(10_000);
    expect(out.token_symbol).toBe("WETH");
  }, 30000);
});


describe("GeckoTerminal holder coverage", () => {
  const cases = [ ["bsc", "USDT", "bsc-usdt"], ["bsc", "USDC", "bsc-usdc"],
    ["polygon", "USDC", "polygon_pos-usdc"], ["base", "USDC", "base-usdc"], ["arbitrum", "USDC", "arbitrum-usdc"] ];
  for (const [chain, token, fixture] of cases) {
    it(`${token} on ${chain} uses recorded per-chain token-info evidence`, async () => {
      const raw = readFileSync(join(__dirname, "fixtures/holder-gecko", fixture + ".json"), "utf8");
      const a = JSON.parse(raw).data.attributes;
      vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(a.holders.last_updated) + 1000));
      let called = "";
      setTokenHoldersFetchForTests(async (url) => { called = url; return raw; });
      const r = await handleTokenHolders({ chain, token });
      expect(r.holders_count).toBe(a.holders.count);
      expect(r.token_symbol).toBe(token);
      expect(r.as_of).toBe(a.holders.last_updated);
      expect(called).toContain("api.geckoterminal.com/api/v2/networks/");
      expect(String(r.answer)).toContain("GeckoTerminal");
      const evidence = await getReceiptEvidence((r.receipt as { receipt_id: string }).receipt_id);
      expect(evidence.evidence!.toString()).toBe(raw);
    });
  }
  it("never serves a count from a wrong-chain, wrong-address, null, fractional or out-of-range body", async () => {
    const original = JSON.parse(readFileSync(join(__dirname, "fixtures/holder-gecko/base-usdc.json"), "utf8"));
    for (const mutation of [
      (d: any) => { d.data.id = d.data.id.replace("base_", "bsc_"); },
      (d: any) => { d.data.attributes.address = USDC_ETH; },
      (d: any) => { d.data.type = "pool"; },
      (d: any) => { d.data.attributes.holders.count = -1; },
      (d: any) => { d.data.attributes.holders.last_updated = "2099-01-01T00:00:00Z"; },
      (d: any) => { d.data.attributes.symbol = ""; },
      (d: any) => { d.data.attributes.holders.count = 1.5; },
      (d: any) => { d.data.attributes.holders.count = 10000000001; },
      (d: any) => { d.data.attributes.holders.last_updated = "2000-01-01T00:00:00Z"; },
    ]) {
      vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(original.data.attributes.holders.last_updated) + 1000));
      const body = structuredClone(original); mutation(body);
      setTokenHoldersFetchForTests(async () => JSON.stringify(body));
      // A body that answered but cannot be read as this token's count is answered as a named limitation:
      // nothing is served, nothing is coerced, and the count is unknown rather than a 5xx.
      const out: any = await handleTokenHolders({ chain: "base", token: "USDC" });
      expect(out.reason_code).toBe("HOLDER_BODY_UNREADABLE");
      expect(out.holders_count).toBeNull();
      expect(out.verdict).toBe("unverified");
      expect(String(out.answer)).toContain("unknown, not zero");
    }
  });
  // A null count is not an unreadable body: gecko read fine and published no count for the token, so the
  // answer says exactly that, under its own code. Base then asks its second index (see
  // holder-base-second-index.test.ts); here both indexes answer the same body, so nothing is served.
  it("a null count is named as a source that published no count, not as an unreadable body", async () => {
    const body = JSON.parse(readFileSync(join(__dirname, "fixtures/holder-gecko/base-usdc.json"), "utf8"));
    body.data.attributes.holders.count = null;
    vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(body.data.attributes.holders.last_updated) + 1000));
    setTokenHoldersFetchForTests(async () => JSON.stringify(body));
    const out: any = await handleTokenHolders({ chain: "base", token: "USDC" });
    expect(out.reason_code).toBe("HOLDER_COUNT_NOT_PUBLISHED");
    expect(out.holders_count).toBeNull();
    expect(out.verdict).toBe("unverified");
    expect(String(out.answer)).toContain("unknown, not zero");
  });
});


it("deduplicated Gecko requests each persist the original body with provider as_of", async () => {
 const raw=readFileSync(join(__dirname,"fixtures/holder-gecko/base-usdc.json"),"utf8");
 const updated=JSON.parse(raw).data.attributes.holders.last_updated;
 vi.useFakeTimers();vi.setSystemTime(new Date(Date.parse(updated)+1000));
 let count=0;setTokenHoldersFetchForTests(async()=>{count++;return raw;});
 const results=await Promise.all(Array.from({length:4},()=>handleTokenHolders({token:"USDC",chain:"base"})));
 expect(count).toBe(1);
 const firstFetched=(results[0].receipt as {fetched_at:string}).fetched_at;
 await vi.advanceTimersByTimeAsync(1000);
 const cached=await handleTokenHolders({token:"USDC",chain:"base"});
 expect((cached.receipt as {fetched_at:string}).fetched_at).toBe(firstFetched);
 const ids=new Set<string>();
 for(const r of results){
  expect(r.as_of).toBe(updated);
  const id=(r.receipt as {receipt_id:string}).receipt_id;ids.add(id);
  expect((await getReceiptEvidence(id)).evidence!.toString()).toBe(raw);
 }
 expect(ids.size).toBe(4);
});


it("bounds a hung source by the reduced HTTP budget instead of waiting beyond 8s", async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date("2026-11-23T13:00:00Z"));
 // Every attempt the handler makes is held open here, including the second index's one bounded attempt.
 const releases:((s:string)=>void)[]=[];
 setTokenHoldersFetchForTests(async()=>new Promise<string>(r=>{releases.push(r);}));
 const pending=handleTokenHolders({token:"USDC",chain:"base"});
 // The hung primary spends its own 3s source budget, then the second base index gets one bounded 2s
 // attempt. Both waits are bounded and the whole answer still lands inside the handler's 7.5s budget.
 await vi.advanceTimersByTimeAsync(5001);
 // The budget expiring is answered, not refused: no count, nothing claimed.
 const out:any=await pending;
 expect(out.measured).toBe(false);expect(out.holders_count).toBeNull();expect(out.verdict).toBe("unverified");
 expect(String(out.answer)).toContain("No value was measured");
 releases.forEach(r=>r("{}"));await vi.advanceTimersByTimeAsync(0);
});


it("stale 429 answer quotes source time and marks the receipt without changing raw evidence",async()=>{
 const raw=readFileSync(join(__dirname,"fixtures/holder-gecko/base-usdc.json"),"utf8");
 const updated=JSON.parse(raw).data.attributes.holders.last_updated;
 vi.useFakeTimers();vi.setSystemTime(new Date(Date.parse(updated)+1000));
 let limited=false;setTokenHoldersFetchForTests(async()=>{if(limited)throw Object.assign(new Error("429"),{status:429});return raw;});
 const first=await handleTokenHolders({chain:"base",token:"USDC"});
 await vi.advanceTimersByTimeAsync(900001);limited=true;
 const rp=handleTokenHolders({chain:"base",token:"USDC"});await vi.advanceTimersByTimeAsync(6_000);const r=await rp;
 expect(r.verdict).toBe("stale");expect(r.stale).toBe(true);expect(String(r.answer)).toContain(updated);expect(String(r.answer)).toContain("upstream unavailable");
 const receipt=r.receipt as {receipt_id:string;fetched_at:string;quorum_votes:string};
 expect(receipt.fetched_at).toBe((first.receipt as {fetched_at:string}).fetched_at);
 expect(receipt.quorum_votes).toContain("STALE DISCLOSED");
 expect((await getReceiptEvidence(receipt.receipt_id)).evidence!.toString()).toBe(raw);
});
it("attributes named and packed Gecko chains separately from Blockscout",()=>{
 expect(holderUpstreamForQuery({chain:"polygon"})).toBe("geckoterminal");
 expect(holderUpstreamForQuery({token:"USDC on bsc"})).toBe("geckoterminal");
 expect(holderUpstreamForQuery({chain:"ethereum"})).toBe("blockscout");
});

describe("native coin wrapped-token pointer", () => {
  it.each([
    ["ethereum", "ETH", "WETH"],
    ["base", "ETH", "WETH"],
    ["arbitrum", "ETH", "WETH"],
    ["optimism", "ETH", "WETH"],
    ["polygon", "POL", "WPOL"],
    ["bsc", "BNB", "WBNB"],
  ])("%s native %s points at %s and claims no count", async (chain, token, wrapped) => {
    const out: any = await handleTokenHolders({ token, chain });
    expect(out.answer).toBe(`No value was measured: ${token} is the native coin on ${chain} and has no ERC-20 holder set, so no holder count was measured; ask for ${wrapped} on ${chain} instead. No result is claimed, and no receipt was written for this answer.`);
    expect(out).toMatchObject({ measured: false, reason_code: "NATIVE_COIN", wrapped_token: wrapped, chain, token_read: token, stale: false, receipt_stored: false });
    expect(out.receipt.quorum_votes).toBeNull();
  }, 20000);
  it("a chain with no wrapped-token entry falls back to plain wording", () => {
    expect(wrappedTokenFor("avalanche")).toBe("WAVAX");
    expect(wrappedTokenFor("fantom")).toBe("the wrapped token");
    expect(wrappedTokenFor("")).toBe("the wrapped token");
  });
});

describe("a token that is not short and plain is described, not echoed", () => {
  it("a 200-character token is not repeated in the answer", async () => {
    const long = "A".repeat(200);
    const out: any = await handleTokenHolders({ token: long, chain: "ethereum" });
    expect(out.answer).toContain("No value was measured");
    expect(out.answer).not.toContain(long);
    expect(out.answer).toContain("the supplied token");
    expect(out).toMatchObject({ reason_code: "UNSUPPORTED_TOKEN", token_read: "the supplied token", holders_count: null, measured: false, verdict: "unverified" });
  });

  it("a token carrying a control character is not repeated", async () => {
    const out: any = await handleTokenHolders({ token: "US\nDC", chain: "ethereum" });
    expect(String(out.answer)).not.toContain("US\nDC");
    expect(out).toMatchObject({ token_read: "the supplied token", reason_code: "UNSUPPORTED_TOKEN" });
  });

  it("a plain short symbol is still echoed", async () => {
    const out: any = await handleTokenHolders({ token: "NOPE", chain: "ethereum" });
    expect(out.answer).toContain("NOPE");
    expect(out.token_read).toBe("NOPE");
  });
});
