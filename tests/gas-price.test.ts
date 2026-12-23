// Tests for src/handlers/gasPrice.ts (GAS_PRICE_GENERAL).
//
// Stubbed tests drive global fetch (the handler's rpcCall uses it) so
// agreement, split-vote and outage paths are deterministic. The LIVE
// tests at the bottom call the real handler against the real keyless
// public RPCs from src/config/chains.ts — no mocks anywhere in handler
// code.
//
// Hermetic DB: SQLITE_PATH points at a unique scratch dir per run
// (mkdtemp under <repo>/../tmp, never /tmp and never ./data).

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "gas-price-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { ApiError } from "../src/core/errors";
import { sha256Hex } from "../src/core/receipt";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";
import { handleGasPrice, INTENT } from "../src/handlers/gasPrice";
import { resetGasContextBudgetForTests } from "../src/handlers/gasFeeContext";

const SHA256_RE = /^[0-9a-f]{64}$/;

async function expectApiError(
  p: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    const apiErr = err as ApiError;
    expect(apiErr.status).toBe(status);
    expect(apiErr.code).toBe(code);
    return;
  }
  throw new Error(`expected ApiError ${status}/${code} but the call succeeded`);
}

/** Build the exact raw JSON-RPC response text rpcCall would receive. */
function gasResponse(weiHex: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, result: weiHex });
}

interface StubOutcome {
  kind: "ok" | "http" | "throw" | "badjson" | "rpcerror" | "spot";
  /** For kind "ok": the eth_gasPrice result hex. For "badjson"/"rpcerror": raw text. */
  value?: string;
}

/** Every leg answers at the same height unless a test says otherwise, so a plain split is a split in value. */
const DEFAULT_HEIGHT = "0x1000000";

/** A refusal is now an answer: the row carries gas_price_gwei null and the reason, never a 502 with no body. */
function expectUnmeasured(out: Record<string, unknown>, code: string): void {
  expect(out.gas_price_gwei).toBeNull();
  expect(out.measured).toBe(false);
  expect(out.reason_code).toBe(code);
  expect(out.data_status).toBe("upstream_unavailable");
  expect(out.verdict).toBe("unverified");
  expect(String(out.answer)).toContain("null rather than a guess");
}

/**
 * Install a fetch stub mapping each CHAIN_RPCS[chain] URL to an outcome,
 * or to an array of outcomes consumed one per call (re-poll rounds).
 * Returns the number of fetch calls made.
 */
// G4: what the Coinbase gas-token spot leg serves. "ok" serves a fixed
// 3000 USD; "http" a 503; "throw" a network error; "badjson" unparseable.
let spotOutcome: StubOutcome = { kind: "spot", value: "3000" };
/** Fee-context base fee. Default "throw": the pre-existing cases were written when no context resolved, and a stub
 *  that silently starts resolving one would change their receipt hashes for reasons unrelated to what they test. */
let contextOutcome = "throw";

/** A streaming body, because the fee-context reader consumes response.body.getReader() rather than text(). */
function bodyOf(text: string): { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<void>; releaseLock: () => void } } {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return {
    getReader: () => ({
      read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })),
      cancel: async () => {},
      releaseLock: () => {},
    }),
  };
}

