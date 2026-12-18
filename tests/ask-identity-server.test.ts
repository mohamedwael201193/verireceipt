// The header extraction itself. tests/ask-identity.test.ts drives recordRequestCompletion
// directly, so it covers the filter inside requestMetrics and never the allowlist, the caller
// regex as applied to a real header, or the X-PAYMENT presence check. This drives the server so
// those three are exercised rather than assumed. No network: the DNS route refuses an invalid
// name before it fetches, and the refusal still emits a completion line.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "ask-identity-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

import { buildServer } from "../src/server";

afterEach(() => { vi.restoreAllMocks(); });
process.on("exit", () => { try { rmSync(SCRATCH_DIR, { recursive: true, force: true }); } catch { /* scratch */ } });

async function completionLine(headers: Record<string, string>): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation((l: unknown) => { lines.push(String(l)); });
  const app = await buildServer();
  try {
    const r = await app.inject({ method: "GET", url: "/v1/dns?name=bad%20name&record_type=A", headers });
    expect(r.statusCode).toBe(400);
  } finally { await app.close(); }
  const raw = lines.find((l) => l.includes("request_complete"));
  if (raw === undefined) throw new Error("no completion line");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("ask identity as the server extracts it from real headers", () => {
  it("takes the caller from an allowlisted header and paid from a present X-PAYMENT, never the header value", async () => {
    const line = await completionLine({ "x-telegraph-caller": "telegraph-engine", "x-payment": "0xdeadbeef" });
    expect(line.caller).toBe("telegraph-engine");
    expect(line.paid).toBe(true);
    expect(JSON.stringify(line)).not.toContain("0xdeadbeef");
    expect(line).not.toHaveProperty("query");
    expect(JSON.stringify(line)).not.toContain("bad name");
  });

  it("says paid:false with no caller for a bare probe", async () => {
    const line = await completionLine({});
    expect(line.paid).toBe(false);
    expect(line).not.toHaveProperty("caller");
  });

  it("drops a header value that is not one whole short token instead of truncating it", async () => {
    const line = await completionLine({ "x-telegraph-caller": "has spaces and = signs in it" });
    expect(line).not.toHaveProperty("caller");
  });

  it("walks the allowlist in order: a malformed first header does not hide a valid second", async () => {
    const line = await completionLine({ "x-telegraph-caller": "bad value", "x-client-id": "engine-client" });
    expect(line.caller).toBe("engine-client");
  });
});
