// 04:22Z 21 Dec (parent): "1992-01-01..1992-12-31" answered 200 with filing_count 0 - a "verified" zero for a year
// EDGAR cannot hold filings in. The range branch carried no year bound while the year-only and lone-date branches did,
// so the class was only half closed. This pins the bound and, just as important, that a range reaching into the
// archive is NOT clipped to the boundary.
import { describe, expect, it } from "vitest";
import { parsePeriod } from "../src/handlers/filings";

describe("an explicit range is held to the same year bound as every other period shape", () => {
  it("refuses a range whose every year is before the archive starts", () => {
    expect(() => parsePeriod("1992-01-01..1992-12-31")).toThrowError(/Unparseable period/);
  });
  it("refuses a range whose every year is after the current year", () => {
    const y = new Date().getUTCFullYear() + 1;
    expect(() => parsePeriod(`${y}-01-01..${y}-12-31`)).toThrowError(/Unparseable period/);
  });
  it("keeps a range that reaches into the archive, without clipping it", () => {
    const p = parsePeriod("1992-01-01..1994-12-31");
    expect({ start: p.start, end: p.end }).toEqual({ start: "1992-01-01", end: "1994-12-31" });
  });
  it("keeps both boundary years", () => {
    expect(parsePeriod("1993-01-01..1993-12-31").start).toBe("1993-01-01");
    const y = new Date().getUTCFullYear();
    expect(parsePeriod(`${y}-01-01..${y}-12-31`).end).toBe(`${y}-12-31`);
  });
  it("still refuses an inverted or impossible range", () => {
    expect(() => parsePeriod("2023-12-31..2023-01-01")).toThrowError(/Unparseable period/);
    expect(() => parsePeriod("2023-02-31..2023-03-01")).toThrowError(/Unparseable period/);
  });
});