function stubGasFetch(
  chain: string,
  table: Record<string, StubOutcome | StubOutcome[]>,
  heights: Record<string, string | "throw"> = {},
): () => number {
  const queues = new Map<string, StubOutcome[]>();
  for (const [url, entry] of Object.entries(table)) {
    queues.set(url, Array.isArray(entry) ? [...entry] : [entry]);
  }
  let calls = 0;
  const fetchStub = async (url: unknown, init?: { body?: string }) => {
    calls++;
    if (String(url).includes("api.coinbase.com")) {
      const o = spotOutcome;
      if (o.kind === "throw") throw new Error("socket hangup");
      if (o.kind === "http") return { ok: false, status: 503, text: async () => "unavailable" } as Response;
      if (o.kind === "badjson") return { ok: true, status: 200, text: async () => "not json" } as Response;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { base: "ETH", currency: "USD", amount: o.value ?? "3000" } }),
      } as Response;
    }
    // The fee-context read: a fixed block two below DEFAULT_HEIGHT, the same hash and base fee on every leg so the
    // context resolves, and a suggested priority fee. Tests that want no context set contextOutcome to "throw".
    if (String(init?.body ?? "").includes("eth_getBlockByNumber")) {
      if (contextOutcome === "throw") throw new Error("socket hangup");
      const block = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0xfffffe", hash: `0x${"ab".repeat(32)}`, baseFeePerGas: contextOutcome } });
      return { ok: true, status: 200, text: async () => block, body: bodyOf(block) } as unknown as Response;
    }
    if (String(init?.body ?? "").includes("eth_maxPriorityFeePerGas")) {
      if (contextOutcome === "throw") throw new Error("socket hangup");
      const tip = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x5f5e100" });
      return { ok: true, status: 200, text: async () => tip, body: bodyOf(tip) } as unknown as Response;
    }
    // The height call is per leg and outside the per-round price queue: it answers the same on every round.
    if (String(init?.body ?? "").includes("eth_blockNumber")) {
      const h = heights[String(url)] ?? DEFAULT_HEIGHT;
      if (h === "throw") throw new Error("socket hangup");
      const head = JSON.stringify({ jsonrpc: "2.0", id: 1, result: h });
      return { ok: true, status: 200, text: async () => head, body: bodyOf(head) } as unknown as Response;
    }
    const queue = queues.get(String(url));
    const outcome = queue && queue.length > 0 ? (queue.length > 1 ? queue.shift()! : queue[0]) : undefined;
    if (!outcome) throw new Error(`unexpected fetch to ${String(url)}`);
    switch (outcome.kind) {
      case "throw":
        throw new Error("socket hangup");
      case "http":
        return { ok: false, status: 503, text: async () => "unavailable" } as Response;
      case "badjson":
        return { ok: true, status: 200, text: async () => outcome.value ?? "not json" } as Response;
      case "rpcerror":
        return {
          ok: true,
          status: 200,
          text: async () =>
            outcome.value ??
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }),
        } as Response;
      case "ok":
        return { ok: true, status: 200, text: async () => gasResponse(outcome.value ?? "0x1") } as Response;
    }
  };
  vi.stubGlobal("fetch", fetchStub);
  return () => calls;
}

afterEach(() => {
  spotOutcome = { kind: "spot", value: "3000" };
  contextOutcome = "throw";
  vi.unstubAllGlobals();
});

const ETH = CHAIN_RPCS.ethereum; // 3 legs

