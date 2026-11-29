// Single-flight and one gated retry for /v1/validator. Upstream bodies are the real captured fixtures in
// tests/fixtures/validator-effective (publicnode and stakely roots and validator 0); the transport itself
// is a stub (not a live call), and host busy/cooling state is set with the module's own ownValidatorHost.
import { it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
const scratch = mkdtempSync("/tmp/validator-retry-");
process.env.SQLITE_PATH = scratch + "/r.sqlite";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleValidator, resetValidatorCachesForTests, ownValidatorHost, noteSourceSlow, noteSource429, BEACON_SOURCES, VALIDATOR_BUSY_WAIT_MAX_MS } from "../src/handlers/validator";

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
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: true, retry_outcome: "ok", elapsed_bucket: "lt_1s", busy_wait_bucket: "none" }]);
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
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: true, retry_outcome: "failed", elapsed_bucket: "lt_1s", busy_wait_bucket: "none" }]);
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
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "hosts_busy", retried: false, retry_outcome: "not_attempted", elapsed_bucket: "1_2s", busy_wait_bucket: "none" }]);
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
  expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["busy_wait_bucket", "elapsed_bucket", "event", "fail_class", "retried", "retry_outcome"]);
});

it("no retry while hung IO still holds the sources (retry could only be refused again)", async () => {
  const releases = BEACON_SOURCES.map((b) => holdBusy(b));
  const t = transport();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(labelLines()).toEqual([{ event: "validator_first_attempt_failure", fail_class: "no_eligible_hosts", retried: false, retry_outcome: "not_attempted", elapsed_bucket: "lt_1s", busy_wait_bucket: "200_400ms" }]);
  releases.forEach((r) => r());
});

// Brief O: bounded wait for busy hosts before the one retry. Three of the four sources are held busy so the first attempt cannot start a quorum.
const holdThree = () => [CHAINSAFE, PUBLICNODE, STAKELY].map((b) => holdBusy(b));
const releaseAfter = (rs: Array<() => void>, ms: number) => setTimeout(() => rs.forEach((r) => r()), ms);

it("O(a): hosts free at +150 ms: retry at about +150 ms, 200, retried true, bucket lt_200ms", async () => {
  releaseAfter(holdThree(), 150);
  const t = transport();
  const started = Date.now();
  let doneAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).then((o) => { doneAt = Date.now() - started; return o; });
  await vi.advanceTimersByTimeAsync(1000);
  const out = await p;
  expect(out.verdict).toBe("verified");
  expect(doneAt).toBeLessThan(150 + 100 + 300); // no stacked 300 ms delay
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ retried: true, retry_outcome: "ok", busy_wait_bucket: "lt_200ms" });
  expect(["hosts_busy", "no_eligible_hosts"]).toContain(lines[0].fail_class);
});

it("O(a2): the retry starts at once when hosts free, without the 300 ms delay on top of the wait", async () => {
  releaseAfter(holdThree(), 150);
  const t = transport();
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f });
  await vi.advanceTimersByTimeAsync(149);
  expect(t.legCalls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(60); // one poll after the release
  expect(t.legCalls.length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(500);
  await p;
});

it("O(b): hosts busy for 500 ms: no retry, original 502, not_attempted, bucket 200_400ms, total under 700 ms", async () => {
  releaseAfter(holdThree(), 500);
  const t = transport();
  const started = Date.now();
  let failedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => { failedAt = Date.now() - started; return e; });
  await vi.advanceTimersByTimeAsync(1000);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(failedAt).toBeGreaterThanOrEqual(VALIDATOR_BUSY_WAIT_MAX_MS);
  expect(failedAt).toBeLessThan(700);
  expect(t.legCalls).toHaveLength(0);
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ retried: false, retry_outcome: "not_attempted", busy_wait_bucket: "200_400ms" });
});

