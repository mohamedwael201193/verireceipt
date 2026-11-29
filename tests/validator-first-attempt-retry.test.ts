// Single-flight and one gated retry for /v1/validator. Upstream bodies are the real captured fixtures in
// tests/fixtures/validator-effective (publicnode and stakely roots and validator 0); the transport itself
// is a stub (not a live call), and host busy/cooling state is set with the module's own ownValidatorHost.
import { it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
const scratch = mkdtempSync("/tmp/validator-retry-");
process.env.SQLITE_PATH = scratch + "/r.sqlite";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleValidator, resetValidatorCachesForTests, ownValidatorHost, BEACON_SOURCES } from "../src/handlers/validator";

const fixture = (n: string) => readFileSync("tests/fixtures/validator-effective/" + n + ".json", "utf8");
const [CHAINSAFE, PUBLICNODE, STAKELY] = [BEACON_SOURCES[0], BEACON_SOURCES[1], BEACON_SOURCES[2]];

function transport(opts: { delayMs?: Record<string, number>; down?: string[]; disagree?: boolean } = {}) {
  const legCalls: string[] = [];
  const f = vi.fn(async (u: unknown) => {
    const url = String(u);
    const name = url.startsWith(PUBLICNODE) ? "publicnode" : url.startsWith(STAKELY) ? "stakely" : "other";
    if (name === "other") throw new Error("unavailable");
    if (url.includes("/root")) return new Response(fixture(name + "-root"));
    if (url.includes("/headers/")) throw new Error("no optional probe");
    legCalls.push(name);
    if (opts.down?.includes(name)) throw new Error("unavailable");
    const d = opts.delayMs?.[name];
    if (d) await new Promise((r) => setTimeout(r, d));
    if (opts.disagree && name === "stakely") {
      const body = JSON.parse(fixture("stakely-0"));
      body.data.validator.effective_balance = "33000000000"; // same captured body with one field changed
      return new Response(JSON.stringify(body));
    }
    return new Response(fixture(name + "-0"));
  }) as unknown as typeof fetch;
  return { f, legCalls };
}
/** Hold a source busy the way a running request would. Returns release(). */
function holdBusy(base: string): () => void {
  let release!: () => void;
  void ownValidatorHost(base, () => new Promise<void>((r) => (release = r))).catch(() => {});
  return () => release();
}
let warn: ReturnType<typeof vi.spyOn>;
const labelLines = () => warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes("validator_first_attempt_failure")).map((l: string) => JSON.parse(l));
beforeEach(() => { vi.useFakeTimers(); resetValidatorCachesForTests(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); warn.mockRestore(); resetValidatorCachesForTests(); });

it("3 concurrent identical calls share one verification and return the same 200", async () => {
  const release = holdBusy(CHAINSAFE);
  const t = transport();
  const ps = [1, 2, 3].map(() => handleValidator({ validator_index: "0" }, { fetchImpl: t.f }));
  await vi.advanceTimersByTimeAsync(50);
  const [a, b, c] = await Promise.all(ps);
  expect(a.verdict).toBe("verified");
  expect(a.effective_balance).toBe(34000000000);
  expect(b).toBe(a);
  expect(c).toBe(a);
  expect(t.legCalls.filter((n) => n === "publicnode")).toHaveLength(1);
  expect(t.legCalls.filter((n) => n === "stakely")).toHaveLength(1);
  release();
});

it("first attempt refused fast by a busy source, retry succeeds: 200 and one label line", async () => {
  const release = holdBusy(PUBLICNODE);
  setTimeout(release, 100);
  const t = transport();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f });
  await vi.advanceTimersByTimeAsync(400);
  const out = await p;
  expect(out.verdict).toBe("verified");
  expect(out.effective_balance).toBe(34000000000);
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: true, retry_outcome: "ok", elapsed_bucket: "lt_1s" }]);
});

it("first and retry both fail: the same 502 QUORUM_UNREACHABLE, retry_outcome failed, total under 4500 ms", async () => {
  const release = holdBusy(PUBLICNODE);
  const t = transport();
  const started = Date.now();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(String(err.message)).toMatch(/^quorum unreachable: could not agree on a current finalized state root/);
  expect(Date.now() - started).toBeLessThanOrEqual(4500);
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: true, retry_outcome: "failed", elapsed_bucket: "lt_1s" }]);
  release();
});

it("a first attempt that already used 1500 ms or more is not retried", async () => {
  const release = holdBusy(CHAINSAFE);
  const t = transport({ delayMs: { publicnode: 1600, stakely: 1600 }, disagree: true });
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(t.legCalls.filter((n) => n === "publicnode")).toHaveLength(1);
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: false, retry_outcome: "not_attempted", elapsed_bucket: "1_2s" }]);
  release();
});

it("an upstream failure with every source free is not retried and does not double upstream calls", async () => {
  const t = transport({ down: ["stakely"] });
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(t.legCalls.filter((n) => n === "publicnode")).toHaveLength(1);
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ retried: false, retry_outcome: "not_attempted" });
  expect(["legs_failed", "no_agreement"]).toContain(lines[0].fail_class);
});

it("a failed shared flight does not poison the next call", async () => {
  const release = holdBusy(PUBLICNODE);
  const t = transport();
  const failed = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  const follower = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(1000);
  const [e1, e2] = await Promise.all([failed, follower]);
  expect(e1.code).toBe("QUORUM_UNREACHABLE");
  expect(e2).toBe(e1);
  release();
  await vi.advanceTimersByTimeAsync(10);
  const out = await handleValidator({ validator_index: "0" }, { fetchImpl: t.f });
  expect(out.verdict).toBe("verified");
});

it("no label line contains a host name, URL or index value", async () => {
  const release = holdBusy(PUBLICNODE);
  setTimeout(release, 100);
  const t = transport();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f });
  await vi.advanceTimersByTimeAsync(400);
  await p;
  const raw = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes("validator_first_attempt_failure")).join("\n");
  expect(raw).not.toMatch(/publicnode|stakely|chainsafe|blockreq|https?:|validator_index|"0"/i);
  expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["elapsed_bucket", "event", "fail_class", "retried", "retry_outcome"]);
});

it("no retry while hung IO still holds the sources (retry could only be refused again)", async () => {
  const releases = BEACON_SOURCES.map((b) => holdBusy(b));
  const t = transport();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "no_eligible_hosts", retried: false, retry_outcome: "not_attempted", elapsed_bucket: "lt_1s" }]);
  releases.forEach((r) => r());
});