describe("handleGasPrice validation (stubbed fetch, no network)", () => {
  it("gnosis: a sub-gwei fee keeps its precision and its wei, and the missing dollar line is disclosed", async () => {
    const legs = ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com", "https://1rpc.io/gnosis"];
    stubGasFetch("gnosis", {
      [legs[0]]: { kind: "ok", value: "0x11" },
      [legs[1]]: { kind: "ok", value: "0x11" },
      [legs[2]]: { kind: "ok", value: "0x11" },
    });
    const res = (await handleGasPrice({ chain: "gnosis" })) as Record<string, unknown>;
    // 17 wei is a real fee and must not be printed as 0.000000 gwei.
    expect(res.chain).toBe("gnosis");
    expect(res.gas_price_gwei).toBe(0.000000017);
    expect(res.gas_price_wei).toBe("17");
    expect(res.transfer_fee_usd).toBeNull();
    expect(String(res.transfer_fee_usd_reason)).toContain("xDAI");
    expect(res.verdict).toBe("verified");
    vi.unstubAllGlobals();
  });


  it("G1: a missing chain defaults to ethereum with disclosure", async () => {
    for (const query of [{}, { chain: "" }, { chain: "   " }]) {
      stubGasFetch("ethereum", {
        [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
        [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
        [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
      });
      const res = (await handleGasPrice(query)) as Record<string, unknown>;
      expect(res.chain).toBe("ethereum");
      expect(res.gas_price_gwei).toBe(1);
      expect(res.verdict).toBe("verified");
      expect(String(res.answer)).toContain("no chain given; defaulted to ethereum");
      vi.unstubAllGlobals();
    }
  });

  it("an explicit chain answers without the default disclosure", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    expect(res.chain).toBe("ethereum");
    expect(String(res.answer)).not.toContain("defaulted");
  });

  it("an unserved named chain is answered as a limitation, never with Ethereum data", async () => {
    const calls=stubGasFetch("ethereum", Object.fromEntries(ETH.map(url=>[url,{kind:"ok",value:"0x3b9aca00"}])));
    const r:any = await handleGasPrice({chain:"solana"});
    expect(r).toMatchObject({chain:"solana",gas_price_gwei:null,measured:false,reason_code:"CHAIN_NOT_SERVED",receipt_stored:false,verdict:"unverified",confidence:0});
    expect(String(r.answer)).toContain("gas_price_gwei is null (not zero), no other chain's value was substituted");
    expect(calls()).toBe(0);
  });

  // An undeclared key used to be a 400. It is disclosed now and the chain read
  // goes ahead: a stray key can only lose an answer. What must still refuse
  // before any upstream call is a request that names two different chains.
  it("discloses an undeclared key and still answers the request", async () => {
    const calls = stubGasFetch("ethereum", {});
    const out: any = await handleGasPrice({ chain: "zz-not-a-chain", extra: "bad" });
    expect(out.reason_code).toBe("CHAIN_NOT_SERVED");
    expect(String(out.answer)).toContain("Parameter not used by this intent: extra.");
    expect(out.ignored_parameters).toEqual(["extra"]);
    expect(calls()).toBe(0);
  });

  it("never calls an upstream for a validation failure", async () => {
    const calls = stubGasFetch("ethereum", {});
    await expectApiError(handleGasPrice({ chain: "ethereum", network: "base" }), 422, "AMBIGUOUS_CHAIN");
    expect(calls()).toBe(0);
  });
});

describe("handleGasPrice quorum (stubbed fetch)", () => {
  it("answers with the value two legs agree on (2-of-3)", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" }, // 1 gwei
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x77359400" }, // 2 gwei — dissenting third leg
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.chain).toBe("ethereum");
    expect(res.gas_price_gwei).toBe(1);
    expect(typeof res.as_of).toBe("string");
    expect(res.verdict).toBe("verified");
    expect(res.confidence).toBe(0.9);
    const rc = res.receipt as { raw_response_sha256: string; quorum_votes: string; receipt_id: string };
    expect(rc.quorum_votes).toBe("2/3 sources agreed");
    expect(rc.raw_response_sha256).toBe(sha256Hex(gasResponse("0x3b9aca00")));
    const ev = await getReceiptEvidence(rc.receipt_id);
    expect(ev.found).toBe(true);
    expect(sha256Hex(ev.evidence!)).toBe(rc.raw_response_sha256);
  });

  it("reports full confidence when every leg agrees (3-of-3)", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x1dcd6500" }, // 0.5 gwei
      [ETH[1]]: { kind: "ok", value: "0x1dcd6500" },
      [ETH[2]]: { kind: "ok", value: "0x1dcd6500" },
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.gas_price_gwei).toBe(0.5);
    expect(res.confidence).toBe(1.0);
    expect((res.receipt as { quorum_votes: string }).quorum_votes).toBe("3/3 sources agreed");
  });

  it("treats 0x3B9ACA00 and 0x3b9aca00 from different legs as the same value", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3B9ACA00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "throw" },
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.gas_price_gwei).toBe(1); // 1 gwei
  });

  it("G3: an agreeing zero pair fails closed (0 gwei is implausible)", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x0" },
      [ETH[1]]: { kind: "ok", value: "0x0" },
      [ETH[2]]: { kind: "throw" },
    });
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "IMPLAUSIBLE_ZERO");
  });

  it("answers unmeasured QUORUM_UNREACHABLE when every leg fails", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "throw" },
      [ETH[1]]: { kind: "http" },
      [ETH[2]]: { kind: "rpcerror" },
    });
    expectUnmeasured(await handleGasPrice({ chain: "ethereum" }), "QUORUM_UNREACHABLE");
  });

  it("answers unmeasured QUORUM_UNREACHABLE when only one leg answers", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "throw" },
      [ETH[2]]: { kind: "throw" },
    });
    expectUnmeasured(await handleGasPrice({ chain: "ethereum" }), "QUORUM_UNREACHABLE");
  });

  it("re-polls a split round once and answers when the re-poll agrees", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: [{ kind: "ok", value: "0x3b9aca00" }, { kind: "ok", value: "0x77359400" }],
      [ETH[1]]: [{ kind: "ok", value: "0x77359400" }, { kind: "ok", value: "0x77359400" }],
      [ETH[2]]: { kind: "throw" },
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.gas_price_gwei).toBe(2); // 0x77359400 = 2 gwei
  }, 15000);

  it("answers unmeasured QUORUM_DISAGREEMENT when the re-poll stays split at one height", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x77359400" },
      [ETH[2]]: { kind: "throw" },
    });
    expectUnmeasured(await handleGasPrice({ chain: "ethereum" }), "QUORUM_DISAGREEMENT");
  }, 15000);

  it("drops a decimal-string result as a malformed leg, never parses it as wei", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "1000000000" }, // decimal, not 0x-hex
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.gas_price_gwei).toBe(1);
    expect((res.receipt as { quorum_votes: string }).quorum_votes).toBe("2/3 sources agreed");
  });

  it("drops an absurd value above the contract range as a malformed leg", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x" + (200000n * 1000000000n).toString(16) }, // 200k gwei
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    const res = await handleGasPrice({ chain: "ethereum" });
    expect(res.gas_price_gwei).toBe(1);
  });

  it("answers unmeasured QUORUM_DISAGREEMENT on a 2-of-2 chain whose two legs disagree at one height", async () => {
    const POLYGON = CHAIN_RPCS.polygon; // 2 legs
    stubGasFetch("polygon", {
      [POLYGON[0]]: { kind: "ok", value: "0x3b9aca00" },
      [POLYGON[1]]: { kind: "ok", value: "0x77359400" },
    });
    expectUnmeasured(await handleGasPrice({ chain: "polygon" }), "QUORUM_DISAGREEMENT");
  }, 15000);

  it("resolves the chain alias 'eth' to ethereum", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    const res = await handleGasPrice({ chain: "ETH" });
    expect(res.chain).toBe("ethereum");
  });
});

