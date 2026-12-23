// Brief N: diagnostic error codes, refusal_param_class shapes and answer classes for
// /v1/academic-search, /v1/sports-score and /v1/vendor-verify. Upstream bodies are the real captured fixtures
// the existing tests use (Crossref, OpenAlex, NHL/MLB scoreboards, VIES); the transport is a stub, not a live call.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/refusal-asv-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { buildServer } from "../src/server";
import { recordRequestCompletion } from "../src/core/requestMetrics";
import { resetAcademicCacheForTests } from "../src/handlers/academicSourceCache";
import { resetOpenAlexForTests } from "../src/handlers/openAlexAcademic";

const fx = (p: string) => readFileSync(join(__dirname, "fixtures", p), "utf8");
const CROSSREF = fx("academic/crossref-verifiable-compute-receipts.json");
const OPENALEX = fx("openalex-works-20261125.json");
const NHL = fx("sports-score/nhl-2026-11-22.json");
const MLB = fx("sports-score/mlb-2026-06-15.json");
const LU_VALID = fx("vendor-verify/vies-lu-valid.json");
const DE_INVALID = fx("vendor-verify/vies-de-invalid.json");

let lines: string[];
let restore: Array<() => void> = [];
beforeEach(() => {
  lines = [];
  const grab = (m: unknown) => { lines.push(String(m)); };
  for (const k of ["info", "warn", "log"] as const) { const s = vi.spyOn(console, k).mockImplementation(grab); restore.push(() => s.mockRestore()); }
});
afterEach(() => { restore.forEach((r) => r()); restore = []; vi.unstubAllGlobals(); vi.useRealTimers(); resetAcademicCacheForTests(); resetOpenAlexForTests(); });
const parsed = () => lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
const refusal = () => parsed().filter((o) => o.event === "refusal_param_class");
const complete = () => parsed().filter((o) => o.event === "request_complete");

async function get(url: string) {
  const app = buildServer();
  const res = await app.inject({ method: "GET", url });
  await app.close();
  return res;
}

describe("diagnostic error codes reach request_complete unchanged", () => {
  const cases: Array<[string, string, number]> = [
    ["/v1/academic-search", "QUERY_TOO_LONG", 400], ["/v1/academic-search", "CROSSREF_UNREACHABLE", 502], ["/v1/academic-search", "CROSSREF_BAD_BODY", 502],
    ["/v1/sports-score", "AMBIGUOUS_DATE", 400], ["/v1/sports-score", "INVALID_DATE", 400], ["/v1/sports-score", "INVALID_GAME", 400], ["/v1/sports-score", "AMBIGUOUS_GAME", 400],
    ["/v1/sports-score", "SCORE_NOT_FINAL", 502], ["/v1/sports-score", "FOOTBALL_UNAVAILABLE", 502], ["/v1/sports-score", "NHL_SCOREBOARD_UNAVAILABLE", 502],
    ["/v1/sports-score", "MLB_SCOREBOARD_UNAVAILABLE", 502], ["/v1/sports-score", "SPORTS_HISTORY_UNAVAILABLE", 502],
    ["/v1/vendor-verify", "AMBIGUOUS_VAT", 400], ["/v1/vendor-verify", "INVALID_VENDOR", 400], ["/v1/vendor-verify", "INVALID_VAT", 400],
    ["/v1/vendor-verify", "VIES_UNREACHABLE", 502], ["/v1/vendor-verify", "VIES_MALFORMED", 502], ["/v1/vendor-verify", "VIES_ERROR", 502], ["/v1/vendor-verify", "VIES_SCOPE", 422],
  ];
  it.each(cases)("%s %s", (route, code, status) => {
    recordRequestCompletion(route, status, 3, { query: {}, errorCode: code });
    expect(complete()).toHaveLength(1);
    expect(complete()[0].error_code).toBe(code);
    expect(refusal()[0].error_code).toBe(code);
  });
  it("a code outside the list is still OTHER_ERROR", () => {
    recordRequestCompletion("/v1/sports-score", 400, 3, { query: {}, errorCode: "SOMETHING_ELSE_ENTIRELY" });
    expect(complete()[0].error_code).toBe("OTHER_ERROR");
  });
});

