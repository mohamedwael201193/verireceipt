// Brief 19: CAISO default load aggregation points DLAP_PGAE-APND and DLAP_SCE-APND, served on demand exactly like the TH_*_GEN-APND hubs.
// SYNTHETIC EDIT (labelled): the OASIS body is the repo's own hub-test row shape (tests/grid.test.ts "on-demand single-hub OASIS fetch", value 60.16249 from the
// captured NP15 hour) with ONLY the node fields changed to the DLAP name. No OASIS request is ever made: fetch is stubbed per URL.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { deflateRawSync } from "zlib";
const tmpDir = mkdtempSync(join(tmpdir(), "grid-dlap-"));
process.env.SQLITE_PATH = join(tmpDir, "t.sqlite");
afterAll(() => { rmSync(tmpDir, { recursive: true, force: true }); });
import { ApiError } from "../src/core/errors";
import { handleGridPrice, CAISO_SYSTEM_NODE } from "../src/handlers/gridPrice";
import { SUPPORTED_ZONES, CAISO_HUB_NODES, resetOasisGateForTests } from "../src/jobs/gridIngester";
beforeEach(() => resetOasisGateForTests(0));
import { isConfiguredGridReference, GRID_REFERENCE_CAISO_NODES, GRID_REFERENCE_INTERVAL } from "../src/jobs/gridFinality";
import { getGridPrice } from "../src/core/db";

const CAISO_HEADER =
  "INTERVALSTARTTIME_GMT,INTERVALENDTIME_GMT,OPR_DT,OPR_HR,OPR_INTERVAL,NODE_ID_XML,NODE_ID,NODE,MARKET_RUN_ID,LMP_TYPE,XML_DATA_ITEM,PNODE_RESMRID,GRP_TYPE,POS,MW,GROUP";
function caisoLmpRow(node: string, startGmt: string, endGmt: string, lmp: number): string {
  return startGmt + "," + endGmt + ",2026-11-18,20,0," + node + "," + node + "," + node + ",DAM,LMP,LMP_PRC," + node + ",ALL_APNODES,0," + String(lmp) + ",1";
}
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

const HOUR = "2026-11-18T03:00:00.000Z";
const zipFor = (node: string, lmp: number) =>
  makeCaisoZip("PRC_LMP.csv", [CAISO_HEADER, caisoLmpRow(node, "2026-11-18T03:00:00-00:00", "2026-11-18T04:00:00-00:00", lmp)].join("\n"));
async function withOasis<T>(zip: Buffer, fn: (urls: string[]) => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("oasis.caiso.com")) { urls.push(u); return new Response(new Uint8Array(zip), { status: 200, headers: { "Content-Type": "application/x-zip-compressed" } }); }
    throw new Error("stubbed upstream failure");
  }) as typeof fetch;
  try { return await fn(urls); } finally { globalThis.fetch = realFetch; }
}
async function code(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ApiError); return { status: (e as ApiError).status, code: (e as ApiError).code }; }
  throw new Error("expected an ApiError");
}

describe("DLAP nodes: registration mirrors the hubs", () => {
  it("exactly the three DLAP nodes are added, with the hub market, interval and source", () => {
    for (const n of ["DLAP_PGAE-APND", "DLAP_SCE-APND", "DLAP_SDGE-APND"]) expect(SUPPORTED_ZONES[n]).toEqual({ ...SUPPORTED_ZONES["TH_NP15_GEN-APND"] });
    expect(Object.keys(SUPPORTED_ZONES).filter(k => k.startsWith("DLAP_")).sort()).toEqual(["DLAP_PGAE-APND", "DLAP_SCE-APND", "DLAP_SDGE-APND"]);
    expect(SUPPORTED_ZONES["TH_NP15_GEN-APND"].windowMin).toBe(60);
    expect(SUPPORTED_ZONES["DLAP_SCE-APND"].market).toBe("CAISO");
    // The background ingester is unchanged: the DLAPs are served on demand only.
    expect(CAISO_HUB_NODES).not.toContain("DLAP_SDGE-APND");
  });
  it("the three trading hubs and the system node are unchanged", () => {
    expect([...CAISO_HUB_NODES]).toEqual(["TH_NP15_GEN-APND", "TH_SP15_GEN-APND", "TH_ZP26_GEN-APND"]);
    expect(CAISO_SYSTEM_NODE).toBe("TH_NP15_GEN-APND");
    expect(["TH_NP15_GEN-APND", "TH_SP15_GEN-APND", "TH_ZP26_GEN-APND"].every(n => n in SUPPORTED_ZONES)).toBe(true);
  });
  it("the finality reference list carries both new names and the hubs", () => {
    expect([...GRID_REFERENCE_CAISO_NODES]).toEqual(["TH_NP15_GEN-APND", "TH_SP15_GEN-APND", "TH_ZP26_GEN-APND", "DLAP_PGAE-APND", "DLAP_SCE-APND"]);
    expect(isConfiguredGridReference("DLAP_SCE-APND", GRID_REFERENCE_INTERVAL)).toBe(true);
    expect(isConfiguredGridReference("DLAP_SDGE-APND", GRID_REFERENCE_INTERVAL)).toBe(false);
  });
});

