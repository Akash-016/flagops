// flagops init: put the four example workflows into a repo, adjusted to its flag folder and
// non-production environments, and list the GitHub settings that are left to do by hand.

import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isProduction, sortByEnvironment } from "./diff.js";
import type { FlagFile } from "./flagfile.js";
import { readFlagFiles } from "./state.js";

export const WORKFLOWS = ["flagops-validate.yml", "flagops-plan.yml", "flagops-apply.yml", "flagops-drift.yml"];

export interface InitOptions {
  dir: string; // folder with the flag files
  // Environments applied without approval. Every other environment (production, and any added
  // later) is applied by the job that waits for a reviewer.
  nonProduction: string[];
  branch: string; // the branch apply runs on (the repository's default branch)
  force: boolean; // overwrite workflow files that already exist
}

export const DEFAULT_NON_PRODUCTION = ["Development", "Staging"];

// A name that clearly says "not production": a word starting with dev, local, sandbox, test, qa,
// uat, stag, int(egration), demo, preview, nonprod or preprod. Only these go into the default list,
// so a production environment with an unusual name ("EUProd", "Main", "本番") is never applied by
// the job without approval just because the name check missed it.
const NON_PROD_WORD = /^(dev|local|sandbox|test|qa|uat|stag|int|demo|preview|nonprod|preprod)/;
export function looksNonProduction(name: string): boolean {
  if (isProduction(name)) return false;
  const folded = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const words = folded.split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w) => NON_PROD_WORD.test(w)) || /\b(non|pre)[^a-z0-9]*(prod|prd|live)/.test(folded);
}

// The environments whose names clearly say non-production, in the order changes flow
// (development, then staging, each group alphabetical). Empty when none do.
export function defaultNonProduction(envNames: string[]): string[] {
  return sortByEnvironment(envNames.filter(looksNonProduction).map((environment) => ({ environment }))).map((e) => e.environment);
}

// The non-production list init uses when --non-production isn't given: the non-production
// environments of the flag files in dir, else DEFAULT_NON_PRODUCTION. note says which, and why.
export async function pickNonProduction(
  dir: string,
  read: (dir: string) => Promise<FlagFile[]> = readFlagFiles,
): Promise<{ list: string[]; note: string }> {
  const fallback = (why: string) => ({
    list: DEFAULT_NON_PRODUCTION,
    note: `Non-production list: ${DEFAULT_NON_PRODUCTION.join(", ")} (the default; ${why}).`,
  });
  const names = await readdir(dir).then(
    (all) => all.filter((n) => /\.ya?ml$/i.test(n)),
    () => [],
  );
  if (names.length === 0) {
    return fallback(`no flag files in ${dir}/. Run flagops pull first to pick the list from them, or pass --non-production`);
  }
  let files: FlagFile[];
  try {
    files = await read(dir);
  } catch (err) {
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0];
    return fallback(`couldn't read the flag files in ${dir}/: ${first}`);
  }
  const envNames = files.map((f) => f.environment);
  const list = defaultNonProduction(envNames);
  const left = envNames.filter((n) => !list.includes(n) && !isProduction(n));
  const leftNote = left.length > 0 ? `. Left to the job that waits for approval: ${left.join(", ")}. Pass --non-production to choose yourself` : "";
  if (list.length === 0) return fallback(`no flag file in ${dir}/ is clearly non-production${leftNote}`);
  return { list, note: `Non-production list from ${dir}/: ${list.join(", ")}${leftNote}` };
}

// YAML-safe: plain words stay as they are, anything else is quoted.
// Plain words stay as they are; anything YAML could read as something else (null, true, 1e3,
// "-", "a, b") is quoted.
const YAML_WORDS = /^(null|true|false|yes|no|on|off|y|n|~)$/i;
const yamlValue = (s: string) => (/^[A-Za-z][A-Za-z0-9_.-]*$/.test(s) && !YAML_WORDS.test(s) ? s : JSON.stringify(s));

