import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const state = vi.hoisted(() => ({ failSave: false }));
vi.mock("../src/core/storage", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    saveReceipt: async (r: unknown, e: string) => {
      if (state.failSave) throw new Error("disk full");
      return (actual.saveReceipt as (a: unknown, b: string) => Promise<void>)(r, e);
    },
  };
});
import { handleTokenSupply, quotedReportedSymbol } from "../src/handlers/tokenSupply";
import { CHAIN_RPCS } from "../src/config/chains";
import { TOKEN_CONTRACTS } from "../src/handlers/tokenContracts";

afterEach(() => { vi.unstubAllGlobals(); state.failSave = false; });

const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { total_supply: null, supply_base_units: null, decimals: null, token_symbol: null, chain: null, as_of: null, measured: false, verdict: "unverified", confidence: 0, receipt_stored: false };
const noNetwork = () => { const f = vi.fn(); vi.stubGlobal("fetch", f); return f; };

describe("TOKEN_TOTAL_SUPPLY answers 200 with nothing measured", () => {
  it("no token at all", async () => {
    const f = noNetwork();
    for (const q of [{}, { token: "" }, { token: "   " }]) {
      const out = await handleTokenSupply(q as Record<string, string | undefined>);
      expect(out.answer).toBe(S('no token was supplied, so no total supply was measured; send a symbol with its chain ("USDC on ethereum") or a 0x contract address with a chain'));
      expect(out).toMatchObject({ ...NOTHING, reason_code: "MISSING_TOKEN" });
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("a bare symbol the registry does not know", async () => {
    const f = noNetwork();
    const out = await handleTokenSupply({ token: "NOSUCHTOKEN" });
    expect(out.reason_code).toBe("MISSING_CHAIN");
    expect(String(out.answer)).toContain("unknown here rather than absent from the request");
    expect(out.measured).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("the token given twice with different values", async () => {
    const f = noNetwork();
    const out = await handleTokenSupply({ token: "USDC on ethereum", symbol: "DAI on ethereum" });
    expect(out.answer).toBe(S("the token was given more than once with different values, so no total supply was measured; send one exact token"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "TOKEN_INPUT_CONFLICT" });
    expect(f).not.toHaveBeenCalled();
  });

  it("a chain the slice does not serve", async () => {
    const f = noNetwork();
    const out = await handleTokenSupply({ token: "USDC on solana" });
    expect(out.reason_code).toBe("UNSUPPORTED_CHAIN");
    expect(out.answer).toBe(S(`unsupported chain: solana; expected one of ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia, avalanche, bsc`));
    expect(out).toMatchObject(NOTHING);
    expect(f).not.toHaveBeenCalled();
  });

  it("a contradictory chain between the token text and the chain parameter", async () => {
    const out = await handleTokenSupply({ token: "USDC on base", chain: "ethereum" });
    expect(out.answer).toBe(S("conflicting chain: token names 'base' but chain parameter is 'ethereum'"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "CHAIN_MISMATCH" });
  });

  it("a native coin, which has no totalSupply contract", async () => {
    const out = await handleTokenSupply({ token: "ETH on ethereum" });
    expect(out.reason_code).toBe("UNSUPPORTED_TOKEN");
    expect(out.answer).toBe(S("ETH is the native coin on ethereum and has no totalSupply() contract; ask for the wrapped token (WETH/WPOL) instead"));
  });

  it("a symbol the chain registry does not list", async () => {
    const out = await handleTokenSupply({ token: "NOPECOIN on ethereum" });
    expect(out.reason_code).toBe("UNSUPPORTED_TOKEN");
    expect(String(out.answer)).toContain("unsupported token: NOPECOIN on ethereum; pass a 0x contract address or one of: ");
  });

  it("a label that contradicts its own address", async () => {
    const out = await handleTokenSupply({ token: `USDC (${TOKEN_CONTRACTS.ethereum.DAI}) on ethereum` });
    expect(out.reason_code).toBe("TOKEN_CONTRACT_MISMATCH");
    expect(out.measured).toBe(false);
    expect(out.total_supply).toBeNull();
  });
});

describe("TOKEN_TOTAL_SUPPLY reads the token spellings callers send", () => {
  it("a symbol with its chain in the token text, in any case and with padding", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const out = await handleTokenSupply({ token: "  usdc ON Ethereum " });
    // The chain is read and the registry resolves the symbol, so the only thing missing is the quorum.
    expect(out.reason_code).toBe("QUORUM_UNREACHABLE");
    expect(out.measured).toBe(false);
    expect(out.chain).toBeNull();
  });

  it("the same token through every accepted alias is one input", async () => {
    for (const key of ["token", "query", "q", "input", "symbol", "asset"]) {
      const out = await handleTokenSupply({ [key]: "USDC on wrong-chain" });
      expect(out.reason_code).toBe("UNSUPPORTED_CHAIN");
    }
  });

  it("a raw contract address with no chain discloses discovery instead of refusing", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const out = await handleTokenSupply({ token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" });
    expect(out).toMatchObject({ total_supply: null, chain: null, verdict: "no_data" });
  });
});

describe("TOKEN_TOTAL_SUPPLY internal faults", () => {
  it("an unexpected fault logs a closed label with no input and still answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile = { get token(): string { throw new TypeError("boom 4242424242424242"); } } as unknown as Record<string, string | undefined>;
    const out = await handleTokenSupply(hostile);
    expect(out.answer).toBe(S("the total supply read could not be completed, so no total supply was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "SUPPLY_UNAVAILABLE" });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "token_supply_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242|boom/);
    warn.mockRestore();
  });
});

describe("TOKEN_TOTAL_SUPPLY without a receipt", () => {
  it("a supply that cannot be evidenced is not claimed", async () => {
    const capture = JSON.parse(readFileSync(join(__dirname, "fixtures/token-chain-supply/usdc-finalized.json"), "utf8")) as { legs: { url: string; responses: { request: { params: { data: string }[] }; raw: string }[] }[] };
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
      const request = JSON.parse(String(init?.body)) as { params: { data: string }[] };
      const leg = capture.legs.find((l) => l.url === String(url)) ?? capture.legs[0];
      const response = leg.responses.find((r) => r.request.params[0].data === request.params[0].data)!;
      return new Response(response.raw);
    });
    state.failSave = true;
    const out = await handleTokenSupply({ token: "USDC", chain: "ethereum" });
    expect(out.answer).toBe(S("the supply could not be evidenced because the receipt could not be stored, so no result is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });
});

describe("TOKEN_TOTAL_SUPPLY reads a label and an address together", () => {
  const capture = () => JSON.parse(readFileSync(join(__dirname, "fixtures/token-chain-supply/usdc-finalized.json"), "utf8")) as { legs: { url: string; responses: { request: { params: { data: string }[] }; raw: string }[] }[] };
  const stubQuorum = (symbolOverride?: string) => {
    const cap = capture();
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
      const request = JSON.parse(String(init?.body)) as { params: { data: string }[] };
      const leg = cap.legs.find((l) => l.url === String(url)) ?? cap.legs[0];
      const response = leg.responses.find((r) => r.request.params[0].data === request.params[0].data)!;
      if (symbolOverride && request.params[0].data === "0x95d89b41") {
        const hex = "0x" + "20".padStart(64, "0") + (symbolOverride.length * 2).toString(16).padStart(64, "0") + Buffer.from(symbolOverride).toString("hex").padEnd(64, "0");
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: hex }));
      }
      return new Response(response.raw);
    });
  };

  it("the address is the identity and a matching label is disclosed", async () => {
    stubQuorum();
    const out = await handleTokenSupply({ token: "USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 on Ethereum" });
    expect(out.chain).toBe("ethereum");
    expect(Number(out.total_supply)).toBeGreaterThan(0);
    expect(String(out.answer)).toContain("matches the contract's own symbol USDC");
  });

  it("a label the contract contradicts serves no number", async () => {
    stubQuorum("DAI");
    const out = await handleTokenSupply({ token: "USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 on Ethereum" });
    expect(out.reason_code).toBe("TOKEN_CONTRACT_MISMATCH");
    expect(out.total_supply).toBeNull();
    expect(String(out.answer)).toContain("no supply is served for a label the contract contradicts");
  });

  it("quotes the reported symbol only when it is a short plain symbol", async () => {
    stubQuorum("DAI");
    const plain = await handleTokenSupply({ token: "USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 on Ethereum" });
    expect(plain.answer).toBe(S("USDC is not the symbol 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 reports on ethereum (it reports DAI); no supply is served for a label the contract contradicts"));
    expect(quotedReportedSymbol("DAI")).toBe("DAI");
    expect(quotedReportedSymbol("usdc")).toBe("USDC");
    expect(quotedReportedSymbol("B".repeat(24))).toBe("B".repeat(24));
    expect(quotedReportedSymbol("A".repeat(25))).toBeNull();
    expect(quotedReportedSymbol("USD$")).toBeNull();
    expect(quotedReportedSymbol("DAI\u0000\u0000")).toBe("DAI");
    expect(quotedReportedSymbol("   ")).toBeNull();
  }, 30000);
});

// The public Solana RPC, answered with real body shapes so the packed-mint rules can be exercised without a network
// call. The mint account body is a real capture for the first mint; synthetic mints get the same shape.
const SOLANA_AMOUNTS: Record<string, string> = {
  A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6: "6640168610139",
  CCz3SGVziFeLYk2xfEstkiqJfYkjaSWb2GCABYsVcjo2: "66241407626",
  GyWgeqpy5GueU2YbkE8xqUeVEokCMMCEeUrfbtMw6phr: "374475890390000",
};
function stubSolanaRpc() {
  return vi.fn(async (url: unknown, init?: { body?: unknown }) => {
    if (new URL(String(url)).hostname !== "api.mainnet-beta.solana.com") throw new Error("unexpected host " + String(url));
    const request = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const mint = String(request.params[0]);
    const amount = SOLANA_AMOUNTS[mint] ?? "1000000";
    if (request.method === "getTokenSupply") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: { context: { slot: 478450292 }, value: { amount, decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: String(Number(amount) / 1e6) } }, id: 1 }));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", result: { value: { data: { parsed: { info: { supply: amount, decimals: 6 } } } } }, id: 1 }));
  });
}

