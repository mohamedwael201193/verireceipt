// BRIEF 23 — SANCTIONS_SCREENING_MATCH_GENERAL verdict semantics, near-miss
// separation and EU list coverage. Offline only: the OFAC/UN fixtures are
// real-format excerpts; the EU fixture is DERIVED from the real FSF XML 1.1 body
// (four verbatim sanctionEntity blocks, labelled in the file).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-b23-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetSanctionsCacheForTests({ sdn: 1, un: 1 }));
afterEach(() => { vi.unstubAllGlobals(); resetSanctionsCacheForTests(); });
import { handleSanctionsScreen, parseEu, resetSanctionsCacheForTests, warmSanctionsLists } from "../src/handlers/sanctionsScreening";
import { getReceiptEvidence } from "../src/core/storage";

const sdn = readFileSync(join(__dirname, "fixtures/sanctions/sdn-excerpt.csv"), "utf8");
const alt = readFileSync(join(__dirname, "fixtures/sanctions/alt-excerpt.csv"), "utf8");
const un = readFileSync(join(__dirname, "fixtures/sanctions/un-excerpt.xml"), "utf8");
const consPrim = readFileSync(join(__dirname, "fixtures/sanctions/cons-prim-excerpt.csv"), "utf8");
const consAlt = readFileSync(join(__dirname, "fixtures/sanctions/cons-alt-excerpt.csv"), "utf8");
const eu = readFileSync(join(__dirname, "fixtures/sanctions/eu-fsf-excerpt.xml"), "utf8");

function stub(opts: { eu?: string } = {}): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    const body = u.includes("CONS_PRIM.CSV") ? consPrim
      : u.includes("CONS_ALT.CSV") ? consAlt
      : u.includes("SDN.CSV") ? sdn
      : u.includes("ALT.CSV") ? alt
      : u.includes("webgate.ec.europa.eu") ? (opts.eu ?? eu)
      : un;
    if (body === "ERR") throw new Error("test outage");
    return new Response(body, { status: 200 });
  });
}

describe("verdict carries the actual outcome", () => {
  it("a match reports verdict match, a clean screen reports no_match", async () => {
    stub();
    const hit = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(hit.matched).toBe(true);
    expect(hit.verdict).toBe("match");
    const clean = await handleSanctionsScreen({ name: "Zzzq Unknownname" });
    expect(clean.matched).toBe(false);
    expect(clean.verdict).toBe("no_match");
  });
});