describe("refusal_param_class shapes (real handler refusals)", () => {
  it("news search: a query past the shared cap logs only the closed length bucket in answer_class", async () => {
    // BASE-RED CORRECTION (23 Dec): this case drove a 300-character query and expected a refusal, which stopped being
    // true when the shared news cap went to 512 (d6d4a02, re-cut onto this tree as 62cfa86). A 300-character query is
    // ANSWERED now, which is the point of the cap change, so the case is driven past the cap instead - and it asserts
    // the refusal names the shared cap rather than a private 120.
    const over = "word ".repeat(120);
    expect(over.length).toBe(600);
    const res = await get("/v1/news-search?query=" + encodeURIComponent(over));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("QUERY_TOO_LONG");
    expect(String(res.json().message)).toContain("at most 512 characters");
    const done = complete()[0];
    expect(done).toMatchObject({ intent: "NEWS_SEARCH_GENERAL", error_code: "QUERY_TOO_LONG", answer_class: { query_len_bucket: "257-1024" } });
  });
  it("academic: 2002-byte query", async () => {
    const q = "é".repeat(1001); // 2002 bytes
    const res = await get("/v1/academic-search?query=" + encodeURIComponent(q) + "&year=2020");
    expect(res.json().code).toBe("QUERY_TOO_LONG");
    expect(Object.keys(refusal()[0]).sort()).toEqual(["error_code", "event", "has_non_ascii", "has_recent_word", "has_year_param", "intent", "query_len_bucket", "query_word_bucket", "status", "year_in_text"]);
    expect(refusal()[0]).toMatchObject({ intent: "ACADEMIC_SEARCH_GENERAL", error_code: "QUERY_TOO_LONG", query_len_bucket: ">256", query_word_bucket: "1", has_non_ascii: true, has_year_param: true, year_in_text: false, has_recent_word: false });
    expect(complete()[0].error_code).toBe("QUERY_TOO_LONG");
  });
  it("academic: word and year shapes", () => {
    recordRequestCompletion("/v1/academic-search", 400, 1, { query: { query: "latest graph neural network surveys 2021" }, errorCode: "INVALID_YEAR" });
    expect(refusal()[0]).toMatchObject({ query_len_bucket: "17-64", query_word_bucket: "4-8", has_non_ascii: false, has_year_param: false, year_in_text: true, has_recent_word: true });
  });
  it("sports: ambiguous game (real NHL fixture, two same-team games)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-22T18:00:00.000Z"));
    const rows = JSON.parse(NHL); rows.games.push({ ...rows.games[0], gameDate: "2026-11-21" });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api-web.nhle.com")) return new Response(u.includes("/score/2026-11-22") ? JSON.stringify(rows) : JSON.stringify({ games: [] }));
      if (u.includes("statsapi.mlb.com")) return new Response(MLB);
      return new Response(JSON.stringify({ matches: [] }));
    });
    const res = await get("/v1/sports-score?game=Rangers");
    expect(res.json().code).toBe("AMBIGUOUS_GAME");
    expect(Object.keys(refusal()[0]).sort()).toEqual(["error_code", "event", "football_word", "game_len_bucket", "has_date_token", "has_second_date", "intent", "separator_class", "status", "team_word_count"]);
    expect(refusal()[0]).toMatchObject({ intent: "SPORTS_SCORE_GENERAL", error_code: "AMBIGUOUS_GAME", game_len_bucket: "1-16", separator_class: "none", has_date_token: false, has_second_date: false, football_word: false, team_word_count: "1" });
    expect(complete()[0]).toMatchObject({ error_code: "AMBIGUOUS_GAME", answer_class: { league_class: "other", result_kind: "ambiguous", date_mode: "implicit", game_len_bucket: "1-16" } });
  });
  it("sports: shapes with separators, dates and football words", () => {
    const f = (game: string, code = "INVALID_GAME") => { lines = []; recordRequestCompletion("/v1/sports-score", 400, 1, { query: { game }, errorCode: code }); return refusal()[0]; };
    expect(f("Hurricanes at Rangers")).toMatchObject({ separator_class: "at", team_word_count: "2" });
    expect(f("Lakers vs Celtics")).toMatchObject({ separator_class: "vs", team_word_count: "2" });
    expect(f("Arsenal - Chelsea premier league")).toMatchObject({ separator_class: "dash", football_word: true, team_word_count: "3-4" });
    expect(f("Rangers 2026-11-22 and 2026-11-21", "AMBIGUOUS_DATE")).toMatchObject({ has_date_token: true, has_second_date: true });
    expect(f("Rangers yesterday")).toMatchObject({ has_date_token: true, has_second_date: false });
    expect(f("a b c d e f g vs h", "INVALID_GAME")).toMatchObject({ team_word_count: ">4" });
  });
  it("vendor: bad VAT", async () => {
    const res = await get("/v1/vendor-verify?vat_number=%23%2312");
    expect(res.json().code).toBe("INVALID_VAT");
    expect(Object.keys(refusal()[0]).sort()).toEqual(["error_code", "event", "has_vat", "has_vendor", "intent", "status", "vat_has_country_prefix", "vat_len_bucket", "vendor_len_bucket"]);
    expect(refusal()[0]).toMatchObject({ intent: "VENDOR_VERIFY_GENERAL", error_code: "INVALID_VAT", vendor_len_bucket: "0", vat_has_country_prefix: false, vat_len_bucket: "normal", has_vendor: false, has_vat: true });
    expect(complete()[0].error_code).toBe("INVALID_VAT");
  });
  it("vendor: vendor over 300 characters", async () => {
    const res = await get("/v1/vendor-verify?vendor=" + "V".repeat(301));
    expect(res.json().code).toBe("INVALID_VENDOR");
    expect(refusal()[0]).toMatchObject({ vendor_len_bucket: ">256", has_vendor: true, has_vat: false, vat_len_bucket: "empty" });
  });
});

