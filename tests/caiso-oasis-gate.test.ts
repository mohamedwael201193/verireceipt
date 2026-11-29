// Process-wide CAISO OASIS gate: pacing and logging only. Fake timers; the transport is stubbed.
// Body shapes: the CSV header and the LMP_PRC row are copied from the existing PRC_LMP tests in tests/grid.test.ts;
// the 429 is an HTML body with a text/html content type (the logged body class of the real 429s). No price is invented:
// every price asserted here is the one in that existing row.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deflateRawSync } from "zlib";
import {
  fetchBuffer,
  fetchCaisoDamLmp,
  caisoLiveDiagnosticsOf,
  resetCaisoLiveInflightForTests,
  resetOasisGateForTests,
  CAISO_OASIS_MIN_GAP_MS,
  CAISO_GATE_MAX_WAIT_MS,
  FX_EUR_USD_URL,
} from "../src/jobs/gridIngester";

/** Minimal one-file deflate zip (local header + central dir + EOCD), matching unzipSingleFile's parser. Copied from J2 probe D. */
function makeCaisoZip(name: string, content: string): Buffer {
  const data = Buffer.from(content, "utf8");
  const comp = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  const nameBuf = Buffer.from(name, "utf8");
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt16LE(0, 12);
  cd.writeUInt16LE(0, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBuf.length + comp.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([local, nameBuf, comp, cd, nameBuf, eocd]);
}
function crc32(buf: Buffer): number {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const NODE = "TH_NP15_GEN-APND";
const H0 = "2026-11-19T03:00:00.000Z";
const H1 = "2026-11-19T04:00:00.000Z";
const H2 = "2026-11-19T05:00:00.000Z";
const H3 = "2026-11-19T06:00:00.000Z";
const HDR = "INTERVALSTARTTIME_GMT,INTERVALENDTIME_GMT,OPR_DT,OPR_HR,OPR_INTERVAL,NODE_ID_XML,NODE_ID,NODE,MARKET_RUN_ID,LMP_TYPE,XML_DATA_ITEM,PNODE_RESMRID,GRP_TYPE,POS,MW,GROUP";
const ROW = "2026-11-19T03:00:00-00:00,2026-11-19T04:00:00-00:00,2026-11-18,20,0,TH_NP15_GEN-APND,TH_NP15_GEN-APND,TH_NP15_GEN-APND,DAM,LMP,LMP_PRC,TH_NP15_GEN-APND,ALL_APNODES,0,60.16249,1";
const zipRes = () => new Response(new Uint8Array(makeCaisoZip("PRC_LMP.csv", [HDR, ROW].join("\n"))), { status: 200, headers: { "Content-Type": "application/x-zip-compressed" } });
const res429 = () => new Response("<html><body>Too Many Requests</body></html>", { status: 429, headers: { "Content-Type": "text/html" } });

let starts: Array<{ t: number; url: string }>;
let logs: Array<Record<string, unknown>>;
let warn: ReturnType<typeof vi.spyOn>;
const realFetch = globalThis.fetch;
function stub(respond: (n: number) => Response): void {
  globalThis.fetch = (async (url: unknown) => {
    starts.push({ t: Date.now(), url: String(url) });
    return respond(starts.length);
  }) as typeof fetch;
}
const gateLogs = () => logs.filter((l) => l.event === "oasis_gate_wait");
const oasisStarts = () => starts.filter((s) => s.url.includes("oasis.caiso.com")).map((s) => s.t);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
  resetOasisGateForTests();
  resetCaisoLiveInflightForTests();
  starts = [];
  logs = [];
  warn = vi.spyOn(console, "warn").mockImplementation((m: unknown) => { try { logs.push(JSON.parse(String(m))); } catch { /* not a label */ } });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  warn.mockRestore();
  vi.useRealTimers();
  resetOasisGateForTests();
});