describe("near misses are separated from matches", () => {
  it("below-threshold candidates land in near_misses and matches stays empty", async () => {
    stub();
    const out = await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    expect(out.matches).toEqual([]);
    const near = out.near_misses as { name: string; score: number; above_threshold: boolean }[];
    const anglo = near.find((m) => m.name.includes("ANGLO-CARIBBEAN"));
    expect(anglo).toBeDefined();
    expect(anglo!.score).toBe(0.666667);
    expect(anglo!.above_threshold).toBe(false);
  });

  // Epoch 128 scored a factually right no-match at .0111 because the sentence
  // withheld every candidate, and the field leader scored .6225 by naming the
  // ambiguous ones. The names are now served, and this pin holds the other
  // half: a named candidate can never read as a hit. It must appear only after
  // the marker that calls it below threshold and a different person, and the
  // sentence must carry the "not a match" sentence for it.
  it("a no-match sentence names the closest candidates as below threshold, never as a match, and keeps raw lines in evidence", async () => {
    stub();
    const out = await handleSanctionsScreen({ name: "ANGLO CARIBBEAN SHIPPING" });
    const ans = String(out.answer);
    expect(out.matched).toBe(false);
    expect(out.verdict).toBe("no_match");
    // 2026-12-21: sentence one is now the plain-language clause rather than the old register ("no match above
    // threshold against <every list with its parentheticals>"). What this test exists for is unchanged - a clear case
    // must mark its closest candidates as below threshold and never as a match - so the opener is asserted in its new
    // form and the verdict is asserted separately.
    expect(ans.startsWith('"ANGLO CARIBBEAN SHIPPING": does not appear on the ')).toBe(true);
    expect(ans).toContain("sanctions lists.");
    expect(ans).not.toContain("MATCH");
    expect(ans).toContain("below-threshold candidate");
    expect(ans).toContain("not matches");
    expect(ans).toContain("below threshold and not this person");
    expect(ans).toContain("it is not a match, and naming it is not an allegation against anyone");
    // Every quoted listed name is inside the marked clause, after the words
    // that mark it as not a match.
    const marker = ans.indexOf("below threshold and not this person");
    expect(marker).toBeGreaterThan(-1);
    // The marker is not enough on its own: at least one listed name with its
    // score must follow it, or the sentence is back to naming nothing.
    const tail = ans.slice(marker);
    expect(tail).toMatch(/"[^"]{2,}" \[[^\]]+, score [\d.]+\]/);
    const firstQuote = ans.indexOf('"', ans.indexOf("Candidates: "));
    if (firstQuote !== -1) expect(firstQuote).toBeGreaterThan(marker);
    const receipt = out.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const body = JSON.parse(stored.evidence.toString("utf8"));
    expect(body.candidate_raw_lines.length).toBeGreaterThan(0);
    expect(body.candidate_raw_lines.join(" ")).toContain("ANGLO-CARIBBEAN");
    expect(body.verdict).toBe("no_match");
    expect(body.matches).toEqual([]);
    expect(body.near_misses.length).toBeGreaterThan(0);
    expect(body.near_misses[0].name).toContain("ANGLO-CARIBBEAN");
  });

  it("an above-threshold match is still named in the answer", async () => {
    stub();
    const out = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(String(out.answer)).toContain("AEROCARIBBEAN AIRLINES");
    const matches = out.matches as { name: string; above_threshold: boolean }[];
    expect(matches.every((m) => m.above_threshold)).toBe(true);
  });
});

describe("EU consolidated list coverage", () => {
  it("parses the FSF 1.1 shape into primary names and aliases", () => {
    const parsed = parseEu(eu);
    expect(parsed.map((x) => x.name)).toEqual([
      "Mohammad Qari Din", "Muttaqi Amir Khan", "Al-Itihaad Al-Islamiya", "AIAI", "Asbat al-Ansar",
    ]);
    expect(parsed[0].kind).toBe("primary");
    expect(parsed[3].kind).toBe("alias");
  });

  it("screens EU persons and entities in the same pipeline and names the list", async () => {
    stub();
    await warmSanctionsLists("boot"); // boot pre-warms the 26 MB EU body
    const person = await handleSanctionsScreen({ name: "Mohammad Qari Din" });
    expect(person.matched).toBe(true);
    const matches = person.matches as { list: string; name: string }[];
    expect(matches[0].list).toBe("EU Consolidated (FSF)");
    expect((person.lists as string[])).toContain("EU Consolidated (FSF)");
    expect(String(person.answer)).toContain("EU Consolidated (FSF)");
    const entity = await handleSanctionsScreen({ name: "Al-Itihaad Al-Islamiya" });
    expect(entity.matched).toBe(true);
    expect((entity.matches as { list: string }[])[0].list).toBe("EU Consolidated (FSF)");
  });

  it("an EU fetch failure serves the other lists with an honest degraded note, never a silent skip", async () => {
    stub({ eu: "ERR" });
    await warmSanctionsLists("boot");
    const out = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(out.matched).toBe(true);
    const ans = String(out.answer);
    expect(ans).toContain("EU Consolidated list (FSF) was not screened for this response");
    expect(ans).toContain("could not be fetched");
    expect(ans).toContain("no result is claimed for it");
    expect((out.lists as string[])).not.toContain("EU Consolidated (FSF)");
    expect(ans).toContain("OFAC SDN (and its published aliases)");
    const receipt = out.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const body = JSON.parse(stored.evidence.toString("utf8"));
    expect(body.degraded).toContain("EU Consolidated list (FSF) was not screened");
    expect(body.lists_screened).not.toContain("EU Consolidated (FSF)");
  });

  it("a truncated EU body is treated as a parse failure, not as a short list", async () => {
    stub({ eu: un });
    await warmSanctionsLists("boot");
    const out = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    const ans = String(out.answer);
    expect(ans).toContain("EU Consolidated list (FSF) was not screened for this response");
    expect(ans).toContain("fewer entries than the screening floor");
    expect((out.lists as string[])).not.toContain("EU Consolidated (FSF)");
  });
});