describe("G3: implausible zero fails closed on every chain (stubbed fetch)", () => {
  it("an all-zero testnet quorum fails closed too (a zero fee level is degenerate even where 0x0 is the true state)", async () => {
    stubGasFetch("sepolia", Object.fromEntries(
      CHAIN_RPCS["sepolia"].map((url: string) => [url, { kind: "ok", value: "0x0" } as StubOutcome]),
    ));
    await expectApiError(handleGasPrice({ chain: "sepolia" }), 502, "IMPLAUSIBLE_ZERO");
  });

  // GAS PRECISION (22 Dec rider). The same-second pair at 2026-12-21T20:34:43Z: asked {"chain":"base"} in the same
  // second, another miner answered "0.00600214 gwei (6002140 wei per gas)" and we answered "0.006 gwei". The digits are
  // the source's, so the test asserts the input's own precision first and then that we echo it - not that we produce a
  // particular string.
  it("base carries the source's full precision, in the field and in the sentence", async () => {
    const BASE = CHAIN_RPCS["base"];
    // The input's own shape first: if this hex stops being 6,002,140 wei the case stops being about precision.
    expect(BigInt("0x5b95dc")).toBe(6002140n);
    stubGasFetch("base", Object.fromEntries(BASE.map((url: string) => [url, { kind: "ok", value: "0x5b95dc" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "base" })) as Record<string, unknown>;
    expect(res.gas_price_wei).toBe("6002140");
    expect(res.gas_price_gwei).toBe(0.00600214);
    const answer = String(res.answer);
    expect(answer).toContain("0.00600214 gwei");
    expect(answer).toContain("(6002140 wei per gas)");
    // The dollar line, the source and the read timestamp are kept, not replaced by the precision.
    expect(answer).toContain("21,000-gas transfer costs about ");
    expect(answer).toContain(" ETH (~$");
    expect(answer).toContain("Read at ");
  });

  it("a round wei value still serves the gwei digits, so a wei field alone would not be enough", async () => {
    const BASE = CHAIN_RPCS["base"];
    expect(BigInt("0x5b8d80")).toBe(6000000n);
    stubGasFetch("base", Object.fromEntries(BASE.map((url: string) => [url, { kind: "ok", value: "0x5b8d80" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "base" })) as Record<string, unknown>;
    expect(res.gas_price_wei).toBe("6000000");
    expect(res.gas_price_gwei).toBe(0.006);
    expect(String(res.answer)).toContain("0.006 gwei");
    expect(String(res.answer)).toContain("(6000000 wei per gas)");
  });

  it("mainnet dust agreement that rounds to 0 gwei still fails closed", async () => {
    stubGasFetch("ethereum", Object.fromEntries(
      CHAIN_RPCS["ethereum"].map((url: string) => [url, { kind: "ok", value: "0x13" } as StubOutcome]),
    ));
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "IMPLAUSIBLE_ZERO");
  });

  it("a non-zero agreement still serves", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "throw" },
    });
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    expect(res.gas_price_gwei).toBe(1);
    expect(res.verdict).toBe("verified");
  });
});

