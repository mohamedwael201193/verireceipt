// Closed-label refusal_param_class fields for grid zones and CVE ids. Inputs are SYNTHETIC strings written for these
// tests (logs never keep a refused raw value, so no recorded fixture exists). Every result is checked for leaking input.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordRequestCompletion } from "../src/core/requestMetrics";
import { cveIdShape, refusalParamClass, REFUSAL_INTENTS } from "../src/core/refusalClass";
import { gridZoneShape } from "../src/handlers/gridPrice";
import { handleCve, handleVulnTriage } from "../src/handlers/cveLookup";
let lines: string[];
beforeEach(() => { lines = []; vi.spyOn(console, "info").mockImplementation((m: unknown) => { lines.push(String(m)); }); });
afterEach(() => vi.restoreAllMocks());
const cls = () => lines.map((l) => JSON.parse(l)).find((e) => e.event === "refusal_param_class");
const closed = (o: unknown): unknown[] => o !== null && typeof o === "object" ? Object.values(o).flatMap(closed) : [o];
const noLeak = (shape: object, input: string) => {
  const out = JSON.stringify(shape);
  for (const piece of [input, input.trim(), ...input.split(/[\s_-]+/).filter((t) => t.length >= 4 && !["nyiso", "elering"].includes(t.toLowerCase()))]) if (piece !== "") expect(out.includes(piece)).toBe(false);
  for (const v of closed(shape)) expect(typeof v === "string" ? v.length <= 10 : typeof v === "boolean").toBe(true);
};
const cve = (o: Record<string, unknown>) => ({
  has_cve_prefix: false, prefix_case: "none", year_digits_bucket: "0", seq_digits_bucket: "0", separator_class: "none",
  has_whitespace_inside: false, has_non_ascii: false, len_bucket: "1-8", extra_text: false, is_empty: false, ...o,
});
it.each([
  ["synthetic: short lower id", "cve-2024-1", cve({ has_cve_prefix: true, prefix_case: "lower", year_digits_bucket: "4", seq_digits_bucket: "1-3", separator_class: "dash", len_bucket: "9-16" })],
  ["synthetic: spaces", "CVE 2024 12345", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "4-19", separator_class: "space", has_whitespace_inside: true, len_bucket: "9-16" })],
  ["synthetic: two-digit year", "CVE-24-12345", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "1-3", seq_digits_bucket: "4-19", separator_class: "dash", len_bucket: "9-16" })],
  ["empty", "", cve({ len_bucket: "0", is_empty: true })],
  ["synthetic: trailing text", "CVE-2024-12345 foo", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "4-19", separator_class: "dash", has_whitespace_inside: true, len_bucket: "17-24", extra_text: true })],
  ["synthetic: leading text", "see CVE-2024-12345", cve({ prefix_case: "none", year_digits_bucket: "4", seq_digits_bucket: "4-19", separator_class: "dash", has_whitespace_inside: true, len_bucket: "17-24", extra_text: true })],
  ["synthetic: mixed case and mixed separators", "Cve-2024_12345", cve({ has_cve_prefix: true, prefix_case: "mixed", year_digits_bucket: "4", seq_digits_bucket: "4-19", separator_class: "mixed", len_bucket: "9-16" })],
  ["synthetic: underscores", "CVE_2024_123", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "1-3", separator_class: "underscore", len_bucket: "9-16" })],
  ["synthetic: 5-digit year, 20-digit seq", "CVE-20245-" + "7".repeat(20), cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "5+", seq_digits_bucket: "20+", separator_class: "dash", len_bucket: "25+" })],
  ["synthetic: 19-digit seq edge", "CVE-2024-" + "7".repeat(19), cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "4-19", separator_class: "dash", len_bucket: "25+" })],
  ["synthetic: no separators", "CVE2024", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", len_bucket: "1-8" })],
  ["synthetic: non-ascii", "CVE-2024-12\u0663", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "1-3", separator_class: "dash", has_non_ascii: true, len_bucket: "9-16", extra_text: true })],
  ["synthetic: padded input is trimmed", "  CVE-2024-1  ", cve({ has_cve_prefix: true, prefix_case: "upper", year_digits_bucket: "4", seq_digits_bucket: "1-3", separator_class: "dash", len_bucket: "9-16" })],
])("cveIdShape %s", (_n, input, expected) => {
  const got = cveIdShape(input);
  expect(got).toEqual(expected);
  noLeak(got, input);
});
it("cveIdShape length and year-digit edges", () => {
  const len = (v: string) => cveIdShape(v).len_bucket;
  expect([len("CVE-2024"), len("CVE-2024-"), len("CVE-2024-1234567"), len("CVE-2024-12345678"), len("CVE-2024-" + "1".repeat(15)), len("CVE-2024-" + "1".repeat(16))])
    .toEqual(["1-8", "9-16", "9-16", "17-24", "17-24", "25+"]);
  expect([cveIdShape("CVE-202-1").year_digits_bucket, cveIdShape("CVE-2-1").year_digits_bucket, cveIdShape("CVE-20245-1").year_digits_bucket]).toEqual(["1-3", "1-3", "5+"]);
});
it("cveIdShape(undefined) is empty", () => { expect(cveIdShape(undefined)).toMatchObject({ is_empty: true, len_bucket: "0" }); });

