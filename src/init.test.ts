import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import { checklist, customize, defaultNonProduction, githubOwnerType, githubRepo, pickNonProduction, WORKFLOWS, writeRepoFiles, writeWorkflows } from "./init.js";

const templates = path.resolve(import.meta.dirname, "..", "examples", "workflows");
const opts = { dir: "flags", nonProduction: ["Development", "Staging"], branch: "main", force: false };

describe("flagops init", () => {
  it("writes the four example workflows, and keeps existing ones unless forced", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(repo, ".github", "workflows", "flagops-plan.yml"), "mine\n");
    const first = await writeWorkflows(repo, templates, opts);
    expect(first.kept).toEqual(["flagops-plan.yml"]);
    expect(first.written).toHaveLength(3);
    expect(readFileSync(path.join(repo, ".github", "workflows", "flagops-plan.yml"), "utf8")).toBe("mine\n");
    const forced = await writeWorkflows(repo, templates, { ...opts, force: true });
    expect(forced.written).toEqual(WORKFLOWS);
  });

  it("adjusts the flag folder and production name, and the result is still valid YAML", () => {
    const apply = readFileSync(path.join(templates, "flagops-apply.yml"), "utf8");
    const out = customize(apply, { dir: "config/flags", nonProduction: ["Dev", "QA"], branch: "main", force: false });
    expect(out).toContain("  environments: \"Dev, QA\"");
    expect(out).toContain("skip-environments: \"Dev, QA\"");
    expect(out).not.toContain("Development, Staging");
    expect(out).toContain('allow-production: "false"');
    expect(out).toContain('- "config/flags/**"');
    const workflow = YAML.parse(out);
    const steps = workflow.jobs["apply-non-production"].steps.filter((s: { with?: { command?: string } }) => s.with?.command);
    expect(steps.every((s: { with: { dir?: string } }) => s.with.dir === "config/flags")).toBe(true);
    expect(customize(apply, opts)).toContain("# Written by flagops init.");
  });

  it("writes the repository's branch, and quotes anything YAML would misread", () => {
    const apply = readFileSync(path.join(templates, "flagops-apply.yml"), "utf8");
    const out = customize(apply, { dir: "flags", nonProduction: ["null"], branch: "master", force: false });
    expect(out).toContain("branches: [master]");
    expect(out).not.toContain("branches: [main]");
    const workflow = YAML.parse(out);
    expect(workflow.on.push.branches).toEqual(["master"]);
    const nonProd = workflow.jobs["apply-non-production"].steps.find((st: { with?: { command?: string } }) => st.with?.command === "apply");
    expect(nonProd.with.environments).toBe("null"); // a string, not YAML null
    for (const odd of ["-", "1e3", "true", "Dev, QA"]) {
      expect(() => YAML.parse(customize(apply, { dir: "flags", nonProduction: [odd], branch: "main", force: false }))).not.toThrow();
    }
    expect(checklist({ ...opts, branch: "trunk" })).toContain("limited to the trunk branch");
  });

  it("writes the non-production list into the plan and validate checks too", () => {
    for (const name of ["flagops-plan.yml", "flagops-validate.yml"]) {
      const template = readFileSync(path.join(templates, name), "utf8");
      expect(template).toContain("non-production: Development, Staging");
      const step = (out: string) => YAML.parse(out).jobs[Object.keys(YAML.parse(out).jobs)[0]].steps.find((st: { with?: { command?: string } }) => st.with?.command);
      expect(step(customize(template, opts)).with["non-production"]).toBe("Development, Staging");
      const out = customize(template, { dir: "config/flags", nonProduction: ["Dev", "QA"], branch: "main", force: false });
      expect(out).toContain('non-production: "Dev, QA" # the same list as in flagops-apply.yml');
      expect(step(out).with["non-production"]).toBe("Dev, QA");
      expect(step(out).with.dir).toBe("config/flags");
      expect(step(customize(template, { ...opts, nonProduction: ["yes"] })).with["non-production"]).toBe("yes"); // quoted, not a boolean
    }
  });

  it("names the branch in the comments too, but only the word main", () => {
    const comments = (s: string) => s.split("\n").filter((l) => l.includes("#")).join("\n");
    for (const name of WORKFLOWS) {
      const template = readFileSync(path.join(templates, name), "utf8");
      const out = customize(template, { ...opts, branch: "trunk" });
      expect(comments(out), name).not.toMatch(/\bmain\b/);
      expect(out.replace(/\btrunk\b/g, "main").replace("# Written by flagops init.", "# Copy to .github/workflows/ in the repo that holds your flag files.")).toBe(template);
      expect(customize(template, opts)).not.toContain("trunk");
    }
    const apply = customize(readFileSync(path.join(templates, "flagops-apply.yml"), "utf8"), { ...opts, branch: "release/v$1" });
    expect(apply).toContain("# On merge to release/v$1: applies");
    expect(apply).toContain("Selected branches -> release/v$1.");
    expect(apply).toContain("workflow_dispatch: # run it by hand (Actions tab) to apply the current release/v$1 again");
    expect(apply).toContain('branches: ["release/v$1"]');
    const odd = "# The maintainer and domain remain on main.\nname: main # main, not mainline\nkey: main\n";
    expect(customize(odd, { ...opts, branch: "dev" })).toBe("# The maintainer and domain remain on dev.\nname: main # dev, not mainline\nkey: main\n");
  });

  it("takes $ in names literally", () => {
    const apply = readFileSync(path.join(templates, "flagops-apply.yml"), "utf8");
    const out = customize(apply, { dir: "a$1b", nonProduction: ["Dev$1x"], branch: "main", force: false });
    expect(out).toContain('environments: "Dev$1x"');
    expect(out).toContain('- "a$1b/**"');
    expect(() => YAML.parse(out)).not.toThrow();
  });

  const user = async () => "User" as const;
  const org = async () => "Organization" as const;
  const unknown = async () => undefined;
  const codeownersIn = (repo: string) => readFileSync(path.join(repo, ".github", "CODEOWNERS"), "utf8");

  it("writes CODEOWNERS for a user's .github/ and keeps .env out of Git, once", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    writeFileSync(path.join(repo, ".gitignore"), "node_modules");
    expect(await writeRepoFiles(repo, "someone", user)).toEqual({ written: [".github/CODEOWNERS", ".gitignore (.env)"], notes: [] });
    expect(codeownersIn(repo)).toMatch(/^\/\.github\/ @someone$/m);
    expect(readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe("node_modules\n.env\n");
    const lookup = vi.fn(org);
    expect(await writeRepoFiles(repo, "someone", lookup)).toEqual({ written: [], notes: [] });
    expect(lookup).not.toHaveBeenCalled();
    expect(codeownersIn(repo)).toMatch(/^\/\.github\/ @someone$/m);
  });

  it("leaves an organization's CODEOWNERS rule commented out until a team is filled in", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    const { written, notes } = await writeRepoFiles(repo, "acme", org);
    expect(written).toContain(".github/CODEOWNERS");
    const text = codeownersIn(repo);
    expect(text).toContain("# /.github/ @acme/<your-team>\n");
    expect(text).not.toMatch(/^[^#]/m); // no active rule
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("<your-team>");
  });

  it("assumes a user when the account type can't be looked up, and says so", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    const { written, notes } = await writeRepoFiles(repo, "someone", unknown);
    expect(written).toContain(".github/CODEOWNERS");
    expect(codeownersIn(repo)).toMatch(/^\/\.github\/ @someone$/m);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("@someone/<team>");
  });

  it("writes no CODEOWNERS without a GitHub owner", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    const lookup = vi.fn(user);
    expect(await writeRepoFiles(repo, undefined, lookup)).toEqual({ written: [".gitignore (.env)"], notes: [] });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("reads the account type from GitHub's public API, and gives up quietly on errors", async () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
    const real = globalThis.fetch;
    try {
      globalThis.fetch = answer(200, { type: "Organization" });
      expect(await githubOwnerType("acme")).toBe("Organization");
      expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("https://api.github.com/users/acme");
      globalThis.fetch = answer(200, { type: "User" });
      expect(await githubOwnerType("someone")).toBe("User");
      globalThis.fetch = answer(404, { message: "Not Found" });
      expect(await githubOwnerType("nobody")).toBeUndefined();
      globalThis.fetch = answer(403, { message: "API rate limit exceeded" });
      expect(await githubOwnerType("someone")).toBeUndefined();
      globalThis.fetch = vi.fn(async () => {
        throw new TypeError("fetch failed");
      });
      expect(await githubOwnerType("someone")).toBeUndefined();
    } finally {
      globalThis.fetch = real;
    }
  });

  it("adds reviewers to CODEOWNERS, so a teammate can approve the owner's workflow changes", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "flagops-init-"));
    await writeRepoFiles(repo, "someone", async () => "User", ["teammate", "someone"]);
    expect(readFileSync(path.join(repo, ".github", "CODEOWNERS"), "utf8")).toContain("/.github/ @someone @teammate\n");
  });

  it("reads the repository from a git remote and links its settings", () => {
    expect(githubRepo("https://github.com/someone/shop.git")).toBe("someone/shop");
    expect(githubRepo("git@github.com:someone/shop.git")).toBe("someone/shop");
    expect(githubRepo("https://gitlab.com/someone/shop.git")).toBeUndefined();
    expect(checklist(opts, "someone/shop")).toContain("https://github.com/someone/shop/settings/environments");
    expect(checklist(opts)).toContain("Settings -> Environments");
  });
});

