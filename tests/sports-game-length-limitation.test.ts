import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSportsScore } from "../src/handlers/sportsScore";

afterEach(() => { vi.unstubAllGlobals(); });

const over = "Hurricanes at Rangers " + "x".repeat(179); // 201 characters

describe("SPORTS_SCORE_GENERAL game length", () => {
  it("answers a game text past the limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleSportsScore({ game: over });
    expect(over.length).toBe(201);
    expect(r.reason_code).toBe("INVALID_GAME");
    expect(r.game_length).toBe(201);
    expect(r.game_limit).toBe(200);
    expect(r.found).toBeNull();
    expect(r.home_score).toBeNull();
    expect(r.away_score).toBeNull();
    expect(r.home_team).toBeNull();
    expect(r.away_team).toBeNull();
    expect(r.status).toBe("not_measured");
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(r.receipt.quorum_votes).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
  it("states the measured length and the limit, and never repeats the text", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSportsScore({ game: over });
    expect(String(r.answer)).toContain("is 201 characters");
    expect(String(r.answer)).toContain("at most 200 characters");
    expect(String(r.answer)).toContain("found is null (not false)");
    expect(String(r.answer)).toContain("not shortened to fit");
    // Both halves of the no-truncation reason, held as served sentences.
    expect(String(r.answer)).toContain("a shortened request names different teams");
    // The closing line that blocks the reading "no score found means no game".
    expect(String(r.answer)).toContain("This is not a result: no game was checked");
    expect(String(r.answer)).toContain("no game was checked");
    expect(JSON.stringify(r)).not.toContain("xxxx");
  });
  it("is not a result: no score claim and no team names", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSportsScore({ game: over });
    expect(r.found).not.toBe(false);
    expect(String(r.answer)).not.toContain("Final");
    expect(String(r.answer)).not.toContain("No completed game");
  });
});

it("does not fire the length guard on a 200-character game text: the boundary has a near side", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ dates: [], incidents: [] }))));
  const game = "x".repeat(200);
  let out: any = null; let err: any = null;
  try { out = await handleSportsScore({ game }); } catch (error) { err = error; }
  // Whatever the scoreboards answer, this must not be the length limitation.
  expect(out?.reason_code).not.toBe("INVALID_GAME");
  expect(out?.status).not.toBe("not_measured");
  expect(String(err?.code ?? "")).not.toBe("INVALID_GAME");
});

it("the answer-class log label is not_measured, not a result kind", async () => {
  const { answerDiagnostics } = await import("../src/core/answerClass");
  vi.stubGlobal("fetch", vi.fn());
  const r: any = await handleSportsScore({ game: over });
  const cls = answerDiagnostics("SPORTS_SCORE_GENERAL", r).answerClass as any;
  expect(cls?.result_kind).toBe("not_measured");
  expect(cls?.result_kind).not.toBe("not_found");
});
