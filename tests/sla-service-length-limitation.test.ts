import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSlaCompliance } from "../src/handlers/slaCompliance";

afterEach(() => { vi.unstubAllGlobals(); });

const over = "z".repeat(65);

describe("SLA_COMPLIANCE_GENERAL service length", () => {
  it("answers a 65-character service with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleSlaCompliance({ service: over, period: "30" });
    expect(r.reason_code).toBe("INVALID_SERVICE");
    expect(r.status).toBe("unavailable");
    expect(r.measured).toBe(false);
    expect(r.uptime_pct).toBeNull();
    expect(r.sla_target_pct).toBeNull();
    expect(r.compliant).toBeNull();
    expect(r.period_days).toBeNull();
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.audit_url).toBeUndefined();
    expect(f).not.toHaveBeenCalled();
  });
  it("states the measured length and the limit, and never repeats the name", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSlaCompliance({ service: over, period: "30" });
    expect(r.service).toBeNull();
    expect(String(r.answer)).toContain("is 65 characters");
    expect(String(r.answer)).toContain("at most 64 characters");
    expect(String(r.answer)).toContain("unknown is not zero");
    expect(String(r.answer)).not.toContain("zzzz");
    expect(JSON.stringify(r)).not.toContain("zzzz");
  });
  it("binds a 64-character service instead of limiting it: the boundary has a near side", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => new Response(String(url).includes("summary.json") ? JSON.stringify({ status: { indicator: "none" } }) : JSON.stringify({ incidents: [] }))));
    const r: any = await handleSlaCompliance({ service: "z".repeat(64), period: "30" });
    expect(r.reason_code).toBeUndefined();
    expect(r.status).not.toBe("unavailable");
  });
  it("a long pasted URL still answers as its origin, because the limit measures the echoed form", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => new Response(String(url).includes("summary.json") ? JSON.stringify({ status: { indicator: "none" } }) : JSON.stringify({ incidents: [] }))));
    const r: any = await handleSlaCompliance({ service: `https://github.com/${"a".repeat(120)}?x=1`, period: "30" });
    expect(r.reason_code).toBeUndefined();
    expect(r.service).toBe("https://github.com");
  });
});

it("pins the reason the name is not shortened, and that no page was read", async () => {
  vi.stubGlobal("fetch", vi.fn());
  const r: any = await handleSlaCompliance({ service: over, period: "30" });
  expect(String(r.answer)).toContain("because a shortened name is a different service");
  expect(String(r.answer)).toContain("no status page was read for it");
});

it("a short service carrying a newline and a tag is not repeated: length is one bound, not the bound", async () => {
  const hostile = "<script>alert(1)</script>\n" + "a".repeat(38); // 64 characters
  const f = vi.fn(); vi.stubGlobal("fetch", f);
  const r: any = await handleSlaCompliance({ service: hostile, period: "30" });
  expect(hostile.length).toBe(64);
  expect(r.service).toBe("an unrecognised service");
  expect(String(r.answer)).not.toContain("<script>");
  expect(JSON.stringify(r)).not.toContain("alert(1)");
  expect(f).not.toHaveBeenCalled();
});

it("a short service carrying a bidi override is not repeated either", async () => {
  const hostile = "github" + "\u202e" + "gnp.exe"; // 15 characters
  vi.stubGlobal("fetch", vi.fn());
  const r: any = await handleSlaCompliance({ service: hostile, period: "30" });
  expect(r.service).toBe("an unrecognised service");
  expect(JSON.stringify(r)).not.toContain("\u202e");
});

it("the echo boundary is 64 characters on the served field itself", async () => {
  const { serviceEcho } = await import("../src/handlers/slaCompliance");
  expect(serviceEcho("a".repeat(64))).toBe("a".repeat(64));
  expect(serviceEcho("a".repeat(65))).toBeNull();
  expect(serviceEcho("github")).toBe("github");
  expect(serviceEcho(undefined)).toBeNull();
});