describe("G2: avalanche quorum (stubbed fetch)", () => {
  const AVAX = CHAIN_RPCS.avalanche; // 3 legs, verified live 2026-11-23
  it("serves avalanche from its own keyless quorum", async () => {
    stubGasFetch("avalanche", {
      [AVAX[0]]: { kind: "ok", value: "0x1bf08eb96" },
      [AVAX[1]]: { kind: "ok", value: "0x1bf08eb96" },
      [AVAX[2]]: { kind: "throw" },
    });
    const res = (await handleGasPrice({ chain: "avax" })) as Record<string, unknown>;
    expect(res.chain).toBe("avalanche");
    // The fixture is 7,500,000,150 wei, not a round 7.5 gwei: the 150 wei used to be rounded away at six decimals.
    expect(res.gas_price_gwei).toBe(7.50000015);
    expect(res.gas_price_wei).toBe("7500000150");
    expect(String(res.answer)).toContain("7500000150 wei per gas");
    expect(res.verdict).toBe("verified");
  });
});

describe("BSC quorum (stubbed fetch)", () => {
  const BSC = CHAIN_RPCS.bsc; // 3 legs, verified live 2026-11-23 (0.05 gwei agreeing)
  it("serves bsc from its own keyless quorum, gas priced in BNB", async () => {
    stubGasFetch("bsc", {
      [BSC[0]]: { kind: "ok", value: "0x2faf080" },
      [BSC[1]]: { kind: "ok", value: "0x2faf080" },
      [BSC[2]]: { kind: "throw" },
    });
    const res = (await handleGasPrice({ chain: "BNB Smart Chain" })) as Record<string, unknown>;
    expect(res.chain).toBe("bsc");
    expect(res.gas_price_gwei).toBe(0.05);
    expect(res.verdict).toBe("verified");
    expect(String((res.limitations as string[]).join(" "))).toContain("BNB");
  });
});

