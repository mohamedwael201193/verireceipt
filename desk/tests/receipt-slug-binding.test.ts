import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { escrowAskMiner, type Payer } from "../src/client";

// Live 402 body from POST /engine/v1/ask/774921 (captured 2026-11-21).
const live402 = JSON.parse(readFileSync(join(__dirname, "fixtures", "challenge-774921.json"), "utf8"));
const CATALOGUE_ID = "774921";
const REGISTRATION_ID = "6220"; // the same miner's on-chain registration id
const SLUG = "grid-power-price-general";

const account = privateKeyToAccount(generatePrivateKey()); // throwaway test key
const payer: Payer = { address: account.address, signMessage: (m: string) => account.signMessage({ message: m }) };

function receiptHeader(miner: string): string {
  const raw = {
    receipt_hash: "0x" + "ab".repeat(32),
    rail: "escrow",
    payer: account.address.toLowerCase(),
    miner,
    amount_uusdc: "10000",
    epoch_id: 40,
    settlement: "epoch",
    chain: "telegraph",
    timestamp: Math.floor(Date.now() / 1000),
  };
  return Buffer.from(JSON.stringify(raw)).toString("base64");
}

/** Serves the live challenge, the escrow balance, then a paid reply naming `servedMiner`. */
function node(servedMiner: string) {
  return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (u.includes("/v1/ledger/account/")) {
      return Response.json({ address: account.address.toLowerCase(), available: "1000000", reserved: "0" });
    }
    if (u.includes("/v1/ask/")) {
      if (!headers["X-PAYMENT"]) return Response.json(live402, { status: 402 });
      return new Response(JSON.stringify({ miner_id: servedMiner, result: { lmp_usd_per_mwh: 60.25 } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "x-payment-response": receiptHeader(servedMiner) },
      });
    }
    throw new Error(`unexpected url ${u}`);
  };
}

const ask = (opts: Record<string, unknown> = {}) =>
  escrowAskMiner(
    CATALOGUE_ID,
    { intent: "GRID_POWER_PRICE_GENERAL", params: { node_or_zone: "TH_NP15_GEN-APND", interval_start: "2026-11-29T00:00:00Z" } },
    payer,
    { spentTodayUusdc: 0n, dailyCapUusdc: 2_000_000n, f: node(REGISTRATION_ID) as any, ...opts },
  );

describe("a paid ask whose receipt names the registration id", () => {
  it("accepts it when it resolves to the asked provider's slug", async () => {
    const paid = await ask({ expectedSlug: SLUG, resolveMinerSlug: async () => SLUG });
    expect(paid.receipt.miner).toBe(REGISTRATION_ID);
    expect(paid.quotedUusdc).toBe(10_000n);
  });

  it("rejects a receipt for a different provider even when its id is decimal", async () => {
    await expect(ask({ expectedSlug: SLUG, resolveMinerSlug: async () => "crypto-price-usd" })).rejects.toThrow(
      /served slug crypto-price-usd is not grid-power-price-general/,
    );
  });

  it("rejects the receipt when the serving id resolves to no slug", async () => {
    await expect(ask({ expectedSlug: SLUG, resolveMinerSlug: async () => null })).rejects.toThrow(/unresolved is not/);
  });

  it("still rejects it when the asked provider's slug cannot be stated", async () => {
    await expect(ask()).rejects.toThrow(/receipt does not match the payment: miner=6220/);
  });

  it("accepts it when the caller passed the registration id among the ids", async () => {
    const paid = await ask({ minerIds: [CATALOGUE_ID, REGISTRATION_ID] });
    expect(paid.receipt.miner).toBe(REGISTRATION_ID);
  });
});
