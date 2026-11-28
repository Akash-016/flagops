import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cwd = process.cwd();
const saved = { url: process.env.FLAGSMITH_API_URL, actions: process.env.GITHUB_ACTIONS };

afterEach(() => {
  process.chdir(cwd);
  for (const [key, value] of [["FLAGSMITH_API_URL", saved.url], ["GITHUB_ACTIONS", saved.actions]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
});

// config.ts reads .env when it's first imported, so each test imports a fresh copy.
async function loadIn(dir: string) {
  delete process.env.FLAGSMITH_API_URL;
  delete process.env.GITHUB_ACTIONS;
  process.chdir(dir);
  vi.resetModules();
  return import("./config.js");
}

describe(".env loading", () => {
  it("reads .env in the current folder", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "flagops-env-"));
    writeFileSync(path.join(dir, ".env"), "FLAGSMITH_API_URL=https://here.example/api/v1\n");
    expect((await loadIn(dir)).getApiUrl()).toBe("https://here.example/api/v1");
  });

  it("ignores a .env in the parent folder", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "flagops-env-"));
    writeFileSync(path.join(parent, ".env"), "FLAGSMITH_API_URL=https://parent.example/api/v1\n");
    const child = path.join(parent, "repo");
    mkdirSync(child);
    expect((await loadIn(child)).getApiUrl()).toBe("http://localhost:8000/api/v1");
  });
});