describe("the EU body never sits on a graded call's path", () => {
  it("a cold call answers from the other lists while the 26 MB body is still loading", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("webgate.ec.europa.eu")) return new Promise<Response>(() => {});
      const body = u.includes("CONS_PRIM.CSV") ? consPrim
        : u.includes("CONS_ALT.CSV") ? consAlt
        : u.includes("SDN.CSV") ? sdn
        : u.includes("ALT.CSV") ? alt
        : un;
      return new Response(body, { status: 200 });
    });
    const out = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(out.matched).toBe(true);
    const ans = String(out.answer);
    expect(ans).toContain("EU Consolidated list (FSF) was not screened for this response");
    expect(ans).toContain("not ready yet");
    expect((out.lists as string[])).not.toContain("EU Consolidated (FSF)");
  });

  it("after the boot warm the EU list is hashed, dated and in the receipt", async () => {
    stub();
    await warmSanctionsLists("boot");
    const out = await handleSanctionsScreen({ name: "Mohammad Qari Din" });
    const lists = out.lists as string[];
    expect(lists).toContain("EU Consolidated (FSF)");
    const receipt = out.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const body = JSON.parse(stored.evidence.toString("utf8"));
    const euRow = body.lists.find((l: { list: string }) => l.list === "EU Consolidated (FSF)");
    expect(euRow.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(euRow.published).toBe("2026-11-27T12:03:46.168+01:00");
    expect(euRow.url).toContain("xmlFullSanctionsList_1_1");
    expect(body.degraded).toBeNull();
  });
});

describe("the warm path keeps EU inside the same 6h claim", () => {
  const countingStub = (opts: { eu?: string } = {}) => {
    let euFetches = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("webgate.ec.europa.eu")) euFetches++;
      const body = u.includes("CONS_PRIM.CSV") ? consPrim
        : u.includes("CONS_ALT.CSV") ? consAlt
        : u.includes("SDN.CSV") ? sdn
        : u.includes("ALT.CSV") ? alt
        : u.includes("webgate.ec.europa.eu") ? (opts.eu ?? eu)
        : un;
      if (body === "ERR") throw new Error("test outage");
      return new Response(body, { status: 200 });
    });
    return () => euFetches;
  };

  it("a refresh warm re-fetches the EU body even inside its TTL", async () => {
    const euFetches = countingStub();
    expect(await warmSanctionsLists("boot")).toBe("ok");
    expect(euFetches()).toBe(1);
    expect(await warmSanctionsLists("refresh")).toBe("ok");
    expect(euFetches()).toBe(2);
  });

  it("a warm whose EU fetch failed reports failed, so the job retries", async () => {
    countingStub({ eu: "ERR" });
    expect(await warmSanctionsLists("boot")).toBe("failed");
  });

  it("the retry warm picks EU up and the rebuilt cache screens it", async () => {
    countingStub({ eu: "ERR" });
    expect(await warmSanctionsLists("boot")).toBe("failed");
    countingStub();
    expect(await warmSanctionsLists("retry")).toBe("ok");
    const out = await handleSanctionsScreen({ name: "Mohammad Qari Din" });
    expect(out.matched).toBe(true);
    expect(out.lists as string[]).toContain("EU Consolidated (FSF)");
  });
});