describe("handleGasPrice LIVE (real public RPCs, no stub)", () => {
  it("answers the published Arbitrum One name from real RPC quorum", async () => {
    const out = await handleGasPrice({ chain: "Arbitrum One" });
    expect(out.chain).toBe("arbitrum");
    // THIS IS A SMOKE TEST OVER REAL RPCs, NOT PROOF. Its subject is the internet: public RPCs get rate-limited, slow
    // and disagreeing, so a red here says nothing about the handler. It accepts either outcome so an upstream outage
    // cannot turn the suite red - but ONE RUN EXERCISES ONE BRANCH, so a green here proves only that whichever branch
    // the internet took that run behaved. It cannot assert both, and it cannot show a malformed answer is rejected.
    // The deterministic guard duty is in the stubbed cases, which pin null, measured false, reason_code, data_status,
    // verdict and the sentence for QUORUM_UNREACHABLE and QUORUM_DISAGREEMENT (see the stubbed cases above).
    if (out.measured === false) {
      // A REFUSAL HAS NO EVIDENCE BODY TO HASH (found 23 Dec 22:50Z, and it is the crash recorded as UNEXPLAINED).
      // This branch used to fall through to the receipt-evidence assertion below, where a refusal carries no stored
      // evidence: getReceiptEvidence returns evidence null and sha256Hex(null) throws a TypeError instead of failing
      // an assertion. That is why the "unexplained" sha256Hex(null) appeared in about two of five in-process live
      // runs and never in a live service ask - it is the runs where the arbitrum quorum refused, and the service never
      // runs this test. The refusal's own contract is asserted here and the evidence assertion belongs to the measured
      // branch, so the case returns.
      expect(out.gas_price_gwei).toBeNull();
      expect(["QUORUM_DISAGREEMENT", "QUORUM_UNREACHABLE"]).toContain(String(out.reason_code));
      expect(String(out.answer)).toContain("null rather than a guess");
      return;
    }
    expect(out.gas_price_gwei).toBeGreaterThan(0);
    const receipt = out.receipt as { receipt_id: string; raw_response_sha256: string };
    const evidence = await getReceiptEvidence(receipt.receipt_id);
    expect(sha256Hex(evidence.evidence!)).toBe(receipt.raw_response_sha256);
  }, 60000);

  const LIVE_TIMEOUT_MS = 60000;

  it(
    "answers ethereum gas price from the live 2-of-3 quorum with a verifiable receipt",
    async () => {
      const res = await handleGasPrice({ chain: "ethereum" });
      expect(res.chain).toBe("ethereum");
      // THIS IS A SMOKE TEST OVER REAL RPCs, NOT PROOF (main 23 Dec 22:49Z). Until now it asserted only that
      // gas_price_gwei is a positive number, a single-branch assertion of exactly the kind the arbitrum case was fixed
      // for: it passed whether the handler measured a price or served a refusal that carried a number. The branch is
      // taken on the body's own measured flag, not on the type of the field, because a refusal that returned a number
      // would otherwise slip into the measured branch and pass. One run still exercises one branch, so a green here
      // proves only that whichever branch the internet took that run behaved; the deterministic guard duty is in the
      // stubbed cases above, which pin null, measured false, reason_code, data_status, verdict and the sentence.
      if (res.measured === false) {
        expect(res.gas_price_gwei).toBeNull();
        expect(["QUORUM_DISAGREEMENT", "QUORUM_UNREACHABLE"]).toContain(String(res.reason_code));
        expect(String(res.answer)).toContain("null rather than a guess");
        return;
      }
      const gwei = res.gas_price_gwei as number;
      expect(typeof gwei).toBe("number");
      expect(gwei).toBeGreaterThan(0);
      expect(gwei).toBeLessThanOrEqual(100000); // contract range
      expect(res.verdict).toBe("verified");
      expect(typeof res.as_of).toBe("string");
      const rc = res.receipt as {
        receipt_id: string;
        intent: string;
        upstream_url: string;
        raw_response_sha256: string;
        quorum_votes: string;
        audit_url: string;
      };
      expect(rc.intent).toBe(INTENT);
      expect(rc.raw_response_sha256).toMatch(SHA256_RE);
      expect(CHAIN_RPCS.ethereum).toContain(rc.upstream_url);
      const ev = await getReceiptEvidence(rc.receipt_id);
      expect(ev.found).toBe(true);
      expect(sha256Hex(ev.evidence!)).toBe(rc.raw_response_sha256);
      // The stored evidence is a real eth_gasPrice JSON-RPC response.
      const parsed = JSON.parse(ev.evidence!.toString("utf8")) as { result: string };
      const rawGas = (parsed as any).gas_price_raw ? JSON.parse((parsed as any).gas_price_raw) : parsed;
      expect(rawGas.result).toMatch(/^0x[0-9a-fA-F]+$/);
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "answers base gas price from the live 2-of-3 quorum",
    async () => {
      const res = await handleGasPrice({ chain: "base" });
      expect(res.chain).toBe("base");
      // Same shape as the arbitrum and ethereum cases: a smoke test over real RPCs that accepts either outcome but
      // asserts the refusal as a refusal - null, a reason code, and the sentence - so a refusal carrying a number fails
      // here instead of passing as a price. Branch taken on measured, never on the field's type.
      if (res.measured === false) {
        expect(res.gas_price_gwei).toBeNull();
        expect(["QUORUM_DISAGREEMENT", "QUORUM_UNREACHABLE"]).toContain(String(res.reason_code));
        expect(String(res.answer)).toContain("null rather than a guess");
        return;
      }
      expect(res.gas_price_gwei as number).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );
});

describe("G4 transfer_fee_usd (stubbed fetch)", () => {
  it("serves transfer_fee_usd computed from the live spot, formula disclosed", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" }, // 1 gwei
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    spotOutcome = { kind: "spot", value: "3000" };
    const res = await handleGasPrice({ chain: "ethereum" });
    // 1 gwei * 21000 gas * $3000 / 1e9 = $0.063
    expect(res.transfer_fee_usd).toBe(0.063);
    expect(String(res.answer)).toContain("$0.063");
    expect(String((res.limitations as string[]).join(" "))).toContain("1 gwei x 21,000 gas x ETH $3000 (Coinbase spot) / 1,000,000,000");
    const rc = res.receipt as { gas_token_spot?: { source: string; token_usd: number; formula: string } };
    expect(rc.gas_token_spot?.token_usd).toBe(3000);
    expect(rc.gas_token_spot?.formula).toContain("transfer_fee_usd = 1 gwei x 21,000 gas");
    expect(rc.gas_token_spot?.source).toContain("Coinbase");
  });

  it("refuses the whole answer when the spot is unreachable", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    spotOutcome = { kind: "throw" };
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "SPOT_UNAVAILABLE");
  });

  it("refuses when the spot body is not JSON", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    spotOutcome = { kind: "badjson" };
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "SPOT_UNAVAILABLE");
  });

  it("refuses an implausible computed transfer_fee_usd", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x174876e800" }, // 100 gwei
      [ETH[1]]: { kind: "ok", value: "0x174876e800" },
      [ETH[2]]: { kind: "ok", value: "0x174876e800" },
    });
    spotOutcome = { kind: "spot", value: "5000000" }; // $5M ETH => $10500 transfer
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "IMPLAUSIBLE_VALUE");
  });

  it("refuses when the spot serves an HTTP error", async () => {
    stubGasFetch("ethereum", {
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00" },
    });
    spotOutcome = { kind: "http" };
    await expectApiError(handleGasPrice({ chain: "ethereum" }), 502, "SPOT_UNAVAILABLE");
  });

  it("uses the AVAX spot on avalanche", async () => {
    const AVAX = CHAIN_RPCS["avalanche"];
    stubGasFetch("avalanche", {
      [AVAX[0]]: { kind: "ok", value: "0x5d21dba00" }, // 25 gwei
      [AVAX[1]]: { kind: "ok", value: "0x5d21dba00" },
      [AVAX[2]]: { kind: "ok", value: "0x5d21dba00" },
    });
    spotOutcome = { kind: "spot", value: "40" };
    const res = await handleGasPrice({ chain: "avalanche" });
    // 25 gwei * 21000 * $40 / 1e9 = $0.021
    expect(res.transfer_fee_usd).toBe(0.021);
    expect(String((res.limitations as string[]).join(" "))).toContain("AVAX $40");
  });
});

