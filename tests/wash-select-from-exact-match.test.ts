// The exact-match rule is the entire safety argument for the search-miss fallback: a pool about a different token
// must never answer a judge's ask. It is unit-tested here directly, because the integration test that covers it would
// hang under mutation rather than fail, and a rule covered only by a test that cannot fail cleanly is not covered.
import { expect, it } from "vitest";
import { selectFrom } from "../src/handlers/washTrading";
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const OTHER = "0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
const pool = (over: any = {}) => ({ id: `eth_${POOL}`, attributes: { address: POOL, reserve_in_usd: "100" }, relationships: { base_token: { data: { id: `eth_${POOL}` } }, quote_token: { data: { id: "eth_usdc" } } }, ...over });
const refuses = (pools: any[], addr: string) => { try { selectFrom(pools, addr); return false; } catch (e: any) { return e.code === "SUBJECT_NOT_A_POOL_OR_TOKEN"; } };

it("accepts a pool whose address equals the subject and whose id ends with it", () => {
  expect(selectFrom([pool()], POOL).pool).toBe(POOL);
});
it("refuses an id that ends with the subject when the pool address differs", () => {
  // The token ids are moved off the subject too, so the only thing linking this row to it is the id suffix.
  const row = pool({ attributes: { address: OTHER, reserve_in_usd: "1" }, relationships: { base_token: { data: { id: `eth_${OTHER}` } }, quote_token: { data: { id: "eth_usdc" } } } });
  expect(refuses([row], POOL)).toBe(true);
});
it("refuses an address that equals the subject when the id is another pool", () => {
  const row = pool({ id: `eth_${OTHER}`, relationships: { base_token: { data: { id: `eth_${OTHER}` } }, quote_token: { data: { id: "eth_usdc" } } } });
  expect(refuses([row], POOL)).toBe(true);
});
it("accepts a token whose base or quote token id ends with the subject", () => {
  const asToken = pool({ attributes: { address: OTHER, reserve_in_usd: "5" }, relationships: { base_token: { data: { id: `eth_${POOL}` } }, quote_token: { data: { id: "eth_usdc" } } } });
  expect(selectFrom([asToken], POOL).pool).toBe(OTHER);
});
it("refuses a token with pools on more than one network", () => {
  const a = pool({ id: `eth_${OTHER}`, attributes: { address: OTHER, reserve_in_usd: "5" }, relationships: { base_token: { data: { id: `eth_${POOL}` } }, quote_token: { data: { id: "eth_usdc" } } } });
  const b = { ...a, id: `base_${OTHER}` };
  let code: string | undefined;
  try { selectFrom([a, b], POOL); } catch (e: any) { code = e.code; }
  expect(code).toBe("AMBIGUOUS_SUBJECT");
});
it("accepts an exact pool whose token ids do not name the subject at all", () => {
  // The exact-pool branch on its own: without it this row would fall through to the token branch and be refused.
  const row = pool({ relationships: { base_token: { data: { id: "eth_aaa" } }, quote_token: { data: { id: "eth_bbb" } } } });
  expect(selectFrom([row], POOL).pool).toBe(POOL);
});
it("refuses an empty page", () => {
  expect(refuses([], POOL)).toBe(true);
});
