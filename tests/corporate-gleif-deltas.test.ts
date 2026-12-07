// The three corporate deltas: an exact-name row keeps answering when its legal address sits outside the
// filing jurisdiction, a transient failure holds the source for a fixed bounded cooldown instead of latching
// it off until restart, and an unusable entity.status is an answer naming the field rather than a 5xx.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/gleif-deltas-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleGleifRegistry, resetGleifForTests } from "../src/handlers/gleifRegistry";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetGleifForTests());
afterEach(() => { resetGleifForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });

// SYNTHETIC registry rows: shaped like api.gleif.org, not a claim about any real entity.
// The default row is self-consistent (filed in PL, legal address in PL), so only the address test depends
// on the address-country delta and only the status tests depend on the status delta: reverting one delta
// reds its own test and not the others.
const NAME = "Q Securities S.A.";
const LEI = "5493001KJTIIGC8Y1R12";
const row = (over: Record<string, unknown> = {}) => ({
  id: LEI,
  attributes: {
    lei: LEI,
    entity: {
      legalName: { name: NAME },
      jurisdiction: "PL",
      status: "ACTIVE",
      registeredAs: "KRS 0000123456",
      legalAddress: { addressLines: ["1 Example Quay"], city: "Warsaw", region: "MZ", postalCode: "00-001", country: "PL" },
      ...over,
    },
  },
});
const searchBody = (rows: unknown[]) => JSON.stringify({ data: rows, meta: { pagination: { total: rows.length } } });

function one(body: string) { vi.stubGlobal("fetch", async () => new Response(body)); }

describe("the address-country check is scoped to the legal-form rule", () => {
  it("an exact-name row answers even when its legal address is outside the filing jurisdiction", async () => {
    one(searchBody([row({ legalAddress: { addressLines: ["1 Example Quay"], city: "Dublin", region: "D", postalCode: "D02", country: "IE" } })]));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(out.lookup_status).toBe("found");
    expect(out.legal_name).toBe(NAME);
    expect(out.jurisdiction).toBe("PL");
    expect(String(out.registered_address)).toContain("Dublin");
  });
});

describe("a failed read holds the source for a fixed bounded cooldown, not until restart", () => {
  it("a 429 clears at the fixed 60 seconds, and the request that failed is not held", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T06:00:00Z"));
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "5" } });
      return new Response(searchBody([row()]));
    });
    // The first read fails honestly instead of being held.
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // Inside the cooldown the source is not called again.
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // A short Retry-After does not shorten the fixed 60 seconds: one second before it, still held.
    vi.setSystemTime(new Date("2026-12-07T06:00:59Z"));
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // At the fixed 60 seconds the read goes through and the answer is real.
    vi.setSystemTime(new Date("2026-12-07T06:01:00Z"));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(calls).toBe(2);
    expect(out.lookup_status).toBe("found");
    // And the cooldown is clear: the next read is not held.
    const again: any = await handleGleifRegistry(NAME, "PL");
    expect(again.lookup_status).toBe("found");
  });

  it("a 429 carrying a huge Retry-After still clears at the fixed 60 seconds instead of holding the source", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T06:00:00Z"));
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      // 999999 seconds is 11.6 days: a header that, honoured, would hold the source past any restart.
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "999999" } });
      return new Response(searchBody([row()]));
    });
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // The header is not read: one second before the fixed 60 the source is still held.
    vi.setSystemTime(new Date("2026-12-07T06:00:59Z"));
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // At 60 seconds it is open again, so the cooldown is bounded and self-correcting.
    vi.setSystemTime(new Date("2026-12-07T06:01:00Z"));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(calls).toBe(2);
    expect(out.lookup_status).toBe("found");
    const again: any = await handleGleifRegistry(NAME, "PL");
    expect(again.lookup_status).toBe("found");
  });

  it("a 5xx clears at the fixed 10 seconds, neither immediately nor at 60", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T06:00:00Z"));
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) return new Response("upstream failure", { status: 500 });
      return new Response(searchBody([row()]));
    });
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // Not zero: nine seconds later the source is still held, so one 5xx cannot become a hammer loop.
    vi.setSystemTime(new Date("2026-12-07T06:00:09Z"));
    await expect(handleGleifRegistry(NAME, "PL")).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
    // Not sixty either: at ten seconds the read goes through.
    vi.setSystemTime(new Date("2026-12-07T06:00:10Z"));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(calls).toBe(2);
    expect(out.lookup_status).toBe("found");
  });
});

describe("an unusable entity.status is a limitation, not an outage", () => {
  // GLEIF sends the string "NULL" for a status it holds as null, so that is the case that occurs.
  it("a row whose status is the string NULL answers with the field named, and does not call it null", async () => {
    one(searchBody([row({ status: "NULL" })]));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("INCOMPLETE_RECORD");
    expect(String(out.answer)).toContain("carries no usable entity status");
    expect(String(out.answer)).toContain("entity.status is not ACTIVE or INACTIVE");
    expect(String(out.answer)).not.toContain("entity.status is null");
    expect(String(out.answer)).not.toContain("does not exist");
  });

  it("a row whose status is a JSON null answers the same way", async () => {
    one(searchBody([row({ status: null })]));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("INCOMPLETE_RECORD");
    expect(String(out.answer)).toContain("carries no usable entity status");
    expect(String(out.answer)).toContain("entity.status is not ACTIVE or INACTIVE");
    expect(String(out.answer)).not.toContain("does not exist");
  });
});

describe("a registeredAs the register answers as the string NULL is a limitation, not a number", () => {
  // filter[entity.registeredAs]=NULL returns a row whose registeredAs is the string "NULL", so serving the
  // row would have printed "registration NULL" as if it were a number.
  it("answers with no usable registered number instead of serving NULL as one", async () => {
    one(searchBody([row({ registeredAs: "NULL" })]));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("INCOMPLETE_RECORD");
    expect(String(out.answer)).toContain("carries no usable registered number");
    expect(String(out.answer)).not.toContain("registration NULL");
  });

  it("a JSON null registeredAs, which is what most such rows carry, answers the same way", async () => {
    one(searchBody([row({ registeredAs: null })]));
    const out: any = await handleGleifRegistry(NAME, "PL");
    expect(out.reason_code).toBe("INCOMPLETE_RECORD");
    expect(String(out.answer)).toContain("carries no usable registered number");
  });
});