describe("CAISO OASIS gate", () => {
  it("two concurrent on-demand calls for different intervals start at least 5200 ms apart", async () => {
    stub(() => zipRes());
    const a = fetchCaisoDamLmp(NODE, H0);
    const b = fetchCaisoDamLmp(NODE, H1);
    const both = Promise.allSettled([a, b]);
    await vi.advanceTimersByTimeAsync(0);
    expect(oasisStarts().length).toBe(1);
    await vi.advanceTimersByTimeAsync(CAISO_OASIS_MIN_GAP_MS - 1);
    expect(oasisStarts().length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await both;
    const t = oasisStarts();
    expect(t.length).toBe(2);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(5200);
    await expect(a).resolves.toMatchObject({ lmp: 60.16249 });
    expect(gateLogs()).toEqual([{ event: "oasis_gate_wait", wait_bucket: "5_11s", caller: "on_demand", after_429: false }]);
  });

  it("a 429 then a 200 inside the cap returns the price, waits for the gate (not 500 ms) and logs after_429 true", async () => {
    stub((n) => (n === 1 ? res429() : zipRes()));
    const p = fetchCaisoDamLmp(NODE, H0);
    const settled = p.then((v) => v, (e) => e);
    await vi.advanceTimersByTimeAsync(CAISO_OASIS_MIN_GAP_MS + 10);
    const out = await settled;
    expect(out).toMatchObject({ lmp: 60.16249 });
    const t = oasisStarts();
    expect(t.length).toBe(2);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(5200);
    expect(gateLogs()).toEqual([{ event: "oasis_gate_wait", wait_bucket: "5_11s", caller: "on_demand", after_429: true }]);
    expect(logs.find((l) => l.event === "oasis_fetch_failure")).toEqual({ event: "oasis_fetch_failure", status: 429, body_class: "html" });
    expect(JSON.stringify(gateLogs())).not.toMatch(/oasis\.caiso|TH_NP15|2026-11/);
  });

  it("a wait beyond the cap fails as http_4xx with no price, never a stale or guessed value", async () => {
    stub(() => zipRes());
    const calls = [H0, H1, H2, H3].map((h) => fetchCaisoDamLmp(NODE, h));
    const all = Promise.allSettled(calls);
    await vi.advanceTimersByTimeAsync(CAISO_GATE_MAX_WAIT_MS + 50);
    const r = await all;
    expect(oasisStarts().length).toBe(3);
    expect(r[3].status).toBe("rejected");
    expect(caisoLiveDiagnosticsOf(calls[3])).toEqual({ failure: "http_4xx", attempts: 1 });
    expect(gateLogs().some((l) => l.wait_bucket === "capped" && l.caller === "on_demand")).toBe(true);
    // the fourth call never reached the network
    expect(Math.max(...oasisStarts()) - Math.min(...oasisStarts())).toBeLessThanOrEqual(CAISO_GATE_MAX_WAIT_MS);
  });

  it("the ingester waits behind on-demand, not the reverse", async () => {
    stub(() => zipRes());
    const url = (n: string) => "https://oasis.caiso.com/oasisapi/SingleZip?queryname=PRC_LMP&node=" + n;
    const first = fetchBuffer(url("A")); // takes the open slot at once
    const ingester = fetchBuffer(url("B_INGESTER")); // queued
    const onDemand = fetchCaisoDamLmp(NODE, H0); // queued after the ingester, jumps ahead of it
    const all = Promise.allSettled([first, ingester, onDemand]);
    await vi.advanceTimersByTimeAsync(3 * CAISO_OASIS_MIN_GAP_MS);
    await all;
    const order = starts.map((s) => (s.url.includes("node=A") ? "A" : s.url.includes("B_INGESTER") ? "ingester" : "on_demand"));
    expect(order).toEqual(["A", "on_demand", "ingester"]);
    const t = starts.map((s) => s.t);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(5200);
    expect(t[2] - t[1]).toBeGreaterThanOrEqual(5200);
    expect(gateLogs().map((l) => l.caller)).toEqual(["on_demand", "ingester"]);
  });

  it("non-OASIS hosts are never gated", async () => {
    stub(() => new Response("{}", { status: 200 }));
    await Promise.all([fetchBuffer(FX_EUR_USD_URL), fetchBuffer(FX_EUR_USD_URL), fetchBuffer(FX_EUR_USD_URL)]);
    expect(starts.map((s) => s.t)).toEqual([starts[0].t, starts[0].t, starts[0].t]);
    expect(starts.length).toBe(3);
    expect(gateLogs()).toEqual([]);
    // and they do not move the OASIS clock: an OASIS request right after still starts at once
    stub(() => zipRes());
    starts = [];
    await fetchBuffer("https://oasis.caiso.com/oasisapi/SingleZip?queryname=PRC_LMP&node=X");
    expect(starts.length).toBe(1);
    expect(gateLogs()).toEqual([]);
  });
});
