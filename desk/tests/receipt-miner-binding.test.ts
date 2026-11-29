import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { assertReceiptMiner, parseReceipt, type TelegraphReceipt } from "../src/escrow";

const REGISTRATION_ID = "6220";
const SLUG = "grid-power-price-general";
const account = privateKeyToAccount(generatePrivateKey()); // throwaway test key

function receiptHeader(miner: string, amountUusdc = "10000"): string {
  const raw = {
    receipt_hash: "0x" + "ab".repeat(32),
    rail: "escrow",
    payer: account.address.toLowerCase(),
    miner,
    amount_uusdc: amountUusdc,
    epoch_id: 40,
    settlement: "epoch",
    chain: "telegraph",
    timestamp: Math.floor(Date.now() / 1000),
  };
  return Buffer.from(JSON.stringify(raw)).toString("base64");
}

describe("assertReceiptMiner binds a paid receipt to the provider that was asked", () => {
  it("passes a receipt naming one of the ids the caller asked for", async () => {
    const r = parseReceipt(receiptHeader(REGISTRATION_ID), { payer: account.address.toLowerCase(), amountUusdc: "10000" });
    await expect(assertReceiptMiner(r, { miners: ["774921", REGISTRATION_ID] })).resolves.toBeUndefined();
  });

  it("passes a registration id that resolves to the asked provider's slug", async () => {
    const r = parseReceipt(receiptHeader(REGISTRATION_ID), { payer: account.address.toLowerCase(), amountUusdc: "10000" });
    await expect(assertReceiptMiner(r, { miners: ["774921"], expectedSlug: SLUG, slugOf: async () => SLUG })).resolves.toBeUndefined();
  });

  it("rejects a receipt for a different provider's slug", async () => {
    const r = parseReceipt(receiptHeader(REGISTRATION_ID), { payer: account.address.toLowerCase(), amountUusdc: "10000" });
    await expect(
      assertReceiptMiner(r, { miners: ["774921"], expectedSlug: SLUG, slugOf: async () => "crypto-price-usd" }),
    ).rejects.toThrow(/served slug crypto-price-usd is not grid-power-price-general/);
  });

  it("rejects a receipt whose serving id resolves to no slug", async () => {
    const r = parseReceipt(receiptHeader(REGISTRATION_ID), { payer: account.address.toLowerCase(), amountUusdc: "10000" });
    await expect(assertReceiptMiner(r, { miners: ["774921"], expectedSlug: SLUG, slugOf: async () => null })).rejects.toThrow(
      /unresolved is not grid-power-price-general/,
    );
  });

  it("never widens to any miner when the asked provider's slug is unknown", async () => {
    const r = parseReceipt(receiptHeader(REGISTRATION_ID), { payer: account.address.toLowerCase(), amountUusdc: "10000" });
    await expect(assertReceiptMiner(r, { miners: ["774921"] })).rejects.toThrow(/miner=6220/);
  });

  it("an auto-routed receipt still needs a decimal registration id", async () => {
    await expect(assertReceiptMiner({ miner: "not-an-id" } as TelegraphReceipt, {})).rejects.toThrow(/miner=not-an-id/);
    await expect(assertReceiptMiner({ miner: REGISTRATION_ID } as TelegraphReceipt, {})).resolves.toBeUndefined();
  });

  it("keeps the payer and amount checks ahead of any miner fallback", () => {
    expect(() =>
      parseReceipt(receiptHeader(REGISTRATION_ID, "99999"), { payer: account.address.toLowerCase(), amountUusdc: "10000" }),
    ).toThrow(/amount_uusdc/);
    expect(() =>
      parseReceipt(receiptHeader(REGISTRATION_ID), { payer: "0x" + "cd".repeat(20), amountUusdc: "10000" }),
    ).toThrow(/payer=/);
  });
});