export function customize(template: string, opts: InitOptions): string {
  let s = template.replace(/^# Copy to \.github\/workflows\/ in the repo that holds your flag files\.\n/, "# Written by flagops init.\n");
  if (opts.branch !== "main") {
    s = s.replace(/^(\s+branches:) \[main\]$/gm, (_, key: string) => `${key} [${yamlValue(opts.branch)}]`);
    // The comments name the branch too. Only in comments (a "#" at the start of a line or
    // after a space), and only "main" as a whole word, not "remain" or "maintainer".
    s = s.replace(/^((?:.*?[ \t])??#)(.*)$/gm, (_, head: string, comment: string) => head + comment.replace(/\bmain\b/g, () => opts.branch));
  }
  const list = opts.nonProduction.join(", ");
  if (list !== "Development, Staging") {
    // The same list in both apply jobs (applied by one, left out by the other), and in the
    // plan and validate checks.
    s = s.replace(/^(\s+(?:(?:skip-)?environments|non-production):) Development, Staging\b/gm, (_, key: string) => `${key} ${yamlValue(list)}`);
  }
  if (opts.dir !== "flags") {
    s = s.replace(/"flags\/\*\*"/g, () => JSON.stringify(`${opts.dir}/**`));
    // Every FlagOps step reads the folder from its "dir" input.
    s = s.replace(/^(\s+)command: (\w+)$/gm, (_, indent: string, command: string) => `${indent}command: ${command}\n${indent}dir: ${yamlValue(opts.dir)}`);
  }
  return s;
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

export type OwnerType = "User" | "Organization";

// Whether a GitHub account is a user or an organization. GitHub's public API answers this
// without a login. Returns undefined when it can't tell (offline, rate-limited, no such account).
export async function githubOwnerType(owner: string): Promise<OwnerType | undefined> {
  try {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "flagops" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const type = ((await res.json()) as { type?: unknown }).type;
    return type === "User" || type === "Organization" ? type : undefined;
  } catch {
    return undefined;
  }
}

export interface RepoFiles {
  written: string[]; // files written or changed
  notes: string[]; // things the user should know or do next
}

// .github/CODEOWNERS, so workflow changes need a code owner's review (with the ruleset's
// "require review from code owners"), and .env in .gitignore, so a local key file isn't committed.
// CODEOWNERS names a user as @login, but an organization only as @org/team: GitHub ignores a
// bare @org, which would leave .github/ with no code owner.
export async function writeRepoFiles(
  repoDir: string,
  owner: string | undefined,
  lookupOwnerType: (owner: string) => Promise<OwnerType | undefined> = githubOwnerType,
  reviewers: string[] = [],
): Promise<RepoFiles> {
  const extra = reviewers.filter((r) => r.toLowerCase() !== owner?.toLowerCase()).map((r) => ` @${r.replace(/^@/, "")}`).join("");
  const written: string[] = [];
  const notes: string[] = [];
  const codeowners = path.join(repoDir, ".github", "CODEOWNERS");
  if (owner && !(await exists(codeowners))) {
    const type = await lookupOwnerType(owner);
    const header = "# Changes to workflows (and to this file) need review from:\n";
    let body: string;
    if (type === "Organization") {
      body =
        `${header}# ${owner} is an organization, and GitHub only accepts a team here, not @${owner}.\n` +
        `# Replace <your-team> with the team that reviews workflow changes, then remove the "# " below.\n` +
        `# /.github/ @${owner}/<your-team>${extra}\n`;
      notes.push(`.github/CODEOWNERS: ${owner} is an organization. Put your team's name in place of <your-team> and uncomment the rule.`);
    } else {
      body = `${header}/.github/ @${owner}${extra}\n`;
      if (!type) {
        notes.push(
          `.github/CODEOWNERS: couldn't check whether ${owner} is a user or an organization, so it names @${owner} as a user. ` +
            `If ${owner} is an organization, change it to @${owner}/<team>: GitHub ignores a bare @${owner}.`,
        );
      }
    }
    await mkdir(path.dirname(codeowners), { recursive: true });
    await writeFile(codeowners, body, "utf8");
    written.push(".github/CODEOWNERS");
  }
  const gitignore = path.join(repoDir, ".gitignore");
  const current = (await exists(gitignore)) ? await readFile(gitignore, "utf8") : "";
  if (!/^\.env$/m.test(current)) {
    await writeFile(gitignore, current + (current && !current.endsWith("\n") ? "\n" : "") + ".env\n", "utf8");
    written.push(".gitignore (.env)");
  }
  return { written, notes };
}

export async function writeWorkflows(repoDir: string, templatesDir: string, opts: InitOptions): Promise<{ written: string[]; kept: string[] }> {
  const out = path.join(repoDir, ".github", "workflows");
  await mkdir(out, { recursive: true });
  const written: string[] = [];
  const kept: string[] = [];
  for (const name of WORKFLOWS) {
    const target = path.join(out, name);
    if (!opts.force && (await exists(target))) {
      kept.push(name);
      continue;
    }
    await writeFile(target, customize(await readFile(path.join(templatesDir, name), "utf8"), opts), "utf8");
    written.push(name);
  }
  return { written, kept };
}

// "https://github.com/o/r.git" or "git@github.com:o/r.git" -> "o/r"
export function githubRepo(remoteUrl: string): string | undefined {
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim())?.[1];
}

export function checklist(opts: InitOptions, repo?: string): string {
  const settings = repo ? `https://github.com/${repo}/settings` : "your repository's Settings";
  return [
    "Left to do in GitHub. The quickest way: flagops setup-github --create-keys --reviewer <teammate>",
    "Or by hand (45-90 minutes; docs/setup-github.md in the FlagOps repository has details):",
    "",
    `1. Variable FLAGSMITH_API_URL, your Flagsmith API address (${repo ? `${settings}/variables/actions` : "Settings -> Secrets and variables -> Actions -> Variables"}):`,
    "     gh variable set FLAGSMITH_API_URL --body https://flagsmith.example.com/api/v1",
    "2. Secret FLAGSMITH_ENVIRONMENT_KEYS: one read-only server-side key per environment (Flagsmith: Environment settings -> SDK Keys), separated by spaces:",
    "     gh secret set FLAGSMITH_ENVIRONMENT_KEYS",
    `3. Environments "non-production" and "production" (${repo ? `${settings}/environments` : "Settings -> Environments"}): both limited to the ${opts.branch} branch, each with the secret FLAGSMITH_ADMIN_KEY:`,
    "     gh secret set FLAGSMITH_ADMIN_KEY --env non-production",
    "     gh secret set FLAGSMITH_ADMIN_KEY --env production",
    `   On "production" also add Required reviewers, turn on Prevent self-review, and turn off Allow administrators to bypass.`,
    `4. A ruleset on ${opts.branch} (${repo ? `${settings}/rules` : "Settings -> Rules"}): require a pull request, the "validate" check, and code owner review for /.github/ (init wrote .github/CODEOWNERS if it could tell your GitHub owner; commit it).`,
    "   Working alone: 0 approvals and no code owner review, or you can't merge.",
    `5. Add the flag files through a pull request (flagops pull --dir ${opts.dir} first if you have not), and check the plan comment.`,
    "",
    `The apply workflow applies ${opts.nonProduction.join(", ")} without approval and every other environment after a reviewer approves. To change that list, edit both jobs and the non-production line in the plan and validate workflows (or run init again with --non-production --force). validate and plan fail if a listed name has no flag file.`,
    "GitHub plans: in private repositories, environments need GitHub Pro, Team or Enterprise, and required reviewers need Enterprise. On GitHub Free, use a public repository.",
  ].join("\n");
}