describe("init's default non-production list", () => {
  it("takes the names that aren't production-like, in the order changes flow", () => {
    expect(defaultNonProduction(["Production", "QA", "Development"])).toEqual(["Development", "QA"]);
    expect(defaultNonProduction(["Development", "Production"])).toEqual(["Development"]);
    expect(defaultNonProduction(["Staging", "prod-eu", "Dev", "Preprod", "Live"])).toEqual(["Dev", "Preprod", "Staging"]);
    expect(defaultNonProduction(["Production", "prod-eu"])).toEqual([]);
    expect(defaultNonProduction([])).toEqual([]);
    // Unusual names are left to the job with approval, never guessed into the one without.
    expect(defaultNonProduction(["Development", "Staging", "EUProd", "AppProd", "Main", "Customer", "Release", "本番", "Prοd", "Production", "Sandbox", "UAT-2", "Integration", "Non-Live"])).toEqual(["Development", "Integration", "Sandbox", "Non-Live", "Staging", "UAT-2"]);
  });

  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "flagops-init-np-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    return dir;
  };
  const env = (name: string) => `environment: ${name}
flags:
  a:
    enabled: true
    value: null
`;

  it("reads the list from the flag files", async () => {
    const dir = folder({ "development.yaml": env("Development"), "production.yaml": env("Production"), "qa.yaml": env("QA") });
    const picked = await pickNonProduction(dir);
    expect(picked.list).toEqual(["Development", "QA"]);
    expect(picked.note).toBe(`Non-production list from ${dir}/: Development, QA`);
  });

  it("falls back to Development, Staging with a note when there's nothing to read", async () => {
    const missing = await pickNonProduction(path.join(tmpdir(), "flagops-no-such-folder-" + Date.now()));
    expect(missing.list).toEqual(["Development", "Staging"]);
    expect(missing.note).toContain("the default; no flag files in");
    const empty = await pickNonProduction(folder({ "notes.txt": "hi" }));
    expect(empty.list).toEqual(["Development", "Staging"]);
    const allProd = await pickNonProduction(folder({ "production.yaml": env("Production") }));
    expect(allProd.list).toEqual(["Development", "Staging"]);
    expect(allProd.note).toContain("is clearly non-production");
  });

  it("doesn't crash on broken flag files", async () => {
    const picked = await pickNonProduction(folder({ "development.yaml": env("Development"), "bad.yaml": "environment: [\n" }));
    expect(picked.list).toEqual(["Development", "Staging"]);
    expect(picked.note).toContain("couldn't read the flag files");
    expect(picked.note).not.toContain("\n");
    const thrown = await pickNonProduction(folder({ "x.yml": env("Dev") }), async () => {
      throw "not an Error";
    });
    expect(thrown.note).toContain("not an Error");
  });

  it("checklist says validate fails on a missing flag file, and gives the solo exception", () => {
    const text = checklist({ dir: "flags", nonProduction: ["Development"], branch: "main", force: false });
    expect(text).toContain("validate and plan fail if a listed name has no flag file");
    expect(text).toContain("Working alone: 0 approvals and no code owner review, or you can't merge.");
  });
});