const zone = (o: Record<string, unknown>) => ({
  len_bucket: "1-4", has_space: false, has_dash: false, has_underscore: false, has_digit: false, has_non_ascii: false,
  case: "lower", token_count_bucket: "1", qualifier_prefix: "other", ...o,
});
it.each([
  ["synthetic: 40 chars with underscores", "ab_".repeat(13) + "c", zone({ len_bucket: "33+", has_underscore: true, qualifier_prefix: "other" })],
  ["synthetic: three tokens", "foo bar baz", zone({ len_bucket: "9-16", has_space: true, token_count_bucket: "3+" })],
  ["synthetic: nyiso qualifier", "nyiso foo", zone({ len_bucket: "9-16", has_space: true, token_count_bucket: "2", qualifier_prefix: "nyiso" })],
  ["synthetic: elering qualifier upper", "ELERING XX9", zone({ len_bucket: "9-16", has_space: true, has_digit: true, case: "upper", token_count_bucket: "2", qualifier_prefix: "elering" })],
  ["synthetic: qualifier word not first", "foo nyiso", zone({ len_bucket: "9-16", has_space: true, token_count_bucket: "2" })],
  ["synthetic: qualifier word with a suffix", "nyisox foo", zone({ len_bucket: "9-16", has_space: true, token_count_bucket: "2" })],
  ["empty", "", zone({ len_bucket: "0", case: "none", qualifier_prefix: "none" })],
  ["synthetic: digits only, dash", "1-2", zone({ has_dash: true, has_digit: true, case: "none" })],
  ["synthetic: mixed case", "Aab", zone({ case: "mixed" })],
  ["synthetic: elering as a suffix of the first token", "xelering foo", zone({ len_bucket: "9-16", has_space: true, token_count_bucket: "2" })],
  ["synthetic: 4 chars", "abcd", zone({ len_bucket: "1-4" })],
  ["synthetic: 17 chars", "a".repeat(17), zone({ len_bucket: "17-32" })],
  ["synthetic: 16 chars", "a".repeat(16), zone({ len_bucket: "9-16" })],
  ["synthetic: 9 chars", "a".repeat(9), zone({ len_bucket: "9-16" })],
  ["synthetic: 8 chars", "a".repeat(8), zone({ len_bucket: "5-8" })],
  ["synthetic: 5 chars", "a".repeat(5), zone({ len_bucket: "5-8" })],
  ["synthetic: 33 chars", "a".repeat(33), zone({ len_bucket: "33+" })],
  ["synthetic: 32 chars", "a".repeat(32), zone({ len_bucket: "17-32" })],
  ["synthetic: non-ascii", "z\u00e9z", zone({ has_non_ascii: true })],
])("gridZoneShape %s", (_n, input, expected) => {
  const got = gridZoneShape(input);
  expect(got).toEqual(expected);
  if (input.length > 4) noLeak(got, input);
});

