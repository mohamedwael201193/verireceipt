import { describe, expect, it } from "vitest";
import { parseBbcRss, parsedSource } from "../src/handlers/newsSources";

// A body that names items but yields no complete item block is a failed parse,
// not an index that answered with zero results. An index that answers with no
// items at all stays a healthy empty answer.
const ok = (body: string) => ({ ok: true, body, status: 200 } as never);

const head = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>BBC</title>';
const foot = "</channel></rss>";
const item = (title: string) =>
  `<item><title>${title}</title><link>https://example.test/${encodeURIComponent(title)}</link><pubDate>Mon, 07 Dec 2026 09:00:00 GMT</pubDate></item>`;

describe("news item parsing", () => {
  it("a body with no item elements is a healthy empty index answer", () => {
    expect(parseBbcRss(head + foot)).toEqual([]);
    expect(parsedSource(ok(head + foot), parseBbcRss)).toEqual([]);
  });

  it("a body that names items but carries no complete item block fails, like a missing body", () => {
    // XML-balanced, so this is not caught by the root or tag-stack check: the
    // body names an item element and yields no item, which is a failed parse.
    const noCompleteItem = head + "<item />" + foot;
    expect(() => parseBbcRss(noCompleteItem)).toThrow(/items present but none complete/);
    expect(parsedSource(ok(noCompleteItem), parseBbcRss)).toBeNull();
  });

  it("an item element with attributes is still parsed", () => {
    const withAttrs = head + '<item id="a1" rdf:about="x"><title>Attribute form</title><link>https://example.test/a</link><pubDate>Mon, 07 Dec 2026 09:00:00 GMT</pubDate></item>' + foot;
    expect(parseBbcRss(withAttrs).map((i) => i.title)).toEqual(["Attribute form"]);
  });

  it("a complete item block is unaffected", () => {
    expect(parseBbcRss(head + item("Normal item") + foot).map((i) => i.title)).toEqual(["Normal item"]);
  });
});