describe("answer classes on 200 and refusal responses", () => {
  it("academic: Crossref fallback", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => { if (String(u).includes("openalex")) throw new Error("outage"); return new Response(CROSSREF); });
    const res = await get("/v1/academic-search?query=" + encodeURIComponent("verifiable compute receipts"));
    expect(res.statusCode).toBe(200);
    const c = complete()[0].answer_class;
    expect(c).toMatchObject({ source: "crossref", query_len_bucket: "17-64" });
    expect(["1-9", "10+", "0"]).toContain(c.result_bucket);
    expect(c.result_bucket).toBe(res.json().papers.length === 0 ? "0" : res.json().papers.length < 10 ? "1-9" : "10+");
  });
  it("academic: OpenAlex primary", async () => {
    vi.stubGlobal("fetch", async (u: unknown) => { if (String(u).includes("crossref")) throw new Error("unexpected fallback"); return new Response(OPENALEX); });
    const res = await get("/v1/academic-search?query=" + encodeURIComponent("attention is all you need"));
    expect(res.statusCode).toBe(200);
    expect(complete()[0].answer_class).toMatchObject({ source: "openalex", query_len_bucket: "17-64", result_bucket: res.json().papers.length < 10 ? "1-9" : "10+" });
  });
  it("sports: final NHL game, and not-found football fallback", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-22T18:00:00.000Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api-web.nhle.com")) return new Response(u.includes("/score/2026-11-22") ? NHL : JSON.stringify({ games: [] }));
      if (u.includes("statsapi.mlb.com")) return new Response(MLB);
      return new Response(JSON.stringify({ matches: [] }));
    });
    const a = await get("/v1/sports-score?game=" + encodeURIComponent("Hurricanes at Rangers"));
    expect(a.statusCode).toBe(200);
    expect(complete()[0].answer_class).toEqual({ league_class: "nhl", result_kind: "final", date_mode: "implicit", game_len_bucket: "17-64" });
    lines = [];
    const b = await get("/v1/sports-score?game=" + encodeURIComponent("Lakers vs Celtics 2026-11-22"));
    expect(b.statusCode).toBe(200);
    expect(complete()[0].answer_class).toEqual({ league_class: "other", result_kind: "not_found", date_mode: "explicit", game_len_bucket: "17-64" });
  });
  it("sports: matched game without a score", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-22T18:00:00.000Z"));
    const live = NHL.replace('"score": 2', '"x": 2');
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api-web.nhle.com")) return new Response(u.includes("/score/2026-11-22") ? live : JSON.stringify({ games: [] }));
      if (u.includes("statsapi.mlb.com")) return new Response(MLB);
      return new Response(JSON.stringify({ matches: [] }));
    });
    const res = await get("/v1/sports-score?game=" + encodeURIComponent("Hurricanes at Rangers"));
    expect(res.json().code).toBe("SCORE_NOT_FINAL");
    expect(complete()[0]).toMatchObject({ error_code: "SCORE_NOT_FINAL", answer_class: { league_class: "nhl", result_kind: "not_final" } });
  });
  const viesStub = (opts: { down?: boolean } = {}) => vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("ec.europa.eu")) { if (opts.down) throw new Error("vies outage"); return new Response(url.includes("/LU/") ? LU_VALID : DE_INVALID); }
    throw new Error("unexpected fetch " + url);
  });
  it("vendor: valid and invalid VIES verdicts keep the existing fields and add vies_outcome", async () => {
    viesStub();
    await get("/v1/vendor-verify?vendor=Amazon&vat_number=LU26375245");
    expect(complete()[0].answer_class).toEqual({ vat_has_country_prefix: true, vat_length_bucket: "normal", vies_outcome: "valid" });
    lines = [];
    await get("/v1/vendor-verify?vat_number=DE123456789");
    expect(complete()[0].answer_class).toMatchObject({ vies_outcome: "invalid" });
  });
  // A VIES OUTAGE IS NOT A REFUSAL (2026-12-19). This row used to assert a 502 for a VAT-only ask. That was the most
  // obvious shape of the ask returning a guaranteed zero, so it now answers the limitation with the number echoed and
  // no validity claimed - and the completion line still says the VIES outcome was unavailable.
  it("vendor: a VIES outage answers the limitation instead of refusing", async () => {
    viesStub({ down: true });
    const res = await get("/v1/vendor-verify?vat_number=LU26375245");
    expect(res.json().code).toBeUndefined();
    expect(String(res.json().answer).startsWith("VAT number LU26375245 could not be read")).toBe(true);
    expect(res.json().valid).toBeNull();
    expect(complete()[0]).toMatchObject({ error_code: null, answer_class: { vies_outcome: "unavailable" } });
  }, 20000);
});

