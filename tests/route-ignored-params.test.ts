// The route layer never refuses a query name it does not read, and never lets a repeated
// parameter reach a handler as an array. A refusal or a self-chosen 500 can only lose an answer,
// so an undeclared name is skipped, a repeated name is read once, the answer is served, and the
// served sentence and body fields say which is which. The one exception is a prototype name,
// which is still refused: skipping is for names a caller sends, not for __proto__ and friends.
//
// Both disclosures are gated: a name is repeated only when it is at most 32 characters of
// [A-Za-z0-9_.-]; anything else is reported as one unrecognised parameter and never echoed, so a
// key name cannot carry script text, a newline or a long value into the answer.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/route-ignored-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
import {
  exactQuery,
  firstValueQuery,
  ignoredParameterDisclosure,
  ignoredQueryKeys,
  repeatedParametersSentence,
  repeatedQueryKeys,
  withIgnoredKeys,
  withQueryNotes,
} from "../src/core/exactQuery";
import { buildServer } from "../src/server";

const UNRECOGNISED = " Parameter not used by this intent: an unrecognised parameter.";
const one = (k: string) => ` Parameter not used by this intent: ${k}.`;

describe("the disclosure never repeats what a caller can put in a key name", () => {
  it("a 200,000-character script-tag key is one unrecognised parameter, and no script text reaches the answer", () => {
    const hostile = `<script>${"a".repeat(200_000)}</script>`;
    const url = `?entity=Coinbase&${encodeURIComponent(hostile)}=1`;
    const keys = ignoredQueryKeys(url, ["entity"]);
    expect(keys).toEqual([hostile]);
    const disclosure = ignoredParameterDisclosure(keys);
    expect(disclosure.sentence).toBe(UNRECOGNISED);
    expect(disclosure.names).toEqual(["an unrecognised parameter"]);
    expect(disclosure.count).toBe(1);

    const served = withIgnoredKeys({ answer: "Coinbase filed 4 forms." }, keys) as Record<string, unknown>;
    expect(served.answer).toBe(`Coinbase filed 4 forms.${UNRECOGNISED}`);
    expect(String(served.answer)).not.toContain("script");
    expect(String(served.answer)).not.toContain("aaa");
    expect(String(served.answer).length).toBeLessThan(200);
    expect(served.ignored_parameters).toEqual(["an unrecognised parameter"]);
    expect(served.ignored_parameter_count).toBe(1);
  });

  it.each([
    ["a newline", "bad\nname"],
    ["a quote", 'str"ay'],
    ["a 33-character name", "a".repeat(33)],
    ["an empty name", ""],
    ["a space", "two words"],
  ])("%s is reported as an unrecognised parameter", (_label, key) => {
    const disclosure = ignoredParameterDisclosure([key]);
    expect(disclosure.sentence).toBe(UNRECOGNISED);
    expect(disclosure.names).toEqual(["an unrecognised parameter"]);
  });

  it("an uppercase name is a plain name and is repeated", () => {
    expect(ignoredParameterDisclosure(["Stray"]).sentence).toBe(one("Stray"));
  });

  it("at most five names are quoted and the rest are counted", () => {
    const keys = ["a", "b", "c", "d", "e", "f", "g"];
    const disclosure = ignoredParameterDisclosure(keys);
    expect(disclosure.count).toBe(7);
    expect(disclosure.names).toEqual(["a", "b", "c", "d", "e", "2 more"]);
    expect(disclosure.sentence).toBe(" Parameters not used by this intent: a, b, c, d, e and 2 more.");
  });

  it("a plain name and an unrecognised name are both disclosed, once", () => {
    const disclosure = ignoredParameterDisclosure(["selector", "<script>x</script>"]);
    expect(disclosure.sentence).toBe(" Parameters not used by this intent: selector and an unrecognised parameter.");
    expect(disclosure.count).toBe(2);
  });

  it("no keys means no sentence and no fields", () => {
    expect(ignoredParameterDisclosure([]).sentence).toBe("");
    const untouched = { answer: "Answer." };
    expect(withIgnoredKeys(untouched, [])).toBe(untouched);
  });

  it("a handler that already discloses its ignored parameters keeps its own wording", () => {
    const body = { answer: "Answer.", ignored_parameters: ["selector"] };
    expect(withIgnoredKeys(body, ["stray"])).toBe(body);
  });
});

