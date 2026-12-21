// 2026-12-20: a lone written date was refused on REGULATORY_FILING_MONITOR_GENERAL ("22 Nov 2023" -> INVALID_PERIOD,
// a hard zero on an intent we rank 2 of 26 on). Written dates were only readable INSIDE "quarter ending <date>"; a
// date a person writes is a date. This pins the widening and, just as important, the shapes that must still refuse.
import { describe, expect, it } from "vitest";
import { parsePeriod } from "../src/handlers/filings";

const ONE_DAY = { start: "2023-11-22", end: "2023-11-22" };

describe("a lone written date is a one-day inclusive range", () => {
  it.each(["22 Nov 2023", "Nov 22, 2023", "22 November 2023", "22/11/2023", "11/22/2023"])("%s", (text) => {
    const p = parsePeriod(text);
    expect({ start: p.start, end: p.end }).toEqual(ONE_DAY);
    expect(p.label).toContain("2023-11-22"); // the resolved date is disclosed, not hidden
  });

  it("accepts a correct ordinal and rejects a wrong one", () => {
    expect(parsePeriod("22nd Nov 2023").start).toBe("2023-11-22");
    expect(() => parsePeriod("22st Nov 2023")).toThrowError(/Unparseable period/);
  });
});

describe("what must still refuse", () => {
  it("refuses a numeric date whose order is genuinely ambiguous", () => {
    // 05/06/2023 could be 5 June or 6 May. A guess here would be a wrong filing window, so it stays refused.
    expect(() => parsePeriod("05/06/2023")).toThrowError(/Unparseable period/);
  });
  it("refuses an impossible day", () => {
    expect(() => parsePeriod("31 Feb 2023")).toThrowError(/Unparseable period/);
  });
  it("refuses a year outside the range the source can hold", () => {
    expect(() => parsePeriod("22 Nov 2027")).toThrowError(/Unparseable period/);
  });
  it("refuses a month with no day, which is a range decision and not this widening", () => {
    expect(() => parsePeriod("Nov 2023")).toThrowError(/Unparseable period/);
  });
});

describe("nothing that already worked moved", () => {
  it("quarter ending a written date still resolves to the three months ending there", () => {
    const p = parsePeriod("quarter ending 22 Nov 2023");
    expect({ start: p.start, end: p.end }).toEqual({ start: "2023-09-01", end: "2023-11-22" });
  });
  it("a lone ISO date is still a one-day range", () => {
    expect(parsePeriod("2023-11-22").start).toBe("2023-11-22");
  });
  it("Q4 2023 and a bare year still work", () => {
    expect(parsePeriod("Q4 2023").start).toBe("2023-10-01");
    expect(parsePeriod("2023").end).toBe("2023-12-31");
  });
});

describe("the ISO branch carries the same year guard as the year-only branch (reviewer, 04:18Z 21 Dec)", () => {
  // The widening's comment claimed written dates behave "exactly like the ISO branch", but written dates reached
  // yearInRange through isoDateOrNull while a lone ISO date did not: "1992-11-22" answered a one-day window in a year
  // EDGAR cannot hold filings in, which is a "verified" zero for a question that has no filings to find. The guard
  // belongs on both branches, and these tests are what keeps the claim in the comment true.
  it("refuses a lone ISO date in a year the source cannot hold", () => {
    expect(() => parsePeriod("1992-11-22")).toThrowError(/Unparseable period/);
  });
  it("refuses a lone ISO date after the current year", () => {
    expect(() => parsePeriod("2027-11-22")).toThrowError(/Unparseable period/);
  });
  it("keeps both boundary years that CAN hold filings", () => {
    expect(parsePeriod("1993-01-01").start).toBe("1993-01-01");
    const now = `${new Date().getUTCFullYear()}-01-01`;
    expect(parsePeriod(now).start).toBe(now);
  });
  it("written and ISO dates now agree, year for year", () => {
    const verdict = (text: string): string => {
      try { parsePeriod(text); return "accepted"; } catch { return "refused"; }
    };
    for (const [iso, written] of [
      ["1992-11-22", "22 Nov 1992"],
      ["1993-11-22", "22 Nov 1993"],
      ["2023-11-22", "22 Nov 2023"],
      ["2027-11-22", "22 Nov 2027"],
    ]) {
      expect({ iso, written, agree: verdict(iso) === verdict(written) }).toEqual({ iso, written, agree: true });
    }
  });
});
