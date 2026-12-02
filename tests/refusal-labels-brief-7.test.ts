// Closed-label refusal_param_class fields for three refusals. Inputs are SYNTHETIC strings written for these tests
// (no recorded fixture holds a refused raw value, by design: logs never keep one). Each test asserts that no raw
// input, and no piece of it, appears in the serialized log line.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordRequestCompletion } from "../src/core/requestMetrics";
import { indicatorLabelShape, patchShape, REFUSAL_INTENTS, refusalParamClass } from "../src/core/refusalClass";
let lines: string[];
beforeEach(() => { lines = []; vi.spyOn(console, "info").mockImplementation((m: unknown) => { lines.push(String(m)); }); });
afterEach(() => vi.restoreAllMocks());
const cls = () => lines.map((l) => JSON.parse(l)).find((e) => e.event === "refusal_param_class");
const noLeak = (pieces: string[]) => { const out = lines.join("\n"); for (const p of pieces) expect(out.includes(p)).toBe(false); };

// 1. indicator
it.each([
  ["synthetic: bare word", "notahash", "1", "alpha"],
  ["synthetic: two labels, alpha tld", "weird_name.zz9", "2", "alnum"],
  ["synthetic: three labels, digits last", "a.b.123", "3+", "alnum"],
  ["synthetic: four labels, symbol in last", "a.b.c.d-e", "3+", "other"],
  ["synthetic: trailing dot stripped", "host.example.", "2", "alpha"],
  ["synthetic: trailing dot with no letter is not stripped", "1.2.3.", "3+", "other"],
  ["synthetic: uppercase alpha last label", "weird_name.ZZ", "2", "alpha"],
  ["synthetic: uppercase alnum last label", "weird_name.ZZ9", "2", "alnum"],
  ["synthetic: empty last label after one strip", "a..", "2", "other"],
])("indicator %s", (_n, input, bucket, lastClass) => {
  for (const route of ["/v1/threat-indicator", "/v1/malware-hash"]) {
    lines = [];
    recordRequestCompletion(route, 400, 5, { query: { indicator: input }, errorCode: "UNSUPPORTED_INDICATOR_TYPE" });
    expect(cls()).toMatchObject({ after_strip_label_count_bucket: bucket, last_label_class: lastClass });
    noLeak([input, input.replace(/\.$/, ""), "weird_name", "notahash", "host", "example"]);
  }
});
it("indicator: other error codes keep the old class unchanged", () => {
  recordRequestCompletion("/v1/threat-indicator", 400, 5, { query: { indicator: "a b" }, errorCode: "INVALID_INDICATOR" });
  expect(cls()).toMatchObject({ indicator_type: "other" });
  expect(cls()).not.toHaveProperty("after_strip_label_count_bucket");
  expect(cls()).not.toHaveProperty("last_label_class");
});
it("indicatorLabelShape tolerates undefined and whitespace", () => {
  expect(indicatorLabelShape(undefined)).toEqual({ after_strip_label_count_bucket: "1", last_label_class: "other" });
  expect(indicatorLabelShape("  a.b  ")).toEqual({ after_strip_label_count_bucket: "2", last_label_class: "alpha" });
});

// 2. onchain chain
it("onchain UNSUPPORTED_CHAIN carries chain_shape, no raw chain", () => {
  const chain = "Zeta Wonder-Net";
  recordRequestCompletion("/v1/onchain-metric", 400, 5, { query: { chain, metric: "tvl" }, errorCode: "UNSUPPORTED_CHAIN" });
  const c = cls();
  expect(c.chain_shape).toMatchObject({ has_space: true, has_hyphen: true, ascii: true, first_token_known: "none", case_variant: "mixed", len_bucket: "9-16" });
  noLeak([chain, "Zeta", "Wonder"]);
});
it("onchain: absent chain still works, and INVALID_ codes do not get chain_shape", () => {
  recordRequestCompletion("/v1/onchain-metric", 400, 5, { query: { metric: "tvl" }, errorCode: "UNSUPPORTED_CHAIN" });
  expect(cls().chain_class).toBe("absent");
  expect(cls().chain_shape).toMatchObject({ len_bucket: "0" });
  lines = [];
  recordRequestCompletion("/v1/onchain-metric", 400, 5, { query: { chain: "x", metric: "tvl" }, errorCode: "INVALID_METRIC" });
  expect(cls()).not.toHaveProperty("chain_shape");
});

// 3. code patch
it.each([
  ["synthetic: pull url", "https://github.com/zz-owner/zz-repo/pull/12", "pull", "github", false, "41-100"],
  ["synthetic: commit url, trailing slash", "https://github.com/zz-owner/zz-repo/commit/abcdef1234567/", "commit", "github", true, "41-100"],
  ["synthetic: repo url", "https://github.com/zz-owner/zz-repo", "repo", "github", false, "17-40"],
  ["synthetic: repo url trailing slash", "https://github.com/zz-owner/zz-repo/", "repo", "github", true, "17-40"],
  ["synthetic: other host", "https://example.org/zz-owner/zz-repo/pull/3", "pull", "other", false, "41-100"],
  ["synthetic: shorthand pr", "zz-owner/zz-repo#7", "pull", "github", false, "17-40"],
  ["synthetic: shorthand commit", "zz-owner/zz-repo@abc1234", "commit", "github", false, "17-40"],
  ["synthetic: actions run url", "https://github.com/zz-owner/zz-repo/actions/runs/99", "other", "github", false, "41-100"],
  ["synthetic: long junk", "q".repeat(101), "other", "github", false, ">100"],
])("code-patch %s", (_n, input, kind, host, slash, len) => {
  recordRequestCompletion("/v1/code-patch", 422, 5, { query: { patch: input }, errorCode: "PATCH_NOT_FOUND" });
  const c = cls();
  expect(c.intent).toBe("CODE_PATCH_VERIFY_GENERAL");
  expect(c.patch_shape).toEqual({ url_kind: kind, host_class: host, has_trailing_slash: slash, len_bucket: len });
  noLeak([input, "zz-owner", "zz-repo", "abcdef1234567", "abc1234", "example.org"]);
});
it("code-patch: surrounding whitespace does not change the shape (trimmed first)", () => {
  expect(patchShape("  zz-owner/zz-repo#7  ")).toEqual({ url_kind: "pull", host_class: "github", has_trailing_slash: false, len_bucket: "17-40" });
  expect(patchShape("  https://github.com/zz-owner/zz-repo/  ")).toMatchObject({ url_kind: "repo", has_trailing_slash: true });
});
it("code-patch: other error codes log no class, and the route is registered", () => {
  expect(REFUSAL_INTENTS["/v1/code-patch"]).toBe("CODE_PATCH_VERIFY_GENERAL");
  expect(refusalParamClass("/v1/code-patch", "INVALID_PATCH", { patch: "x" })).toBeNull();
  recordRequestCompletion("/v1/code-patch", 400, 5, { query: { patch: "x" }, errorCode: "INVALID_PATCH" });
  expect(cls()).toBeUndefined();
  expect(patchShape(undefined)).toMatchObject({ url_kind: "other", len_bucket: "<=16" });
});
