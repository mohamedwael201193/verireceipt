import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSlaCompliance } from "../src/handlers/slaCompliance";

afterEach(() => { vi.unstubAllGlobals(); });

const longPeriod = "p".repeat(10000);

describe("SLA_COMPLIANCE_GENERAL period echo", () => {
  it("a 10,000-character period is not repeated in the limitation sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const r: any = await handleSlaCompliance({ service: "github", period: longPeriod });
    expect(r.status).not.toBe("found");
    expect(r.uptime_pct).toBeNull();
    expect(r.period).toBe("an unrecognised period");
    expect(JSON.stringify(r)).not.toContain("pppppppp");
    expect(String(r.answer)).not.toContain("pppppppp");
  });
  it("a period that fits the fixed shape is still repeated, so the caller sees what was read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const r: any = await handleSlaCompliance({ service: "github", period: "last 30 days" });
    expect(r.period).toBe("last 30 days");
  });
  it("the fallback carries no length signal: a 33-character period and a 10,000-character one read identically", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
    const short: any = await handleSlaCompliance({ service: "github", period: "p".repeat(33) });
    const long: any = await handleSlaCompliance({ service: "github", period: longPeriod });
    expect(short.period).toBe("an unrecognised period");
    expect(long.period).toBe("an unrecognised period");
    const strip = (o: any) => { const c = { ...o }; delete c.checked_at; delete c.receipt; return JSON.stringify(c); };
    expect(strip(short)).toBe(strip(long));
  });
});

it("a period that fits the length but not the character set gets the fixed wording", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("outage"); }));
  const r: any = await handleSlaCompliance({ service: "github", period: "<script>alert(1)</script>" });
  expect(r.period).toBe("an unrecognised period");
  expect(JSON.stringify(r)).not.toContain("<script>");
});

it("the service length guard throws before any period parsing, so the wrapper must still gate the period", async () => {
  const hostile = "<script>alert(1)</script>" + "p".repeat(10000);
  const f = vi.fn(); vi.stubGlobal("fetch", f);
  const r: any = await handleSlaCompliance({ service: "z".repeat(65), period: hostile });
  expect(r.reason_code).toBe("INVALID_SERVICE");
  expect(r.period).toBe("an unrecognised period");
  expect(r.service).toBeNull();
  const served = JSON.stringify(r);
  expect(served).not.toContain("<script>");
  expect(served).not.toContain("pppppppp");
  expect(f).not.toHaveBeenCalled();
});
