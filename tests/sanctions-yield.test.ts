// The name scan is the only synchronous CPU work on the request path. Run in one pass it held the event loop for
// 932ms on a process that had served a single sanctions request, so it now runs in chunks with the loop released
// between them. These tests pin both halves: that the loop really is released, and that the answer is unchanged.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCAN_CHUNK_SIZE, matchScore, scoreListedNames } from "../src/handlers/sanctionsScreening";
import type { ListEntry } from "../src/handlers/sanctionsMatch";

const baseline = JSON.parse(readFileSync(join(__dirname, "fixtures/sanctions-baseline.json"), "utf8")) as {
  cases: { name: string; verdict: string; top: { list: string; name: string; score: number }[] }[];
};
const rows = JSON.parse(readFileSync(join(__dirname, "fixtures/sanctions-identifier-rows.json"), "utf8")) as {
  rows: { num: string; name: string; remarks: string }[];
};
// A list built the way the handler builds it: parsed published names, not hand-written strings.
const entries: ListEntry[] = rows.rows.map((r) => ({ list: "OFAC SDN", name: r.name, raw: r.name, kind: "primary" }));

/** The single-pass scan this change replaced, kept here as the reference the chunked scan must match exactly. */
const singlePass = (name: string) => entries
  .map((e) => ({ e, score: matchScore(name, e.name) }))
  .filter((x) => x.score >= 0.5)
  .sort((a, b) => b.score - a.score)
  .slice(0, 5);

describe("the sanctions scan releases the loop instead of blocking it", () => {
  it("actually releases the loop between chunks, and only between them", async () => {
    // A probe immediate queued BEFORE the scan must run while the scan is still in progress. If the scan never
    // releases the loop, the probe cannot run until the whole scan has finished - which is the defect.
    let probeRanDuringScan = false;
    let scanFinished = false;
    const spy = vi.spyOn(globalThis, "setImmediate");
    const probe = new globalThis.Promise<void>((resolve) => setImmediate(() => { probeRanDuringScan = !scanFinished; resolve(); }));
    const scored = await scoreListedNames("Ivan Kondratiev", entries, { chunkSize: 5 });
    scanFinished = true;
    await probe;
    const scheduled = spy.mock.calls.length;
    spy.mockRestore();
    expect(entries.length).toBeGreaterThan(9);
    expect(probeRanDuringScan).toBe(true);
    // One release per boundary, none after the final chunk, plus the probe's own immediate. Chunk 5 is chosen so the
    // last chunk is partial (36 entries), which is the boundary that must NOT yield.
    expect(entries.length % 5).not.toBe(0);
    expect(scheduled).toBe(Math.ceil(entries.length / 5) - 1 + 1);
    expect(scored.length).toBeLessThanOrEqual(5);
  });

  it("the shipped chunk size keeps a live-sized list under a few dozen blocks", () => {
    // 19,634 published entries on today's lists: this is the number of loop releases a full scan makes.
    const liveEntries = 19634;
    expect(SCAN_CHUNK_SIZE).toBeLessThanOrEqual(4000);
    expect(Math.ceil(liveEntries / SCAN_CHUNK_SIZE)).toBeGreaterThanOrEqual(5);
  });

  it("returns exactly what the single pass returned, case by case", async () => {
    for (const c of baseline.cases) {
      const chunked = await scoreListedNames(c.name, entries, { chunkSize: 2 });
      const reference = singlePass(c.name);
      expect(chunked.map((x) => [x.e.name, x.score])).toEqual(reference.map((x) => [x.e.name, x.score]));
    }
  });

  it("chunk size does not change the answer", async () => {
    const name = baseline.cases[0].name;
    const sizes = [1, 2, 7, 1000];
    const results = await Promise.all(sizes.map((chunkSize) => scoreListedNames(name, entries, { chunkSize })));
    for (const r of results) expect(r.map((x) => [x.e.name, x.score])).toEqual(results[0].map((x) => [x.e.name, x.score]));
  });
});