describe("example workflows", () => {
  const steps = (wf: { jobs: Record<string, { steps: { uses?: string }[] }> }) => Object.values(wf.jobs).flatMap((j) => j.steps);

  it("pin every action by commit SHA, the same one in every file", () => {
    const pins = new Map<string, Set<string>>();
    for (const name of WORKFLOWS) {
      const text = readFileSync(path.join(templates, name), "utf8");
      for (const st of steps(YAML.parse(text))) {
        if (!st.uses) continue;
        const [action, ref] = st.uses.split("@");
        expect(ref, `${name}: ${st.uses}`).toMatch(/^[0-9a-f]{40}$/);
        pins.set(action, (pins.get(action) ?? new Set()).add(ref));
      }
      // Pins survive init's changes.
      expect(customize(text, { dir: "config/flags", nonProduction: ["Dev"], branch: "trunk", force: false })).toContain("uses: actions/checkout@");
    }
    expect([...pins.keys()].sort()).toEqual(["Akash-016/flagops", "actions/checkout"]);
    for (const [action, refs] of pins) expect(refs.size, action).toBe(1);
  });

  it("declare their own permissions, so a read-only GITHUB_TOKEN default doesn't break them", () => {
    const needs: Record<string, Record<string, string>> = {
      "flagops-plan.yml": { contents: "read", "pull-requests": "write" },
      "flagops-drift.yml": { contents: "read", issues: "write" },
      "flagops-validate.yml": { contents: "read" },
      "flagops-apply.yml": { contents: "read" },
    };
    for (const name of WORKFLOWS) {
      const wf = YAML.parse(readFileSync(path.join(templates, name), "utf8"));
      expect(wf.permissions, name).toEqual(needs[name]);
    }
  });
});
