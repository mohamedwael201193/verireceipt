// EMAIL_SECURITY_GENERAL limitations: what the caller sent is never echoed back raw, and the
// "no receipt was written" claim in the sentence is pinned against the storage module itself,
// so a limitation that starts writing a receipt turns red here.
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { handleEmailSecurity } from "../src/handlers/emailSecurity";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.restoreAllMocks(); });

const TAIL = "nothing was inferred about the domain, and no receipt was written for this answer";
const HOSTILE = `<script>alert(1)</script>\n${"a".repeat(280)}`;

it("an unreadable domain is answered without echoing it, and the answer says no receipt was written", async () => {
  const f = vi.fn();
  vi.stubGlobal("fetch", f);
  const r: any = await handleEmailSecurity({ domain: HOSTILE, record_type: "MX" });
  expect(f).not.toHaveBeenCalled();
  expect(r).toMatchObject({ reason_code: "INVALID_DOMAIN", lookup_ok: null, receipt_stored: false, verdict: "unverified", confidence: 0 });
  // Nothing of the hostile value survives: not the script text, not the newline, not the padding.
  const answer = String(r.answer);
  expect(r.domain_input).toBeNull();
  expect(answer).not.toContain("<script>");
  expect(answer).not.toContain("alert(1)");
  expect(answer).not.toContain("\n");
  expect(answer).not.toContain("aaaaaaaaaa");
  expect(answer.length).toBeLessThan(400);
  expect(answer).toContain(TAIL);
  // The claim is true: no receipt row was written and the served receipt carries no audit link.
  expect(r.receipt.audit_url).toBeUndefined();
  expect(saveReceipt).not.toHaveBeenCalled();
});

it("a short unreadable value is still named, because it fits the fixed set", async () => {
  const r: any = await handleEmailSecurity({ domain: "a..com", record_type: "MX" });
  expect(r.reason_code).toBe("INVALID_DOMAIN");
  expect(r.domain_input).toBe("a..com");
  expect(String(r.answer)).toContain(TAIL);
});

it("a hostile value on the readable path is not echoed either, and the answer is still measured", async () => {
  const body = JSON.stringify({ Status: 0, TC: false, Question: [{ name: "google.com", type: 16 }], Answer: [] });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  const hostileUrl = `https://google.com/<script>alert(1)</script>${"a".repeat(280)}`;
  const r: any = await handleEmailSecurity({ domain: hostileUrl, record_type: "TXT" });
  expect(r.domain).toBe("google.com");
  expect(r.lookup_ok).toBe(true);
  expect(r.domain_input).toBeNull();
  expect(String(r.answer)).not.toContain("<script>");
  expect(String(r.domain_note)).toContain("the domain was read from the URL");
  expect(String(r.domain_note)).not.toContain("alert(1)");
});

it("every limitation carries the same claim, and none of them writes a receipt", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const down: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX" });
  expect(String(down.answer)).toContain(TAIL);
  expect(down.receipt_stored).toBe(false);
  expect(down.receipt.audit_url).toBeUndefined();
  expect(saveReceipt).not.toHaveBeenCalled();
});

it("an undeclared parameter name is gated, counted and never echoed raw", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const hostileKey = `zz<script>alert(1)</script>\n${"k".repeat(200000)}`;
  const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", [hostileKey]: "1" });
  expect(r.reason_code).toBe("EMAIL_DNS_SOURCES_DOWN");
  expect(r.ignored_parameters).toEqual(["an unrecognised parameter"]);
  // One name reported, nothing left over, so no count field is served.
  expect(Object.hasOwn(r, "ignored_parameter_count")).toBe(false);
  const answer = String(r.answer);
  expect(answer).not.toContain("<script>");
  expect(answer).not.toContain("alert(1)");
  expect(answer).not.toContain("\n");
  expect(answer).not.toContain("kkkkkkkkkk");
  expect(answer).toContain("Parameters not used by this intent: an unrecognised parameter");
  expect(answer.length).toBeLessThan(1200);
});

it("the ignored list is bounded in count, and the rest are only counted", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const extra: Record<string, string> = {};
  for (let i = 0; i < 9; i++) extra[`extra_${i}`] = "1";
  const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", ...extra });
  expect(r.ignored_parameters).toEqual(["extra_0", "extra_1", "extra_2", "extra_3", "extra_4"]);
  expect(r.ignored_parameter_count).toBe(9);
  expect(String(r.answer)).toContain("and 4 more");
});