describe("DLAP nodes: on-demand fetch and answer", () => {
  for (const [node, value] of [["DLAP_PGAE-APND", 60.16249], ["DLAP_SCE-APND", 61.5], ["DLAP_SDGE-APND", 58.20305]] as const) {
    it(`${node}: fetched live for one hour, cached, answer names the node and the product, disclosure fields as for hubs`, async () => {
      expect(getGridPrice(node, HOUR)).toBeNull();
      await withOasis(zipFor(node, value), async (urls) => {
        const res = await handleGridPrice({ node_or_zone: node, interval_start: HOUR });
        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain("market_run_id=DAM");expect(urls[0]).toContain("node=" + node);
        expect(urls[0]).toContain("startdatetime=20261118T03:00-0000");expect(urls[0]).toContain("enddatetime=20261118T04:00-0000");
        expect(res.lmp_usd_per_mwh).toBe(value);expect(res.node_or_zone).toBe(node);expect(res.market).toBe("CAISO");expect(res.currency).toBe("USD");expect(res.verdict).toBe("verified");
        expect(res.answer).toBe(`The CAISO day-ahead LMP at the ${node} default load aggregation point was $${value} USD per MWh for the interval starting ${HOUR}.`);
        const receipt = res.receipt as Record<string, unknown>;
        expect(receipt.quorum_votes as string).toContain("live CAISO OASIS");expect(receipt.upstream_url as string).toContain("oasis.caiso.com/oasisapi/SingleZip");
        const again = await handleGridPrice({ node_or_zone: node, interval_start: HOUR });
        expect(urls).toHaveLength(1);expect(again.lmp_usd_per_mwh).toBe(value);
      });
      expect(getGridPrice(node, HOUR)?.lmp_usd_per_mwh).toBe(value);
    });
  }
  it("a body whose rows belong to a different node is never served for the requested node (honest disclosed miss)", async () => {
    const hour = "2026-11-18T05:00:00.000Z";
    const zip = makeCaisoZip("PRC_LMP.csv", [CAISO_HEADER, caisoLmpRow("DLAP_SCE-APND", "2026-11-18T05:00:00-00:00", "2026-11-18T06:00:00-00:00", 9.9)].join("\n"));
    await withOasis(zip, async () => {
      const r: any = await handleGridPrice({ node_or_zone: "DLAP_PGAE-APND", interval_start: hour });
      expect(r.reason_code).toBe("GRID_CACHE_MISS");
      expect(r.lmp_usd_per_mwh).toBeNull();
    });
    expect(getGridPrice("DLAP_PGAE-APND", hour)).toBeNull();
  });
  it("the hub answer wording is unchanged (generic LMP sentence, not the DLAP sentence)", async () => {
    const hour = "2026-11-18T06:00:00.000Z";
    const zip = makeCaisoZip("PRC_LMP.csv", [CAISO_HEADER, caisoLmpRow("TH_SP15_GEN-APND", "2026-11-18T06:00:00-00:00", "2026-11-18T07:00:00-00:00", 22.22)].join("\n"));
    await withOasis(zip, async () => {
      const res = await handleGridPrice({ node_or_zone: "TH_SP15_GEN-APND", interval_start: hour });
      expect(res.answer).toBe(`The LMP at TH_SP15_GEN-APND was $22.22 USD per MWh (CAISO) for the interval starting ${hour}.`);
    });
  });
});

describe("DLAP nodes: refusals and the fold rules", () => {
  it("unknown nodes and malformed DLAP spellings stay 422 UNSUPPORTED_ZONE with no upstream call", async () => {
    await withOasis(zipFor("DLAP_SDGE-APND", 1), async (urls) => {
      for (const bad of ["DLAP_VEA-APND", "DLAP_PGAE", "DLAP_PGAE-APND-EXTRA", "DLAP_NOPE-APND"]) {
        expect(await code(handleGridPrice({ node_or_zone: bad, interval_start: HOUR })), bad).toEqual({ status: 422, code: "UNSUPPORTED_ZONE" });
      }
      expect(urls).toHaveLength(0);
    });
  });
  it("lower, mixed case and padded spellings fold to the canonical node like the hubs", async () => {
    const hour = "2026-11-18T07:00:00.000Z";
    const zip = makeCaisoZip("PRC_LMP.csv", [CAISO_HEADER, caisoLmpRow("DLAP_PGAE-APND", "2026-11-18T07:00:00-00:00", "2026-11-18T08:00:00-00:00", 33.3)].join("\n"));
    await withOasis(zip, async () => {
      for (const spelling of ["dlap_pgae-apnd", "Dlap_Pgae-Apnd", "  DLAP_PGAE-APND\t"]) {
        const res = await handleGridPrice({ node_or_zone: spelling, interval_start: hour });
        expect(res.node_or_zone, spelling).toBe("DLAP_PGAE-APND");expect(res.lmp_usd_per_mwh).toBe(33.3);
      }
    });
  });
});