describe("canary: no log line contains the input strings", () => {
  it("academic, sports and vendor inputs never reach a log line", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-22T18:00:00.000Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api-web.nhle.com")) return new Response(JSON.stringify({ games: [] }));
      if (u.includes("statsapi.mlb.com")) return new Response(JSON.stringify({ dates: [] }));
      if (u.includes("ec.europa.eu")) return new Response(DE_INVALID);
      throw new Error("outage");
    });
    const secrets = ["Zq9Canary", "Wombats", "QuokkaBank", "DE918273645"];
    await get("/v1/academic-search?query=" + encodeURIComponent("é".repeat(140) + " Zq9Canary"));
    await get("/v1/sports-score?game=" + encodeURIComponent("Wombats vs Quokkas 2026-11-22 2026-11-21"));
    await get("/v1/sports-score?game=" + encodeURIComponent("Wombats at Quokkas"));
    await get("/v1/vendor-verify?vendor=QuokkaBank&vat_number=" + secrets[3]);
    await get("/v1/vendor-verify?vendor=QuokkaBank&vat_number=zz%20QuokkaBank");
    const all = lines.join("\n");
    expect(complete().length).toBeGreaterThanOrEqual(4);
    for (const s of secrets) expect(all).not.toContain(s);
    expect(all).not.toMatch(/"é|vs Quokkas|Quokkas/);
  }, 30000);
});

describe("bucket helpers at their boundaries", () => {
  it("resultBucket and byteLenBucket", async () => {
    const { resultBucket, byteLenBucket } = await import("../src/core/answerClass");
    expect([0, 1, 9, 10, 11].map(resultBucket)).toEqual(["0", "1-9", "1-9", "10+", "10+"]);
    expect(["", "a", "a".repeat(16), "a".repeat(17), "a".repeat(64), "a".repeat(65), "a".repeat(256), "a".repeat(257)].map(byteLenBucket)).toEqual(["0", "1-16", "1-16", "17-64", "17-64", "65-256", "65-256", ">256"]);
    expect(byteLenBucket("é".repeat(129))).toBe(">256");
  });
});
