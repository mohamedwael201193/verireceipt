// Brief 10: wallet_quorum_failed and weather_check_failed closed-label log lines. Every failing leg, empty body and
// outage here is an INJECTED fetch behaviour (labelled synthetic); the METAR body is the real HECA body recorded
// 2026-11-23 (tests/fixtures/weather-check), and where it is edited the test says so. Handlers, quorum and loggers are real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = mkdtempSync("/tmp/brief10-") + "/db";
import { handleBalance } from "../src/handlers/walletBalance";
import { resetWalletBudgetForTests } from "../src/handlers/walletPinnedRpc";
import { handleWeatherCheck, resetWeatherSourcesForTests, weatherParseReason } from "../src/handlers/weatherCheck";
import { CHAIN_RPCS, WALLET_QUORUM_SPARES } from "../src/config/chains";

const warns = (event: string): Array<Record<string, unknown>> => vi.mocked(console.warn).mock.calls
  .map((c) => { try { return JSON.parse(String(c[0])); } catch { return undefined; } })
  .filter((l): l is Record<string, unknown> => l?.event === event);
const only = (event: string): Record<string, unknown> => { const f = warns(event); expect(f).toHaveLength(1); return f[0]; };
beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); resetWalletBudgetForTests(); resetWeatherSourcesForTests(); });
/** No URL, host, hex run, address or free text: only closed labels, booleans and small counts. */
function expectClosed(line: Record<string, unknown>, extra: string[] = []): void {
  const raw = JSON.stringify(line);
  expect(raw).not.toMatch(/https?:|:\/\/|0x|[0-9a-f]{8}|blastapi|drpc|mevblocker|aviationweather|open-meteo|\.com|\.org|\.gov/i);
  for (const e of extra) expect(raw.includes(e)).toBe(false);
}

// ---------------- wallet ----------------
const address = "0x1111111111111111111111111111111111111111";
const hash = "0x" + "a".repeat(64);
type Leg = "ok" | "http503" | "garbage" | "diff" | "transport";
/** `legs[i]` is the behaviour of rpc i for balance reads; finalized-head reads always answer unless `heads` says otherwise. */
function walletStub(legs: Leg[], opts: { heads?: boolean[]; chain?: string; erc20Garbage?: boolean; spares?: Leg[] } = {}): void {
  const chain = opts.chain ?? "ethereum";
  const primaries = CHAIN_RPCS[chain];
  // The handler can now try this chain's spare endpoints when a primary is throttled or hung (2026-12-06).
  // The spares are real URLs, so the harness models them: an unrecognised URL used to fall through to "ok",
  // which let a test meaning "these legs fail" reach a spare that answered and turn the pinned 502 into a 200.
  // A spare nobody asked about is unreachable here, and a test that wants a spare to answer says so.
  const urls = [...primaries, ...(WALLET_QUORUM_SPARES[chain] ?? [])];
  const headHex = (i: number): string => ["0x70", "0x68", "0x66"][i] ?? "0x70";
  vi.stubGlobal("fetch", async (u: unknown, init?: { body?: unknown }) => {
    const q = JSON.parse(String(init?.body));
    const n = urls.indexOf(String(u));
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    if (q.method === "eth_getBlockByNumber") {
      if (opts.heads && !opts.heads[n]) throw new TypeError("fetch failed");
      return ok({ number: q.params[0] === "finalized" ? headHex(n) : q.params[0], hash });
    }
    const mode: Leg = n < 0 ? "transport" : n < primaries.length ? (legs[n] ?? "ok") : (opts.spares?.[n - primaries.length] ?? "transport");
    if (mode === "http503") return new Response("down", { status: 503 });
    if (mode === "garbage") return new Response("<html>not json</html>", { status: 200 });
    if (mode === "transport") throw new TypeError("fetch failed");
    if (q.method === "eth_getBalance") return ok(mode === "diff" ? "0x" + (n + 1).toString(16) : "0xde0b6b3a7640000");
    if (q.method === "eth_call") return ok(opts.erc20Garbage ? "zz" : "0x" + "1".padStart(64, "0"));
    return ok("0x2");
  });
}
// The handler answers a limitation instead of rejecting, so the settled value is the answer object:
// the resolve path returns it unchanged and the reject path still surfaces the error.
const callBalance = (extra: Record<string, string> = {}, chain = "ethereum"): Promise<unknown> =>
  handleBalance({ chain, address, ...extra }).then((v) => v, (e) => e);