it("O(c): every source cooling, none busy: no wait, no retry, bucket none", async () => {
  BEACON_SOURCES.forEach((b) => noteSourceSlow(b));
  const t = transport();
  const started = Date.now();
  let failedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).then((o) => ({ ok: o }), (e) => { failedAt = Date.now() - started; return { err: e }; });
  await vi.advanceTimersByTimeAsync(4500);
  const r = await p;
  const lines = labelLines();
  if ("err" in r) {
    expect(failedAt).toBeLessThan(VALIDATOR_BUSY_WAIT_MAX_MS);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ retried: false, busy_wait_bucket: "none" });
    expect(["hosts_cooling", "no_eligible_hosts"]).toContain(lines[0].fail_class);
  } else {
    expect(lines).toHaveLength(0); // the existing cooldown bypass served it on the first attempt: nothing to wait for
  }
});

it("O(d): legs_failed or no_agreement: no wait, no retry, bucket none", async () => {
  const t = transport({ down: ["stakely"] });
  const started = Date.now();
  let failedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => { failedAt = Date.now() - started; return e; });
  await vi.advanceTimersByTimeAsync(4500);
  await p;
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(["legs_failed", "no_agreement"]).toContain(lines[0].fail_class);
  expect(lines[0]).toMatchObject({ retried: false, retry_outcome: "not_attempted", busy_wait_bucket: "none" });
});

it("O(f): the retry after a wait also fails QUORUM_UNREACHABLE: the original error is kept", async () => {
  releaseAfter(holdThree(), 100);
  const t = transport({ down: ["publicnode", "stakely"] });
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => e);
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(String(err.message)).toMatch(/^quorum unreachable: could not agree on a current finalized state root/);
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ retried: true, retry_outcome: "failed", busy_wait_bucket: "lt_200ms" });
});

it("O(g): the wait is clipped by the request deadline", async () => {
  const rs = holdThree();
  const t = transport();
  const started = Date.now();
  let failedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f, timeoutMs: 250 }).catch((e) => { failedAt = Date.now() - started; return e; });
  await vi.advanceTimersByTimeAsync(1000);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(failedAt).toBeLessThanOrEqual(250);
  expect(t.legCalls).toHaveLength(0);
  expect(labelLines()[0]).toMatchObject({ retried: false, retry_outcome: "not_attempted", busy_wait_bucket: "200_400ms" });
  rs.forEach((r) => r());
});

it("O worst case: wait plus retry never passes the 4500 ms request deadline", async () => {
  const rs = holdThree();
  releaseAfter(rs, 390);
  const t = transport({ delayMs: { publicnode: 9000, stakely: 9000 } });
  const started = Date.now();
  let endedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).then(() => { endedAt = Date.now() - started; }, () => { endedAt = Date.now() - started; });
  await vi.advanceTimersByTimeAsync(6000);
  await p;
  expect(endedAt).toBeLessThanOrEqual(4500);
});

// Cooling hosts carry a 429 cooldown as well, so the existing slow-cooldown bypass cannot serve them and the first attempt really refuses.
async function expectNoWait(setup: () => void, classes: string[]) {
  setup();
  const t = transport();
  const started = Date.now();
  let failedAt = 0;
  const p = handleValidator({ validator_index: "0" }, { fetchImpl: t.f }).catch((e) => { failedAt = Date.now() - started; return e; });
  await vi.advanceTimersByTimeAsync(4500);
  const err = await p;
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  expect(failedAt).toBeLessThan(VALIDATOR_BUSY_WAIT_MAX_MS);
  const lines = labelLines();
  expect(lines).toHaveLength(1);
  expect(classes).toContain(lines[0].fail_class);
  expect(lines[0]).toMatchObject({ retried: false, retry_outcome: "not_attempted", busy_wait_bucket: "none" });
}
const cool = (b: string) => { noteSourceSlow(b); noteSource429(b, 10000); };

it("O(c2): hosts_cooling (three cooling, none busy): no wait, no retry, bucket none", async () => {
  await expectNoWait(() => [BEACON_SOURCES[0], BEACON_SOURCES[1], BEACON_SOURCES[3]].forEach(cool), ["hosts_cooling"]);
});

it("O(c3): mixed busy and cooling: no wait, no retry, bucket none", async () => {
  await expectNoWait(() => { holdBusy(CHAINSAFE); holdBusy(PUBLICNODE); cool(STAKELY); cool(BEACON_SOURCES[3]); }, ["no_eligible_hosts"]);
});
