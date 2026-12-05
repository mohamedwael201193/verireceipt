import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = join(mkdtempSync("/tmp/api-health-len-"), "receipts.sqlite");
import { handleApiHealth, resetHealthReuseForTests } from "../src/handlers/apiHealth";
import { answerDiagnostics } from "../src/core/answerClass";

afterEach(() => { vi.unstubAllGlobals(); });

const over = "https://example.com/" + "b".repeat(300); // 320 characters

describe("API_HEALTH_CHECK_GENERAL target length", () => {
  it("answers a target past the length limit with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleApiHealth({ url: over });
    expect(r.reason_code).toBe("URL_TOO_LONG");
    expect(r.url).toBeNull();
    expect(r.url_length).toBe(320);
    expect(r.url_limit).toBe(300);
    expect(r.healthy).toBeNull();
    expect(r.reachable).toBeNull();
    expect(r.http_status).toBeNull();
    expect(r.latency_ms).toBeNull();
    expect(r.http_attempted).toBe(false);
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(r.receipt.quorum_votes).toBeNull();
    expect(f).not.toHaveBeenCalled();
    // This branch writes no receipt row by design ("no receipt was written for this
    // answer"), so the evidence object is not retrievable; the length and limit that a
    // reader sees are pinned on the served envelope above.
    expect(answerDiagnostics("API_HEALTH_CHECK_GENERAL", r).answerClass?.health_result).toBe("not_measured");
  });
  it("names the limit and never repeats the target", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleApiHealth({ url: over });
    expect(String(r.answer)).toContain("is 320 characters");
    expect(String(r.answer)).toContain("at most 300 characters");
    expect(String(r.answer)).toContain("healthy and reachable are null (not false)");
    expect(String(r.answer)).toContain("This is not a health result");
    expect(JSON.stringify(r)).not.toContain("bbbbbbbbbb");
  });
  it("does not take this branch at the limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    const at = "https://example.com/" + "b".repeat(279); // 299 characters
    let out: any = null; let err: any = null;
    try { out = await handleApiHealth({ url: at }); } catch (error) { err = error; }
    expect(out?.reason_code).not.toBe("URL_TOO_LONG");
    expect(String(err?.code ?? "")).not.toBe("URL_TOO_LONG");
  });
});

describe("API_HEALTH_CHECK_GENERAL answer class on the measured path", () => {
  it("labels a measured answer as measured", async () => {
    resetHealthReuseForTests();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
    const r: any = await handleApiHealth({ url: "https://example.com/" });
    expect(r.reachable).toBe(true);
    expect(answerDiagnostics("API_HEALTH_CHECK_GENERAL", r).answerClass?.health_result).toBe("measured");
    resetHealthReuseForTests();
  });
});
