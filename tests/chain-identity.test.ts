import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}), storageBackend: () => "postgres" }));

import { canonicalChain, CANONICAL_CHAIN_NAMES } from "../src/core/chainIdentity";
import { normalizeChain, resetTxCachesForTests, handleTx } from "../src/handlers/txLookup";

afterEach(() => {
  vi.unstubAllGlobals();
  resetTxCachesForTests?.();
});

const UNKNOWN_HASH = "0x" + "1".repeat(64);

describe("canonicalChain resolves the shapes the request builder sends", () => {
  it("maps every chainId we serve onto its canonical name", () => {
    const ids: Array<[string, string]> = [
      ["1", "ethereum"],
      ["8453", "base"],
      ["42161", "arbitrum"],
      ["10", "optimism"],
      ["137", "polygon"],
      ["43114", "avalanche"],
      ["56", "bsc"],
      ["100", "gnosis"],
      ["11155111", "sepolia"],
      ["84532", "base-sepolia"],
    ];
    for (const [id, name] of ids) expect(canonicalChain(id)).toBe(name);
  });

  it("resolves eip155 URIs, -mainnet spellings, case, inner whitespace and a leading 'on '", () => {
    expect(canonicalChain("eip155:8453")).toBe("base");
    expect(canonicalChain("eip155:1")).toBe("ethereum");
    expect(canonicalChain("base-mainnet")).toBe("base");
    expect(canonicalChain("ethereum-mainnet")).toBe("ethereum");
    expect(canonicalChain("op")).toBe("optimism");
    expect(canonicalChain("optimism-mainnet")).toBe("optimism");
    expect(canonicalChain("Polygon Mainnet")).toBe("polygon");
    expect(canonicalChain("  Base  ")).toBe("base");
    expect(canonicalChain("on Ethereum")).toBe("ethereum");
    expect(canonicalChain("BNB Smart Chain")).toBe("bsc");
  });

  it("never invents a chain: an identifier that maps to nothing comes back as its cleaned text", () => {
    expect(canonicalChain("999999")).toBe("999999");
    expect(canonicalChain("fantom")).toBe("fantom");
    expect(canonicalChain("bas")).toBe("bas");
    // Kills a fuzzy or prefix matcher: "ethereum-classic" is a different chain and
    // must not be read as ethereum just because it starts with the name.
    expect(canonicalChain("ethereum-classic")).toBe("ethereum-classic");
    expect(canonicalChain(undefined)).toBeUndefined();
    expect(canonicalChain("")).toBe("");
  });

  /**
   * The historical tables, verbatim, from 0b3a65b: txLookup's CHAIN_ALIASES,
   * onchainMetric's CHAIN_ALIASES and gasPrice's GAS_ALIASES. Every spelling any
   * handler accepted before the shared table existed must still resolve to the
   * same chain. This is the guard the module comment points at: a new alias
   * cannot be added while an old one is silently dropped, because the union is
   * asserted here key by key rather than described in a comment.
   */
  it("every spelling from the three historical tables still resolves as it did", () => {
    const historical: Record<string, Record<string, string>> = {
      txLookup: {
        ethereum: "ethereum", eth: "ethereum", mainnet: "ethereum",
        "ethereum mainnet": "ethereum", "eth mainnet": "ethereum",
        "1": "ethereum", "eip155:1": "ethereum",
        base: "base",
        gnosis: "gnosis", "gnosis chain": "gnosis", xdai: "gnosis",
        "100": "gnosis", "eip155:100": "gnosis",
        arbitrum: "arbitrum", "arbitrum one": "arbitrum", "arbitrum-one": "arbitrum", arb: "arbitrum",
        optimism: "optimism", "op mainnet": "optimism", "op-mainnet": "optimism",
        polygon: "polygon", "polygon pos": "polygon", "polygon-pos": "polygon", matic: "polygon",
        sepolia: "sepolia", "base-sepolia": "base-sepolia",
        avalanche: "avalanche", avax: "avalanche", "avalanche c-chain": "avalanche",
        "avalanche c chain": "avalanche", "c-chain": "avalanche",
        bsc: "bsc", "bnb smart chain": "bsc", "bnb chain": "bsc", "binance smart chain": "bsc",
      },
      onchainMetric: {
        ethereum: "ethereum", eth: "ethereum", mainnet: "ethereum",
        "ethereum-mainnet": "ethereum", "eth-mainnet": "ethereum", erc20: "ethereum",
        polygon: "polygon", matic: "polygon", "polygon-mainnet": "polygon", "polygon-pos": "polygon",
        arbitrum: "arbitrum", arb: "arbitrum", "arbitrum-one": "arbitrum", "arbitrum-mainnet": "arbitrum",
        base: "base", "base-mainnet": "base",
        optimism: "optimism", op: "optimism", "op-mainnet": "optimism", "optimism-mainnet": "optimism",
        bsc: "bsc", bnb: "bsc", "bnb-chain": "bsc", "binance-smart-chain": "bsc", "bsc-mainnet": "bsc",
        avalanche: "avalanche", avax: "avalanche", "avalanche-c-chain": "avalanche", "avalanche-mainnet": "avalanche",
        gnosis: "gnosis", xdai: "gnosis", "gnosis-chain": "gnosis", "gnosis-mainnet": "gnosis",
      },
      gasPrice: {
        "optimism mainnet": "optimism", op: "optimism", "base mainnet": "base", bnb: "bsc",
        "linea mainnet": "linea", "scroll mainnet": "scroll",
        zksync: "zksync-era", "zksync era": "zksync-era", "zksync-era": "zksync-era",
        "zksync era mainnet": "zksync-era", "mantle mainnet": "mantle",
      },
    };
    const dropped: string[] = [];
    for (const [source, table] of Object.entries(historical)) {
      for (const [spelling, expected] of Object.entries(table)) {
        const got = canonicalChain(spelling);
        if (got !== expected) dropped.push(`${source}: "${spelling}" -> ${String(got)}, expected ${expected}`);
      }
    }
    expect(dropped).toEqual([]);
  });

  it("every canonical name round-trips through the table", () => {
    for (const name of CANONICAL_CHAIN_NAMES) expect(canonicalChain(name)).toBe(name);
  });

  it("txLookup's normalizer is the same table, so the five handlers cannot drift apart", () => {
    for (const raw of ["8453", "eip155:8453", "base-mainnet", "BASE", "999999", "fantom", "on optimism"]) {
      expect(normalizeChain(raw)).toBe(canonicalChain(raw));
    }
  });
});

