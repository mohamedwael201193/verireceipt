import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-flight-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleSanctionsScreen, warmSanctionsLists, resetSanctionsCacheForTests } from "../src/handlers/sanctionsScreening";
// Bodies are the real-format list excerpts already used by the sanctions suite.
// The fetch stub (call counting, gating, injected outage) is a labelled test double.
const read = (f: string) => readFileSync(join(__dirname, "fixtures/sanctions", f), "utf8");
const bodies = { sdn: read("sdn-excerpt.csv"), alt: read("alt-excerpt.csv"), un: read("un-excerpt.xml"), consPrim: read("cons-prim-excerpt.csv"), consAlt: read("cons-alt-excerpt.csv"), eu: read("eu-fsf-excerpt.xml") };
function bodyFor(u: string): string {
  return u.includes("CONS_PRIM.CSV") ? bodies.consPrim : u.includes("CONS_ALT.CSV") ? bodies.consAlt
    : u.includes("SDN.CSV") ? bodies.sdn : u.includes("ALT.CSV") ? bodies.alt
    : u.includes("webgate.ec.europa.eu") ? bodies.eu : bodies.un;
}
let calls = 0;
let outage = false;
let gate: Promise<void> | null = null;
function stub(): void {
  calls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    // The EU body is fetched in the background, never inside the list flight.
    if (!String(url).includes("webgate.ec.europa.eu")) calls++;
    if (gate) await gate;
    if (outage) throw new Error("injected outage");
    return new Response(bodyFor(String(url)), { status: 200 });
  });
}
function openGate(): { release: () => void } {
  let release!: () => void;
  gate = new Promise<void>((resolve) => { release = () => { gate = null; resolve(); }; });
  return { release };
}
const warns = () => vi.mocked(console.warn).mock.calls.map((c) => String(c[0]));
beforeEach(() => {
  resetSanctionsCacheForTests({ sdn: 1, un: 1 });
  outage = false; gate = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  stub();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetSanctionsCacheForTests(); });

describe("sanctions list single flight", () => {
  it("three concurrent cold calls trigger exactly 5 fetches and all answer", async () => {
    const g = openGate();
    const all = Promise.all([1, 2, 3].map(() => handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" })));
    await new Promise((r) => setTimeout(r, 30));
    g.release();
    const results = await all;
    expect(calls).toBe(5);
    expect(results).toHaveLength(3);
    for (const r of results) expect(r).toHaveProperty("lists");
  });
  it("a failed flight rejects all three waiters, then the next call starts a new flight", async () => {
    outage = true;
    const g = openGate();
    const all = Promise.allSettled([1, 2, 3].map(() => handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" })));
    await new Promise((r) => setTimeout(r, 30));
    g.release();
    const settled = await all;
    expect(settled.every((s) => s.status === "rejected")).toBe(true);
    for (const s of settled) expect((s as PromiseRejectedResult).reason).toMatchObject({ code: "SANCTIONS_LISTS_UNREACHABLE" });
    expect(calls).toBe(5);
    outage = false;
    const ok = await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(ok).toHaveProperty("lists");
    expect(calls).toBe(10);
  });
  it("a valid cache triggers zero fetches", async () => {
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(calls).toBe(5);
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    await handleSanctionsScreen({ name: "ERIC BADEGE" });
    expect(calls).toBe(5);
  });
  it("a failed flight does not serve or touch a stale cache: a failed warm leaves the earlier cache valid", async () => {
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    outage = true;
    expect(await warmSanctionsLists("refresh")).toBe("failed");
    outage = false;
    const before = calls;
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(calls).toBe(before); // cache from the first success is still the one served
  });
  it("a TTL-expired cache is refetched once for concurrent callers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
      vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000 + 1000);
      calls = 0;
      await Promise.all([1, 2, 3].map(() => handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" })));
      expect(calls).toBe(5);
    } finally { vi.useRealTimers(); }
  });
  it("reset clears the in-flight flight and orphans it: the old flight cannot write the cache", async () => {
    const g = openGate();
    const old = handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    await new Promise((r) => setTimeout(r, 30));
    resetSanctionsCacheForTests({ sdn: 1, un: 1 });
    g.release();
    await old;
    expect(calls).toBe(5);
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(calls).toBe(10); // the orphaned flight did not populate the cache
  });
  it("a reset while a flight is pending lets a new call start its own flight", async () => {
    const g = openGate();
    const first = handleSanctionsScreen({ name: "ERIC BADEGE" });
    await new Promise((r) => setTimeout(r, 30));
    resetSanctionsCacheForTests({ sdn: 1, un: 1 });
    const second = handleSanctionsScreen({ name: "ERIC BADEGE" });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(10);
    g.release();
    await Promise.all([first, second]);
  });
});

describe("warmSanctionsLists", () => {
  it("ok path: one closed line, no text, URLs or counts, and it fills the cache", async () => {
    expect(await warmSanctionsLists("boot")).toBe("ok");
    const lines = warns().filter((l) => l.includes("sanctions_warm"));
    expect(lines).toEqual([JSON.stringify({ event: "sanctions_warm", outcome: "ok", trigger: "boot" })]);
    const before = calls;
    await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(calls).toBe(before);
  });
  it("failure path: resolves failed, never throws, one closed line", async () => {
    outage = true;
    await expect(warmSanctionsLists("retry")).resolves.toBe("failed");
    expect(warns().filter((l) => l.includes("sanctions_warm"))).toEqual([JSON.stringify({ event: "sanctions_warm", outcome: "failed", trigger: "retry" })]);
    expect(warns().join("")).not.toMatch(/https?:|injected outage|ofac|scsanctions/i);
  });
  it("a refresh at 5.5 h downloads again even though the cache is still valid, and shares an in-flight flight", async () => {
    await warmSanctionsLists("boot");
    expect(calls).toBe(5);
    const g = openGate();
    const a = warmSanctionsLists("refresh");
    const b = handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" }); // cache valid: no join, no fetch
    await new Promise((r) => setTimeout(r, 30));
    const c = warmSanctionsLists("refresh"); // joins a's flight
    g.release();
    await Promise.all([a, b, c]);
    expect(calls).toBe(10);
  });
  it("the log line is unaffected by a throwing console", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("sink down"); });
    await expect(warmSanctionsLists("boot")).resolves.toBe("ok");
  });
});