describe("a solana mint packed with its chain in the token string", () => {
  const mints = [
    "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6",
    "CCz3SGVziFeLYk2xfEstkiqJfYkjaSWb2GCABYsVcjo2",
    "GyWgeqpy5GueU2YbkE8xqUeVEokCMMCEeUrfbtMw6phr",
  ];
  it("reads each packed mint's own supply from the public RPC instead of refusing it", async () => {
    const fetchStub = stubSolanaRpc();
    vi.stubGlobal("fetch", fetchStub);
    for (const mint of mints) {
      const out: any = await handleTokenSupply({ token: `${mint} solana` });
      expect(out.reason_code).toBeUndefined();
      expect(out).toMatchObject({ chain: "solana", decimals: 6, supply_base_units: SOLANA_AMOUNTS[mint], verdict: "verified" });
      expect(out.total_supply).toBe(Number(SOLANA_AMOUNTS[mint]) / 1e6);
      expect(String(out.answer)).toContain(`Solana mint ${mint} total supply:`);
      expect(String(out.answer)).toContain("one public RPC");
      expect(out.receipt.quorum_votes).toBe("1/1 source answered; mint account cross-check agreed");
    }
    expect(fetchStub).toHaveBeenCalled();
  });
  it("reads the same mint from a declared chain parameter", async () => {
    vi.stubGlobal("fetch", stubSolanaRpc());
    const out: any = await handleTokenSupply({ token: mints[0], chain: "solana" });
    expect(out.reason_code).toBeUndefined();
    expect(out).toMatchObject({ chain: "solana", decimals: 6, supply_base_units: SOLANA_AMOUNTS[mints[0]], verdict: "verified" });
  });
  it("a mint glued to the chain word is not read as a packed chain", async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    const out: any = await handleTokenSupply({ token: `${mints[0]}solana` });
    expect(out.answer).toBe(S('a token was supplied but no chain was named, and it is not one of the tokens this intent places on a chain, so it is unknown here rather than absent from the request: no total supply was measured. Send a supported symbol with its chain, or a 0x contract address with a chain. The supply is unknown, not zero'));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "MISSING_CHAIN" });
    expect(out.token_address).toBeUndefined();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("a packed mint is read at 32 and 44 characters and not at 31 or 45", async () => {
    const fetchStub = stubSolanaRpc();
    vi.stubGlobal("fetch", fetchStub);
    const b = mints[0] + mints[1];
    for (const n of [32, 44]) {
      const m = b.slice(0, n);
      const out: any = await handleTokenSupply({ token: `${m} solana` });
      expect(out.reason_code).toBeUndefined();
      expect(out).toMatchObject({ chain: "solana", supply_base_units: SOLANA_AMOUNTS[m] ?? "1000000" });
      expect(String(out.answer)).toContain(`Solana mint ${m} total supply:`);
    }
    for (const n of [31, 45]) {
      const out: any = await handleTokenSupply({ token: `${b.slice(0, n)} solana` });
      expect(out).toMatchObject({ reason_code: "MISSING_CHAIN", chain: null, measured: false });
      expect(out.token_address).toBeUndefined();
    }
  });

  it("a string that is not 32 to 44 base58 characters is not a mint", async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    for (const token of [mints[0].slice(0, 31), mints[0] + "x"]) {
      const out: any = await handleTokenSupply({ token, chain: "solana" });
      expect(out.reason_code).toBe("UNSUPPORTED_CHAIN");
      expect(out.token_address).toBeUndefined();
      expect(out.total_supply).toBeNull();
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("a label glued to an address is neither a label nor an address", async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    const out: any = await handleTokenSupply({ token: "USDC0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" });
    expect(out.reason_code).toBe("MISSING_CHAIN");
    expect(out.token_symbol).toBeNull();
    expect(out.token_address).toBeUndefined();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("every limitation answer leaves the vote slot empty, including a Solana read that cannot reach its source", async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    const shapes = [
      { token: "", chain: "ethereum" },
      { token: "USDC on wrong-chain" },
      { token: `${mints[0]} solana`, chain: "ethereum" },
    ];
    for (const shape of shapes) {
      const out: any = await handleTokenSupply(shape as any);
      expect(out.measured).toBe(false);
      expect(out.receipt_stored).toBe(false);
      expect(out.receipt.quorum_votes).toBeNull();
    }
    expect(fetchStub).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", async () => { throw new Error("down"); });
    const out: any = await handleTokenSupply({ token: `${mints[0]} solana` });
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("QUORUM_UNREACHABLE");
    expect(out.receipt_stored).toBe(false);
    expect(out.receipt.quorum_votes).toBeNull();
  });

  it("a conflicting declared chain answers the mismatch limitation", async () => {
    const out: any = await handleTokenSupply({ token: `${mints[0]} solana`, chain: "ethereum" });
    expect(out.answer).toBe("No value was measured: conflicting chain: token names 'solana' but chain parameter is 'ethereum'. No result is claimed, and no receipt was written for this answer.");
    expect(out).toMatchObject({ measured: false, reason_code: "CHAIN_MISMATCH", total_supply: null, receipt_stored: false });
  });
});