describe("a chainId reaches the same code path as its name", () => {
  function nullQuorum() {
    // Every RPC leg answers null for an unknown hash: the not_found path. txLookup
    // posts JSON-RPC BATCHES (an array of calls, ids 1..n), so the stub answers in
    // kind; a single-object reply would fail the envelope check on every leg and
    // the handler would report a quorum failure instead of a not_found.
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "null"));
      const reply = Array.isArray(body)
        ? body.map((c: { id?: unknown }) => ({ jsonrpc: "2.0", id: c?.id, result: null }))
        : { jsonrpc: "2.0", id: 1, result: null };
      return new Response(JSON.stringify(reply), { status: 200 });
    });
  }

  it.each([
    ["8453", "base"],
    ["42161", "arbitrum"],
    ["10", "optimism"],
    ["137", "polygon"],
    ["43114", "avalanche"],
    ["56", "bsc"],
  ])("/v1/tx chain=%s answers on %s", async (id, name) => {
    nullQuorum();
    const byId = (await handleTx({ chain: id, tx_hash: UNKNOWN_HASH })) as Record<string, any>;
    nullQuorum();
    const byName = (await handleTx({ chain: name, tx_hash: UNKNOWN_HASH })) as Record<string, any>;
    expect(byId.answer).toContain(`not found on ${name}`);
    // Same bytes for the chainId and the name: one identity, one code path.
    expect(byId.answer).toBe(byName.answer);
  });

  it("a chainId that maps to nothing is still refused, with a machine-readable reason", async () => {
    nullQuorum();
    const out = (await handleTx({ chain: "999999", tx_hash: UNKNOWN_HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("UNSUPPORTED_CHAIN");
    expect(out.measured).toBe(false);
    expect(out.chain).toBeNull();
  });
});
