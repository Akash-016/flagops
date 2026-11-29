import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "./flagsmith.js";

const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });

describe("writes on a dropped connection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("tries a PATCH once more, since setting the same state twice is safe", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(dropped()).mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect((await fetchWithRetry("http://f/api/v1/x/", { method: "PATCH" })).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("doesn't repeat a POST, and says how to check what happened", async () => {
    const fetch = vi.fn().mockRejectedValue(dropped());
    vi.stubGlobal("fetch", fetch);
    await expect(fetchWithRetry("http://f/api/v1/x/", { method: "POST" })).rejects.toThrow(/UND_ERR_SOCKET.*run flagops plan to see what is left, then apply again/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives a PATCH only one more try", async () => {
    const fetch = vi.fn().mockRejectedValue(dropped());
    vi.stubGlobal("fetch", fetch);
    await expect(fetchWithRetry("http://f/api/v1/x/", { method: "PATCH" })).rejects.toThrow(/may or may not have been made/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