describe("wallet_quorum_failed", () => {
  it("pin stage: one valid head is served by the single-source floor, with the pin's own leg counts logged", async () => {
    walletStub(["ok", "ok", "ok"], { heads: [true, false, false] });
    // Was PIN_HEADS_UNAVAILABLE: a refusal scores zero, and one source that named a head and read a balance is a
    // measured value. The floor serves it as single_source, named, with no quorum claimed.
    const out: any = await handleBalance({ chain: "ethereum", address });
    // One leg pinned the head and two agreed on the balance, so the balance is a real 2-leg answer while the
    // head is one leg's: the answer says so in the singular and never claims a head quorum.
    expect(out.verdict).toBe("verified");
    expect(out.balance).toEqual(expect.any(Number));
    expect(String(out.answer)).toContain("the one observed finalized head");
    expect(String(out.answer)).not.toContain("observed finalized heads");
    const l = only("wallet_quorum_failed");
    // toEqual, not toMatchObject: dropping leg_classes and elapsed_ms_bucket would let the line lose fields no
    // other test asserts.
    expect(l).toEqual({ event: "wallet_quorum_failed", stage: "pin", reason: "pin_failed", pin_failure: "heads_unavailable",
      chain_class: "ethereum", leg_count: 3, answered_count: 1, leg_classes: { other: 4 }, elapsed_ms_bucket: "le_4000", is_native: true });
    expectClosed(l);
  });
  it("pin stage: heads below the minimum block number give head_too_low", async () => {
    const urls = CHAIN_RPCS.ethereum;
    vi.stubGlobal("fetch", async (u: unknown, init?: { body?: unknown }) => { // synthetic: every head reports block 3
      const q = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0x3", hash } }));
    });
    expect(await callBalance()).toMatchObject({ measured: false, reason_code: "PIN_HEADS_UNAVAILABLE" });
    expect(only("wallet_quorum_failed")).toMatchObject({ stage: "pin", pin_failure: "head_too_low", answered_count: 3, leg_classes: null });
  });
  it("transport errors carrying a system code (cause) count as transport", async () => {
    const urls = CHAIN_RPCS.ethereum;
    vi.stubGlobal("fetch", async (u: unknown, init?: { body?: unknown }) => {
      const q = JSON.parse(String(init?.body));
      const n = urls.indexOf(String(u));
      if (q.method === "eth_getBlockByNumber") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: q.params[0] === "finalized" ? ["0x70", "0x68", "0x66"][n] : q.params[0], hash } }));
      throw Object.assign(new Error("boom"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) }); // synthetic
    });
    await callBalance();
    // Five legs, not three: a dead socket earns a spare, and this stub throws for every URL, so both
    // spares fail the same way. leg_count stays the three primaries the caller declared.
    expect(only("wallet_quorum_failed")).toMatchObject({ leg_classes: { transport: 5 } });
  });
  it("disagreement with exactly 2 answers and 1 failed leg is still a disagreement", async () => {
    walletStub(["diff", "diff", "http503"]);
    expect(await callBalance()).toMatchObject({ measured: false, reason_code: "QUORUM_DISAGREEMENT" });
    expect(only("wallet_quorum_failed")).toMatchObject({ reason: "disagreement", answered_count: 2, leg_classes: { http_other: 1 } });
  });
  it("below_quorum: 1 answer is served by the floor, with http and garbage failures counted, is_native true", async () => {
    walletStub(["ok", "http503", "garbage"]);
    // Was QUORUM_UNREACHABLE: the one source that answered a head and a balance is served as single_source.
    const out: any = await handleBalance({ chain: "ethereum", address });
    expect(out.verdict).toBe("single_source");
    expect(out.balance).toEqual(expect.any(Number));
    expect(String(out.answer)).toContain("a single source is not a quorum");
    const l = only("wallet_quorum_failed");
    expect(l).toMatchObject({ stage: "round2_repoll", reason: "below_quorum", chain_class: "ethereum", leg_count: 3, answered_count: 1,
      leg_classes: { http_other: 1, garbage: 1 }, elapsed_ms_bucket: "le_4000", is_native: true });
    expectClosed(l);
  });
  it("disagreement: 3 different answers, QUORUM_DISAGREEMENT unchanged, empty leg_classes", async () => {
    walletStub(["diff", "diff", "diff"]);
    const err = await callBalance();
    expect(err).toMatchObject({ measured: false, reason_code: "QUORUM_DISAGREEMENT" });
    const l = only("wallet_quorum_failed");
    expect(l).toMatchObject({ reason: "disagreement", answered_count: 3, leg_classes: {} });
    expectClosed(l);
  });
  it("transport failures count as transport; ERC-20 path sets is_native false", async () => {
    walletStub(["transport", "transport", "transport"]);
    await callBalance();
    expect(only("wallet_quorum_failed")).toMatchObject({ answered_count: 0, leg_classes: { transport: 5 }, reason: "below_quorum" });
    vi.mocked(console.warn).mockClear();
    walletStub(["ok", "ok", "ok"], { erc20Garbage: true });
    const err = await callBalance({ token: "0x" + "2".repeat(40) });
    expect(err).toMatchObject({ measured: false, reason_code: "QUORUM_UNREACHABLE" });
    // Garbage is not a throttle or a timeout, so no spare is earned here: three legs tried, three garbage.
    expect(only("wallet_quorum_failed")).toMatchObject({ is_native: false, leg_classes: { garbage: 3 }, answered_count: 0 });
  });
  it("chain_class is the closed chain on another supported chain", async () => {
    walletStub(["http503", "http503", "http503"], { chain: "base" });
    await callBalance({}, "base");
    expect(only("wallet_quorum_failed").chain_class).toBe("base");
  });
  it("timeouts count as timeout (fake timers, hanging legs)", async () => {
    vi.useFakeTimers();
    const urls = CHAIN_RPCS.ethereum;
    vi.stubGlobal("fetch", (u: unknown, init?: { body?: unknown }) => {
      const q = JSON.parse(String(init?.body));
      const n = urls.indexOf(String(u));
      if (q.method === "eth_getBlockByNumber") return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: q.params[0] === "finalized" ? ["0x70", "0x68", "0x66"][n] : q.params[0], hash } })));
      if (n === 2) return new Promise<Response>(() => {}); // hangs: the 4 s caller deadline fires
      return Promise.resolve(new Response("down", { status: 503 }));
    });
    const p = callBalance();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toMatchObject({ measured: false, reason_code: "QUORUM_UNREACHABLE" });
    // This stub answers 503 on every URL except the hanging leg, so the two spares it now reaches are 503 too.
    expect(only("wallet_quorum_failed")).toMatchObject({ leg_classes: { http_other: 4, timeout: 1 }, answered_count: 0, elapsed_ms_bucket: "le_10000" });
  });
  it("a throwing logger leaves the answer untouched; success logs nothing", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("x"); });
    walletStub(["ok", "http503", "garbage"]);
    // The single-source floor serves this read; a logger that throws must not change the answer it serves.
    expect(await handleBalance({ chain: "ethereum", address })).toMatchObject({ verdict: "single_source", balance: expect.any(Number) });
    vi.mocked(console.warn).mockReset().mockImplementation(() => {});
    walletStub(["ok", "ok", "ok"]);
    // toBeTruthy() was vacuous: a limitation object satisfies it too. A success envelope carries no
    // measured field in this family, so the test names what only a measurement has - a number balance
    // and a verified verdict.
    expect(await handleBalance({ chain: "ethereum", address })).toMatchObject({ verdict: "verified", balance: expect.any(Number) });
    expect(warns("wallet_quorum_failed")).toHaveLength(0);
  });
});

