import { it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
process.env.SQLITE_PATH = mkdtempSync("/tmp/wallet-capacity-") + "/db";
import { walletRpc, pinWalletBlock, resetWalletBudgetForTests, resetWalletFailoverForTests } from "../src/handlers/walletPinnedRpc";
import { pinLegFailureClass } from "../src/handlers/walletBalance";
import { StartBudget } from "../src/core/publicSource";

afterEach(() => { resetWalletBudgetForTests(); resetWalletFailoverForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const ok = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }));
const A = "https://cap-a.invalid", B = "https://cap-b.invalid", C = "https://cap-c.invalid";

// The defect this file exists for: on 2026-12-15 at 23:20Z a judge-shaped sweep of 36 wallet asks in one minute was
// refused 34 times, every refusal with answered_count 0 and a median completion of 5.8 ms - the pin failed before a
// single leg reached the network, because the capacity guard threw instead of waiting. These tests pin the wait.
it("five distinct calls on one endpoint all answer, and the endpoint never carries more than its three slots at once", async () => {
  let inFlight = 0, peak = 0;
  vi.stubGlobal("fetch", async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 40)); inFlight--; return ok(); });
  const outs = await Promise.all(Array.from({ length: 5 }, (_, n) => walletRpc(A, "method", [n], { deadlineMs: 2000 })));
  expect(outs).toHaveLength(5);
  expect(peak).toBeLessThanOrEqual(3);
});

it("a wait that cannot fit the request's own budget refuses with the wait named, not the leg deadline", async () => {
  vi.stubGlobal("fetch", async () => { await new Promise(r => setTimeout(r, 400)); return ok(); });
  const jobs = Array.from({ length: 3 }, (_, n) => walletRpc(A, "method", [n], { deadlineMs: 2000 }).catch(e => e));
  await new Promise(r => setTimeout(r, 10));
  const blocked = await walletRpc(A, "method", [9], { deadlineMs: 60 }).catch(e => e);
  expect((blocked as Error).message).toBe("wallet RPC capacity wait did not fit");
  await Promise.all(jobs);
});

it("an exhausted caller budget makes the legs wait, and the pin names capacity rather than a slow leg", async () => {
  const f = vi.fn(async () => ok());
  vi.stubGlobal("fetch", f);
  const caller = new StartBudget(0, 60_000);
  const err = await pinWalletBlock([A, B, C], "ethereum", 2000, caller).catch(e => e);
  // The stage budget here is 2000 ms and a starved leg gives up after CAPACITY_WAIT_MAX_MS (1000 ms), so the pin
  // reaches its own verdict with the capacity fact in hand instead of racing its own timer.
  expect((err as { pinFailure?: string }).pinFailure).toBe("capacity_wait");
  expect(f).not.toHaveBeenCalled();
});

it("legs that never answer are a timeout, and the pin names that separately from a capacity wait", async () => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  const err = await pinWalletBlock([A, B, C], "ethereum", 150).catch(e => e);
  expect((err as { pinFailure?: string }).pinFailure).toBe("heads_unavailable");
});

it("our own capacity error classifies as capacity, not as the unexplained bucket it used to fall into", () => {
  expect(pinLegFailureClass(Error("wallet RPC capacity"))).toBe("capacity");
  expect(pinLegFailureClass(Error("wallet RPC capacity wait did not fit"))).toBe("capacity");
  expect(pinLegFailureClass(Error("wallet RPC caller deadline"))).toBe("timeout");
  expect(pinLegFailureClass(Error("something nobody has classified"))).toBe("other");
});