it("the caller echo is capped at 128 characters, not merely at a character set", async () => {
  const allowed128 = "a".repeat(123) + "..com";
  const allowed129 = "a".repeat(124) + "..com";
  const ok: any = await handleEmailSecurity({ domain: allowed128, record_type: "MX" });
  expect(ok.reason_code).toBe("INVALID_DOMAIN");
  expect(ok.domain_input).toBe(allowed128);
  const over: any = await handleEmailSecurity({ domain: allowed129, record_type: "MX" });
  expect(over.reason_code).toBe("INVALID_DOMAIN");
  expect(over.domain_input).toBeNull();
});

it("a hostile email address with a readable domain is not echoed in the note", async () => {
  // The domain is readable here (google.com), so the measured path runs and the note is served: the local part is
  // caller text and must not be repeated back with it.
  const body = JSON.stringify({ Status: 0, TC: false, Question: [{ name: "google.com", type: 15 }], Answer: [] });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  const r: any = await handleEmailSecurity({ domain: '<script>alert(1)</script>user@google.com', record_type: "MX" });
  expect(r.domain).toBe("google.com");
  expect(r.domain_input).toBeNull();
  expect(String(r.domain_note)).toContain("the domain was read from the email address");
  expect(String(r.answer)).not.toContain("<script>");
  expect(String(r.answer)).not.toContain("alert(1)");
});

it("a parameter name is echoed only up to 32 characters, and both sides of that boundary are pinned", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const at32 = "a".repeat(32);
  const at33 = "a".repeat(33);
  const r32: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", [at32]: "1" });
  expect(r32.ignored_parameters).toEqual([at32]);
  const r33: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", [at33]: "1" });
  expect(r33.ignored_parameters).toEqual(["an unrecognised parameter"]);
  expect(String(r33.answer)).not.toContain(at33);
});

it("the count is pinned at its own boundary, and the sentence counts the ones it did not list", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const six: Record<string, string> = {};
  for (let i = 0; i < 6; i++) six[`k${i}`] = "1";
  const r: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", ...six });
  expect(r.ignored_parameters).toEqual(["k0", "k1", "k2", "k3", "k4"]);
  expect(r.ignored_parameter_count).toBe(6);
  expect(String(r.answer)).toContain("Parameters not used by this intent: k0, k1, k2, k3, k4 and 1 more");
});

it("a name that fails the gate leaves no length signal in the answer", async () => {
  vi.stubGlobal("fetch", async () => new Response("failure", { status: 503 }));
  const short = "b".repeat(33);
  const long = "b".repeat(200000);
  const a: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", [short]: "1" });
  const b: any = await handleEmailSecurity({ domain: "www.iana.org", record_type: "MX", [long]: "1" });
  // Same wording, same length, same count: nothing tells the caller which value was longer or how long it was.
  expect(String(b.answer)).toBe(String(a.answer));
  expect(b.ignored_parameters).toEqual(a.ignored_parameters);
  expect(b.ignored_parameter_count).toBe(a.ignored_parameter_count);
});

it("the count is right on the unreadable-domain path too, not only on the resolver path", async () => {
  const f = vi.fn(); vi.stubGlobal("fetch", f);
  const six: Record<string, string> = {};
  for (let i = 0; i < 6; i++) six[`k${i}`] = "1";
  const r: any = await handleEmailSecurity({ domain: "a..com", record_type: "MX", ...six });
  expect(r.reason_code).toBe("INVALID_DOMAIN");
  expect(r.ignored_parameters).toEqual(["k0", "k1", "k2", "k3", "k4"]);
  expect(r.ignored_parameter_count).toBe(6);
  expect(String(r.answer)).toContain("k0, k1, k2, k3, k4 and 1 more");
  expect(f).not.toHaveBeenCalled();
});

it("the count is right in the measured envelope too: a real lookup answered beside six unknown keys", async () => {
  const body = JSON.stringify({ Status: 0, TC: false, Question: [{ name: "google.com", type: 15 }], Answer: [{ name: "google.com", type: 15, data: "10 smtp.google.com." }] });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  const six: Record<string, string> = {};
  for (let i = 0; i < 6; i++) six[`k${i}`] = "1";
  const r: any = await handleEmailSecurity({ domain: "google.com", record_type: "MX", ...six });
  // The lookup was really measured: a graded value is served beside the stray keys.
  expect(r.lookup_ok).toBe(true);
  expect(r.measured).toBeUndefined();
  expect(r.ignored_parameters).toEqual(["k0", "k1", "k2", "k3", "k4"]);
  expect(r.ignored_parameter_count).toBe(6);
  expect(String(r.answer)).toContain("Parameters not used by this intent: k0, k1, k2, k3, k4 and 1 more");
});
