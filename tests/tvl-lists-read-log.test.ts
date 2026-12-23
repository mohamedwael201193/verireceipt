// 2026-12-21: the line exists so "the background read never completes" and "the seed was refused by age" stop looking
// the same from outside. The reviewer's catch on the first version: the no-seed test ended with
// expect([...]).toContain(outcome), which passes whichever of the three happens - a test that pins nothing. Each
// outcome now has its own test, and each asserts the EXACT outcome and the age bucket it is paired with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  listsAgeBucket, warmLists, __setTvlListsCacheDirForTests, __setTvlSeedEnabledForTests,
  __setTvlSeedPathForTests, __clearTvlCachesForTests,
} from "../src/handlers/tvl";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync("/tmp/tvl-log-");
  __setTvlListsCacheDirForTests(dir);
  __setTvlSeedEnabledForTests(false);      // no bundled seed unless a test puts one there
  __setTvlSeedPathForTests(null);
  __clearTvlCachesForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  __setTvlListsCacheDirForTests(null);
  __setTvlSeedEnabledForTests(true);
  __setTvlSeedPathForTests(null);
  __clearTvlCachesForTests();
  rmSync(dir, { recursive: true, force: true });
});

const protocols = [{ slug: "aave-v3", name: "Aave V3", change_1d: 1, change_7d: 2, tvl: 1 }];
const chains = [{ name: "Ethereum" }];
const CHAIN_SPLITS = { version: 2, bySlug: { "aave-v3": { Ethereum: 1 } } };

function writeDisk(fetchedAt: number, opts: { staleShape?: boolean } = {}): void {
  mkdirSync(dir, { recursive: true });
  // The on-disk envelope is { fetched_at, data, chain_splits } - snake_case, the writer's own shape.
  const proto = opts.staleShape ? [{ slug: "aave-v3", name: "Aave V3", tvl: 1 }] : protocols;
  writeFileSync(join(dir, "tvl-protocols.json"), JSON.stringify({ fetched_at: fetchedAt, data: proto, ...(opts.staleShape ? {} : { chain_splits: CHAIN_SPLITS }) }));
  writeFileSync(join(dir, "tvl-chains.json"), JSON.stringify({ fetched_at: fetchedAt, data: chains }));
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation((m: unknown) => { lines.push(String(m)); });
  return () => lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).filter((p) => (p as Record<string, unknown>).event === "tvl_lists_read") as Array<Record<string, unknown>>;
}

// The refresh loads TWO URLs and validates each body with its own list guard, so the stub must answer per URL.
const okFetch = () => vi.fn(async (url: string) =>
  new Response(JSON.stringify(String(url).includes("v2/chains") ? chains : protocols), { status: 200 }));
const badFetch = () => vi.fn(async () => new Response("{}", { status: 500 }));

describe("tvl lists read log line", () => {
  it("a split withheld by the restore gate says so on the REQUEST stage, with the age bucket", async () => {
    // The warm-stage lines say whether the read completed. They cannot say whether an ANSWER was denied the split,
    // which is the question the restore-gate decision waits on. This is the line that makes it answerable.
    const lines = capture();
    writeDisk(Date.now() - 30 * 3600_000);   // 30h: past the 26h snapshot cap, so the gate refuses the split
    await warmLists({ fetchImpl: badFetch(), timeoutMs: 50 });
    const request = lines().filter((l) => l.stage === "request");
    expect(request).toHaveLength(1);
    expect(request[0]).toMatchObject({ outcome: "refused_by_age", age_bucket: ">=24h" });
    expect(String(request[0].detail)).toContain("restore gate");
  });

  it("buckets an age coarsely, and a null age is 'none'", () => {
    expect(listsAgeBucket(null)).toBe("none");
    expect(listsAgeBucket(-5)).toBe("future");
    expect(listsAgeBucket(30 * 60_000)).toBe("<=1h");
    expect(listsAgeBucket(3 * 3600_000)).toBe("1-6h");
    expect(listsAgeBucket(12 * 3600_000)).toBe("6-22h");
    expect(listsAgeBucket(23 * 3600_000)).toBe("22-24h");
    expect(listsAgeBucket(30 * 3600_000)).toBe(">=24h");
  });

  it("a NON-FINITE age is 'none', never the oldest bucket", () => {
    // NaN used to fall through every comparison into ">=24h", which reads as "past expiry" and starts a hunt for an
    // expiry that never happened. A non-finite age is not an age.
    expect(listsAgeBucket(Number.NaN)).toBe("none");
    expect(listsAgeBucket(Number.POSITIVE_INFINITY)).toBe("none");
    expect(listsAgeBucket(Number.NEGATIVE_INFINITY)).toBe("none");
  });

  it("skipped_fresh: a fresh disk cache inside the 23h lead, with NO fetch attempted", async () => {
    writeDisk(Date.now() - 30 * 60_000);
    const read = capture();
    const fetchImpl = okFetch();
    await warmLists({ fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 50 });
    const lines = read();
    expect(lines.map((l) => l.outcome)).toEqual(["skipped_fresh"]);
    expect(lines[0]).toMatchObject({ stage: "warm", outcome: "skipped_fresh", age_bucket: "<=1h" });
    expect(String(lines[0].detail)).toContain("no fetch was attempted");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("completed: no disk cache and no seed, so the read runs and a new snapshot lands", async () => {
    const read = capture();
    await warmLists({ fetchImpl: okFetch() as unknown as typeof fetch, timeoutMs: 50 });
    const lines = read();
    expect(lines.map((l) => l.outcome)).toEqual(["no_seed", "completed"]);
    expect(lines[0]).toMatchObject({ stage: "warm", outcome: "no_seed", age_bucket: "none" });
    expect(lines[1]).toMatchObject({ stage: "warm", outcome: "completed", age_bucket: "<=1h" });
  });

  it("failed: no disk cache and no seed, and the read returns nothing usable", async () => {
    const read = capture();
    await warmLists({ fetchImpl: badFetch() as unknown as typeof fetch, timeoutMs: 50 });
    const lines = read();
    expect(lines.map((l) => l.outcome)).toEqual(["no_seed", "failed"]);
    expect(lines[0]).toMatchObject({ outcome: "no_seed", age_bucket: "none" });
    expect(lines[1]).toMatchObject({ outcome: "failed", age_bucket: "none" });
  });

  it("stale_shape: an old-shape snapshot is named, and a live read still runs", async () => {
    writeDisk(Date.now() - 30 * 60_000, { staleShape: true });
    const read = capture();
    await warmLists({ fetchImpl: okFetch() as unknown as typeof fetch, timeoutMs: 50 });
    const lines = read();
    expect(lines.map((l) => l.outcome)).toEqual(["stale_shape", "completed"]);
    expect(lines[0]).toMatchObject({ stage: "warm", outcome: "stale_shape", age_bucket: "<=1h" });
    expect(String(lines[0].detail)).toContain("snapshot cannot answer the change or the split");
  });
});