// THE EXPANDED GAS SENTENCE (main 23 Dec 18:24Z). The field's winner on {"chain":"ethereum"} carries no wei at all and
// instead states the base/priority split, the block, the source and a cost in ETH. These cases pin that shape, and pin
// that the sentence names the block its fee context came from - a separate fixed-block read, never the same block.
describe("the sentence states the fee context, the source and a cost in ETH", () => {
  it("states the base/priority split at its own block, the source and an ETH cost", async () => {
    resetGasContextBudgetForTests();
    contextOutcome = "0x3b9aca00";
    stubGasFetch("ethereum", Object.fromEntries(ETH.map((url: string) => [url, { kind: "ok", value: "0x3b9aca00" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    const answer = String(res.answer);
    // The scored value still leads, printed as the field holds it.
    expect(answer.startsWith("Gas price on ethereum: 1 gwei")).toBe(true);
    // The cost in the gas token, with the dollar figure in brackets beside it.
    expect(answer).toContain("costs about 0.000021 ETH (~$");
    // The split, at the block the context was read at, with the separate-read fact attached.
    expect(answer).toContain("the fee context at block 16777214");
    expect(answer).toContain("a separate fixed-block read, not this block");
    expect(answer).toContain("base fee of 1 gwei");
    expect(answer).toContain("suggested priority fee of 0.1 gwei");
    // The source is named in the sentence, not only in the receipt.
    expect(answer).toContain(`Source: ${ETH[0]}`);
  }, 15000);

  it("says no context was available and states no base or priority number when none agreed", async () => {
    contextOutcome = "throw";
    stubGasFetch("ethereum", Object.fromEntries(ETH.map((url: string) => [url, { kind: "ok", value: "0x3b9aca00" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    const answer = String(res.answer);
    expect(answer).toContain("no agreeing fixed-block fee context was available");
    expect(answer).not.toContain("base fee of");
    expect(answer).not.toContain("priority fee of");
    // The ETH cost does not depend on the context, so it survives its absence.
    expect(answer).toContain("costs about 0.000021 ETH");
  }, 15000);
});

// THE COST IS IN THE CHAIN'S OWN TOKEN, AND IT IS EXACT (reviewer 23 Dec 18:44Z). Two defects the suite could not see:
// the clause said ETH on every chain, so polygon read "0.005775 ETH" beside a dollar figure that only makes sense as POL,
// and the amount came from a float product that printed sixteen significant digits on avalanche.
describe("the transfer cost names the chain's gas token and carries no float noise", () => {
  it("polygon's cost is in POL, not ETH, and the symbol is not merely present as a number", async () => {
    const POLY = CHAIN_RPCS.polygon;
    stubGasFetch("polygon", Object.fromEntries(POLY.map((url: string) => [url, { kind: "ok", value: "0x1dcd6500" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "polygon" })) as Record<string, unknown>;
    const answer = String(res.answer);
    expect(answer).toContain("costs about ");
    expect(answer).toContain(" POL");
    expect(answer).not.toContain(" ETH");
  }, 15000);

  it("avalanche's cost is the exact wei product, not a sixteen-digit float expansion", async () => {
    const AVAX = CHAIN_RPCS.avalanche;
    // The input's own shape first: 7,500,000,150 wei per gas is the value that produced the noise.
    expect(BigInt("0x1bf08eb96")).toBe(7500000150n);
    // 7,500,000,150 wei x 21,000 = 157,500,003,150,000 wei = 0.00015750000315 AVAX, exactly.
    expect(7500000150n * 21000n).toBe(157500003150000n);
    stubGasFetch("avalanche", Object.fromEntries(AVAX.map((url: string) => [url, { kind: "ok", value: "0x1bf08eb96" } as StubOutcome])));
    const res = (await handleGasPrice({ chain: "avalanche" })) as Record<string, unknown>;
    const answer = String(res.answer);
    expect(answer).toContain("costs about 0.00015750000315 AVAX");
    // The old float path produced 0.0004200000031500001-style values: no cost may carry more than 18 decimals or a
    // run of digits longer than the exact product has.
    const cost = /costs about ([0-9.]+) /.exec(answer)?.[1] ?? "";
    expect(cost).toBe("0.00015750000315");
    expect(cost.replace(".", "").length).toBeLessThanOrEqual(18);
  }, 15000);
});