// ---------------- weather ----------------
const heca = readFileSync(join(__dirname, "fixtures/weather-check/metar-heca.json"), "utf8");
const geo = JSON.stringify({ results: [{ name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", admin1: "Cairo", country_code: "EG" }] });
const stationsOf = (n: number) => JSON.stringify(Array.from({ length: n }, (_v, i) => ({ icaoId: "HE" + String.fromCharCode(65 + i) + "A", lat: 30.1 + i * 0.01, lon: 31.4, siteType: ["METAR"] })));
type Metar = string | "503" | "429" | "403" | "404" | "hang";
function weatherStub(metar: Metar, stations = 1): void {
  vi.stubGlobal("fetch", (url: unknown) => {
    const u = String(url);
    if (u.startsWith("https://geocoding-api.open-meteo.com/")) return Promise.resolve(new Response(geo, { status: 200 }));
    if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return Promise.resolve(new Response(stationsOf(stations), { status: 200 }));
    if (metar === "hang") return new Promise<Response>(() => {});
    if (/^\d{3}$/.test(metar)) return Promise.resolve(new Response("x", { status: Number(metar) }));
    return Promise.resolve(new Response(metar, { status: 200 }));
  });
}
const callWeather = (location: string): Promise<unknown> => handleWeatherCheck({ location }).then((v) => v, (e) => e);
const fresh = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-23T00:00:00Z")); };

describe("weather_check_failed", () => {
  it.each([["503", "http_5xx"], ["429", "http_429"], ["403", "http_403"], ["404", "http_other"]])("metar_unreachable on HTTP %s: fetch_class %s, 502 METAR_UNREACHABLE unchanged", async (status, cls) => {
    weatherStub(status as Metar);
    const err = await callWeather("HECA");
    expect(err).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only("weather_check_failed");
    expect(l).toEqual({ event: "weather_check_failed", reason: "metar_unreachable", fetch_class: cls, tried_count: "1", candidates_bucket: "0",
      used_icao_fallthrough: false, elapsed_ms_bucket: "le_1000",
      // Brief 11 added these closed fields to the same line.
      first_fail_class: cls, fail_class_counts: { [cls as string]: 1 }, attempts_started_bucket: "1",
      budget_left_at_first_fail_bucket: "le_9000", station_rank_of_first_fail_bucket: "1" });
    expectClosed(l, ["HECA"]);
  });
  it("metar_unreachable on a hung source: fetch_class timeout", async () => {
    vi.useFakeTimers();
    weatherStub("hang");
    const p = callWeather("HECA");
    await vi.advanceTimersByTimeAsync(20000);
    expect(await p).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    expect(only("weather_check_failed")).toMatchObject({ reason: "metar_unreachable", fetch_class: "timeout" });
  });
  it.each([[3, "2-3"], [4, "4+"], [1, "1"]])("candidate and tried buckets for %s stations", async (n, bucket) => {
    weatherStub("[]", n as number);
    await callWeather("Cairo");
    expect(only("weather_check_failed")).toMatchObject({ tried_count: bucket, candidates_bucket: bucket });
  });
  it("HTTP 599 is http_5xx", async () => {
    weatherStub("599");
    await callWeather("HECA");
    expect(only("weather_check_failed")).toMatchObject({ fetch_class: "http_5xx" });
  });
  it("a source that is already out of budget reads as budget_exhausted (Brief 11 split; was other), replacing an earlier timeout class", async () => {
    vi.useFakeTimers();
    weatherStub("hang", 2); // first METAR hangs to the 9 s budget; the second starts after it and is refused unread
    const p = callWeather("Cairo");
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    expect(only("weather_check_failed")).toMatchObject({ reason: "metar_unreachable", fetch_class: "budget_exhausted", tried_count: "2-3", elapsed_ms_bucket: "le_10000" });
  });
  it("elapsed bucket for a slow but answered failure: le_4000", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("x", { status: 503 })), 2000)));
    const p = callWeather("HECA");
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    expect(only("weather_check_failed")).toMatchObject({ fetch_class: "http_5xx", elapsed_ms_bucket: "le_4000" });
  });
  it("station_not_found: explicit station with an empty METAR list", async () => {
    weatherStub("[]");
    expect(await callWeather("icao:ZZZZ")).toMatchObject({ reason_code: "STATION_NOT_FOUND", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only("weather_check_failed");
    expect(l).toMatchObject({ reason: "station_not_found", fetch_class: "none", tried_count: "1", candidates_bucket: "0", used_icao_fallthrough: false });
    expectClosed(l, ["ZZZZ"]);
  });
  it("no_usable_station: place with 5 candidates (4+), none reports, tried 4+", async () => {
    weatherStub("[]", 5);
    expect(await callWeather("Cairo")).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only("weather_check_failed");
    expect(l).toMatchObject({ reason: "no_usable_station", tried_count: "4+", candidates_bucket: "4+", used_icao_fallthrough: false });
    expectClosed(l, ["Cairo", "Egypt"]);
  });
  it("no_usable_station with 2 candidates (2-3) and the ICAO fall-through flag set", async () => {
    weatherStub("[]", 2);
    expect(await callWeather("Zzzz")).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    expect(only("weather_check_failed")).toMatchObject({ reason: "no_usable_station", tried_count: "2-3", candidates_bucket: "2-3", used_icao_fallthrough: true });
  });
  it("unusable_obs: stale real HECA body, parse_reason stale, 422 unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-26T00:00:00Z"));
    weatherStub(heca);
    expect(await callWeather("HECA")).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only("weather_check_failed");
    expect(l).toMatchObject({ reason: "unusable_obs", fetch_class: "parse", parse_reason: "stale", tried_count: "1", candidates_bucket: "0" });
    expectClosed(l, ["stale or from"]);
  });
  it("unusable_obs reasons from edited real bodies (labelled): no_temp and bad_format", async () => {
    fresh();
    weatherStub(JSON.stringify([{ ...JSON.parse(heca)[0], temp: null }])); // derived: temperature removed
    await callWeather("HECA");
    expect(only("weather_check_failed")).toMatchObject({ reason: "unusable_obs", parse_reason: "no_temp" });
    vi.mocked(console.warn).mockClear();
    weatherStub("{\"not\":\"an array\"}"); // synthetic: wrong shape
    await callWeather("HECA");
    expect(only("weather_check_failed")).toMatchObject({ reason: "unusable_obs", parse_reason: "bad_format" });
  });
  it("weatherParseReason maps only the fixed parser messages", () => {
    expect([
      weatherParseReason("station observation is stale or from the future"), weatherParseReason("no matching measured station temperature"),
      weatherParseReason("invalid METAR response"), weatherParseReason("station record identity missing"), weatherParseReason("anything else"), weatherParseReason(undefined),
    ]).toEqual(["stale", "no_temp", "bad_format", "other", "other", "other"]);
  });
  it("a throwing logger leaves the 422 unchanged; success logs nothing", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("x"); });
    weatherStub("[]", 2);
    expect(await callWeather("Cairo")).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    vi.mocked(console.warn).mockReset().mockImplementation(() => {});
    fresh();
    weatherStub(heca);
    expect((await handleWeatherCheck({ location: "HECA" })).temperature_c).toBe(16);
    expect(warns("weather_check_failed")).toHaveLength(0);
  });
});
