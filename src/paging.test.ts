import { afterEach, describe, expect, it, vi } from "vitest";
import { FlagsmithClient } from "./flagsmith.js";

const API = "https://flags.example.com/api/v1";

// A fake Flagsmith that serves `total` features, `size` per page, with Django-style "next" links.
function pagedFetch(total: number, size: number, nextHost = "https://flags.example.com") {
  const urls: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    urls.push(url);
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    const start = (page - 1) * size;
    const results = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, i) => ({ id: start + i + 1, name: `flag_${start + i + 1}` }));
    const next = start + size < total ? `${nextHost}/api/v1/projects/1/features/?page=${page + 1}` : null;
    return new Response(JSON.stringify({ count: total, next, previous: null, results }), { status: 200 });
  });
  return { fetch, urls };
}

describe("paging", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows every next link, so a project with 1,234 flags comes back whole", async () => {
    const { fetch, urls } = pagedFetch(1234, 100);
    vi.stubGlobal("fetch", fetch);
    const features = await new FlagsmithClient(API, "key").listFeatures(1);
    expect(features).toHaveLength(1234);
    expect(new Set(features.map((f) => f.id)).size).toBe(1234);
    expect(urls).toHaveLength(13);
  });

  it("keeps the admin key on the configured host, even when a next link names another", async () => {
    const { fetch, urls } = pagedFetch(250, 100, "http://evil.example.net");
    vi.stubGlobal("fetch", fetch);
    expect(await new FlagsmithClient(API, "key").listFeatures(1)).toHaveLength(250);
    expect(urls.every((u) => u.startsWith("https://flags.example.com/"))).toBe(true);
  });

  it("stops on a next link that loops back", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ next: `${API}/projects/1/features/`, results: [{ id: 1 }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await expect(new FlagsmithClient(API, "key").listFeatures(1)).rejects.toThrow(/paging loops back/);
  });
});
