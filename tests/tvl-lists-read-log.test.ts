import { afterEach, describe, expect, it, vi } from "vitest";
import { listsAgeBucket, warmLists } from "../src/handlers/tvl";

afterEach(() => { vi.restoreAllMocks(); });

describe("tvl lists read log line", () => {
  it("buckets an age coarsely, and a null age is 'none'", () => {
    expect(listsAgeBucket(null)).toBe("none");
    expect(listsAgeBucket(-5)).toBe("future");
    expect(listsAgeBucket(30 * 60_000)).toBe("<=1h");
    expect(listsAgeBucket(3 * 3600_000)).toBe("1-6h");
    expect(listsAgeBucket(12 * 3600_000)).toBe("6-22h");
    expect(listsAgeBucket(23 * 3600_000)).toBe("22-24h");
    expect(listsAgeBucket(30 * 3600_000)).toBe(">=24h");
  });

  it("a warm with no usable seed says so, and says which kind of nothing", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((m: unknown) => { lines.push(String(m)); });
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 500 }));
    await warmLists({ fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 50 });
    const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as Array<Record<string, unknown>>;
    const read = parsed.filter((p) => p.event === "tvl_lists_read");
    expect(read.length).toBeGreaterThan(0);
    const first = read[0];
    expect(first.stage).toBe("warm");
    // Either there was no usable seed (no_seed) or a stale-shape one; both are named, neither is silent.
    expect(["no_seed", "stale_shape", "skipped_fresh"]).toContain(first.outcome);
    expect(typeof first.age_bucket).toBe("string");
  });
});
