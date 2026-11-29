import { describe, expect, it, vi } from "vitest";
import { fetchCatalogueSlug, fetchCatalogueSlugs, fetchMinerListing, fetchMinerSlug } from "../src/client";

const LISTING = [
  { id: 774921, slug: "grid-power-price-general" },
  { id: "774999", slug: "crypto-price-usd" },
];

/** Counts the node's miner-registry reads, answering from `reply`. */
function node(reply: (url: string) => Response) {
  const calls: string[] = [];
  const f = vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    return reply(u);
  });
  return { f: f as any, calls };
}

const listingOnly = (url: string) => {
  if (url.endsWith("/api/miners")) return Response.json(LISTING);
  if (url.endsWith("/api/miners/6220")) return Response.json({ miner: { id: 6220, slug: "grid-power-price-general" } });
  return new Response("not found", { status: 404 });
};

describe("the node's miner listing is read at most once per process", () => {
  it("resolves every watched id from a single listing read", async () => {
    const { f, calls } = node(listingOnly);
    const slugs = await fetchCatalogueSlugs(["774921", "774999"], f);
    expect(slugs).toEqual({ "774921": "grid-power-price-general", "774999": "crypto-price-usd" });
    expect(calls.filter((u) => u.endsWith("/api/miners"))).toHaveLength(1);
  });

  it("serves later single lookups from the same cached listing", async () => {
    const { f, calls } = node(listingOnly);
    expect(await fetchCatalogueSlug("774921", f)).toBe("grid-power-price-general");
    expect(await fetchCatalogueSlug("774999", f)).toBe("crypto-price-usd");
    expect(await fetchCatalogueSlug("774921", f)).toBe("grid-power-price-general");
    expect(calls.filter((u) => u.endsWith("/api/miners"))).toHaveLength(1);
  });

  it("never retries a refused listing, and refuses instead", async () => {
    const { f, calls } = node(() => new Response("forbidden", { status: 403 }));
    expect(await fetchMinerListing(f)).toBeNull();
    expect(await fetchCatalogueSlug("774921", f)).toBeNull();
    expect(await fetchCatalogueSlugs(["774921"], f)).toEqual({ "774921": null });
    expect(calls).toHaveLength(1);
  });

  it("returns null for an id the listing does not carry", async () => {
    const { f } = node(listingOnly);
    expect(await fetchCatalogueSlug("123", f)).toBeNull();
  });

  it("caches a registration lookup, so one paid ask never re-reads it", async () => {
    const { f, calls } = node(listingOnly);
    expect(await fetchMinerSlug("6220", f)).toBe("grid-power-price-general");
    expect(await fetchMinerSlug("6220", f)).toBe("grid-power-price-general");
    expect(calls).toHaveLength(1);
    expect(await fetchMinerSlug("6221", f)).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