describe("a repeated parameter is read once and the answer says so", () => {
  it("the repeated names come from the raw query, once each, in order", () => {
    expect(repeatedQueryKeys("?service=a&service=b&x=1")).toEqual(["service"]);
    expect(repeatedQueryKeys("?a=1&b=2")).toEqual([]);
    expect(repeatedQueryKeys("?b=1&a=2&a=3&b=4")).toEqual(["b", "a"]);
  });

  it("the sentence names the parameter, and a hostile repeated name is never echoed", () => {
    expect(repeatedParametersSentence(["service"])).toBe(" Parameter sent more than once and read once: service.");
    expect(repeatedParametersSentence(["service", "period"])).toBe(
      " Parameters sent more than once and read once: service and period.",
    );
    const hostile = `<script>${"a".repeat(200_000)}</script>`;
    expect(repeatedParametersSentence([hostile])).toBe(
      " Parameter sent more than once and read once: an unrecognised parameter.",
    );
  });

  it("both notes ride one answer: the ignored names first, then the read-once names", () => {
    const served = withQueryNotes({ answer: "Answer." }, ["stray"], ["service"]) as Record<string, unknown>;
    expect(served.answer).toBe(
      "Answer. Parameter not used by this intent: stray. Parameter sent more than once and read once: service.",
    );
    expect(served.ignored_parameters).toEqual(["stray"]);
    expect(served.repeated_parameters).toEqual(["service"]);
    expect(served.repeated_parameter_count).toBe(1);
  });

  it("a repeated parameter on an asQuery route is served 200, read once, and named", async () => {
    const app = buildServer();
    try {
      // 10.0.0.1 is private: the handler answers no_data without a fetch. If the array had
      // reached the handler, or the second value had won, this would not be the private-IP answer.
      const res = await app.inject({ method: "GET", url: "/v1/ip-geolocation?ip=10.0.0.1&ip=8.8.8.8" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body.repeated_parameters).toEqual(["ip"]);
      expect(body.repeated_parameter_count).toBe(1);
      expect(String(body.answer)).toContain(" Parameter sent more than once and read once: ip.");
      expect(String(body.answer)).toContain("PRIVATE_IP");
      expect(body.verdict).toBe("no_data");
    } finally {
      await app.close();
    }
  });

  it("a repeated parameter never reaches a handler as an array: the sla route answers instead of throwing", async () => {
    const app = buildServer();
    try {
      const res = await app.inject({ method: "GET", url: "/v1/sla-compliance?service=a&service=b" });
      // The 500 this replaces came from q.service?.trim on an array. Any answer but a 500 is
      // acceptable here; the point is that the route coerced the value before the handler saw it.
      expect(res.statusCode).not.toBe(500);
    } finally {
      await app.close();
    }
  });
});

// The contract table is read out of the route source, so a declared name cannot quietly stop
// being accepted: adding a key to a route's list adds it here, removing one fails here.
type Contract = { route: string; allowed: string[]; helper: string };
const routeSource = readFileSync(join(__dirname, "../src/server.ts"), "utf8");

function contracts(): Contract[] {
  const out: Contract[] = [];
  const wrapped = /app\.get\("([^"]+)"[^\n]*?allowed = \[([^\]]*)\][^\n]*?(exactQuery|firstValueQuery)\(url, allowed\)/g;
  const inline = /app\.get\("([^"]+)"[^\n]*?\((exactQuery|firstValueQuery)\(request\.raw\.url \?\? "", \[([^\]]*)\]\)/g;
  for (const m of routeSource.matchAll(wrapped)) {
    out.push({ route: m[1], allowed: m[2].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean), helper: m[3] });
  }
  for (const m of routeSource.matchAll(inline)) {
    out.push({ route: m[1], allowed: m[3].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean), helper: m[2] });
  }
  return out;
}

describe("every declared parameter on every strict route is still accepted", () => {
  it("the contract table is not empty", () => {
    expect(contracts().length).toBeGreaterThanOrEqual(6);
  });

  it.each(contracts().map((c) => [c.route, c] as const))("%s accepts every declared name", (_route, contract) => {
    const query = contract.allowed.map((key, i) => `${key}=${i}`).join("&");
    const parsed =
      contract.helper === "exactQuery" ? exactQuery(`?${query}`, contract.allowed) : firstValueQuery(`?${query}`, contract.allowed);
    for (const key of contract.allowed) expect(Object.hasOwn(parsed, key)).toBe(true);
    expect(ignoredQueryKeys(`?${query}`, contract.allowed)).toEqual([]);
    expect(repeatedQueryKeys(`?${query}`)).toEqual([]);
  });

  it.each(contracts().map((c) => [c.route, c] as const))("%s serves an undeclared name instead of refusing it", (_route, contract) => {
    const query = [...contract.allowed.map((key, i) => `${key}=${i}`), "stray_key=1"].join("&");
    const keys = ignoredQueryKeys(`?${query}`, contract.allowed);
    expect(keys).toEqual(["stray_key"]);
    const parsed =
      contract.helper === "exactQuery" ? exactQuery(`?${query}`, contract.allowed) : firstValueQuery(`?${query}`, contract.allowed);
    expect(Object.hasOwn(parsed, "stray_key")).toBe(false);
    expect(ignoredParameterDisclosure(keys).sentence).toBe(one("stray_key"));
  });
});

describe("a prototype query key is refused on every route", () => {
  it("refuses it on a route that does not use exactQuery", async () => {
    const app = buildServer();
    try {
      for (const url of ["/v1/server-uptime?__proto__=1", "/v1/server-uptime?constructor=1&prototype=2"]) {
        const res = await app.inject({ method: "GET", url });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({ code: "UNKNOWN_PARAM" });
      }
    } finally {
      await app.close();
    }
  });
});

describe("the filings prototype guard still refuses", () => {
  it.each(["__proto__", "constructor", "prototype"])("%s is still a 400 UNKNOWN_PARAM, never skipped", async (key) => {
    const app = buildServer();
    try {
      const res = await app.inject({ method: "GET", url: `/v1/filings?entity=Coinbase&${key}=x` });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ code: "UNKNOWN_PARAM" });
    } finally {
      await app.close();
    }
  });
});