it("grid UNSUPPORTED_ZONE logs zone_shape alongside the old class; other grid codes do not", () => {
  recordRequestCompletion("/v1/grid-price", 422, 5, { query: { node_or_zone: "nyiso foo" }, errorCode: "UNSUPPORTED_ZONE" });
  expect(cls()).toMatchObject({ intent: "GRID_POWER_PRICE_GENERAL", node_class: "other", default_used: false, zone_shape: gridZoneShape("nyiso foo") });
  expect(lines.join("\n")).not.toContain("foo");
  lines = [];
  recordRequestCompletion("/v1/grid-price", 400, 5, { query: { node_or_zone: "nyiso foo" }, errorCode: "INVALID_NODE" });
  expect(cls()).not.toHaveProperty("zone_shape");
});
it("routes are registered with the named intents", () => {
  expect(REFUSAL_INTENTS["/v1/cve"]).toBe("CVE_LOOKUP_CVSS");
  expect(REFUSAL_INTENTS["/v1/vulnerability-triage"]).toBe("VULNERABILITY_TRIAGE_GENERAL");
});
it("/v1/cve INVALID_CVE logs cve_shape from cve_id only", () => {
  recordRequestCompletion("/v1/cve", 400, 5, { query: { cve_id: "CVE 2024 12345" }, errorCode: "INVALID_CVE" });
  expect(cls()).toMatchObject({ intent: "CVE_LOOKUP_CVSS", error_code: "INVALID_CVE", cve_shape: cveIdShape("CVE 2024 12345") });
  expect(cls()).not.toHaveProperty("has_free_text_query");
  expect(lines.join("\n")).not.toContain("12345");
  lines = [];
  recordRequestCompletion("/v1/cve", 400, 5, { query: { cve_id: "x" }, errorCode: "MISSING_PARAM" });
  expect(cls()).toBeUndefined();
});
it("/v1/vulnerability-triage INVALID_CVE: cve_id wins, else the same free-text source the handler reads, with has_free_text_query", () => {
  recordRequestCompletion("/v1/vulnerability-triage", 400, 5, { query: { cve_id: "CVE-24-12345", query: "how bad is CVE-2024-12345" }, errorCode: "INVALID_CVE" });
  expect(cls()).toMatchObject({ intent: "VULNERABILITY_TRIAGE_GENERAL", cve_shape: cveIdShape("CVE-24-12345"), has_free_text_query: true });
  lines = [];
  const long = "CVE-2024-" + "1".repeat(25);
  recordRequestCompletion("/v1/vulnerability-triage", 400, 5, { query: { query: "tell me about " + long }, errorCode: "INVALID_CVE" });
  expect(cls()).toMatchObject({ cve_shape: cveIdShape(long), has_free_text_query: true });
  expect(lines.join("\n")).not.toContain("tell me");
  lines = [];
  recordRequestCompletion("/v1/vulnerability-triage", 400, 5, { query: { cve_id: "CVE-24" }, errorCode: "INVALID_CVE" });
  expect(cls()).toMatchObject({ has_free_text_query: false });
});
it("handler status and error codes are unchanged for both routes", async () => {
  await expect(handleCve({ cve_id: "CVE-24-12345" })).rejects.toMatchObject({ status: 400, code: "INVALID_CVE" });
  // The triage route answers 200 with nothing measured where it once refused.
  expect((await handleVulnTriage({ cve_id: "CVE-24-12345" })).reason_code).toBe("UNREADABLE_CVE");
  expect((await handleVulnTriage({ query: "tell me about CVE-2024-" + "1".repeat(25) })).reason_code).toBe("UNREADABLE_CVE");
  expect(refusalParamClass("/v1/cve", "MISSING_PARAM", {})).toBeNull();
});
