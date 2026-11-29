// flagops setup-github: the GitHub side of the setup, done through the gh CLI (which encrypts
// secrets itself and is already logged in). Every step can run again safely: it updates what
// exists instead of adding a second copy.

import { spawnSync } from "node:child_process";
import type { ServerKey } from "./flagsmith.js";

export interface GhResult {
  status: number;
  stdout: string;
  stderr: string;
}
// Runs gh with these arguments; input goes to stdin (how secrets are passed, never as arguments).
export type Gh = (args: string[], input?: string) => GhResult;

export const realGh: Gh = (args, input) => {
  const r = spawnSync("gh", args, { input, encoding: "utf8" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? r.error.message : "") };
};

export interface SetupOptions {
  repo: string; // owner/name
  apiUrl: string;
  adminKey: string;
  environmentKeys: string[]; // read-only server-side keys, one per environment
  reviewers: string[]; // GitHub logins who may approve production
  approvals: number; // approvals a pull request to the default branch needs
  // No reviewer other than the person running this, and nobody else can write (see reviewMode).
  // A solo maintainer can't approve their own pull request, so the ruleset then asks for no code
  // owner review (and reviewMode defaults approvals to 0).
  solo: boolean;
  // Turn off "Allow administrators to bypass" on production. Only safe when someone other than
  // the person running this can approve: with self-review blocked, a sole owner could never deploy.
  blockAdminBypass: boolean;
}

export interface Step {
  title: string;
  run: () => void;
}

export const RULESET_NAME = "FlagOps: protect main";

export class SetupError extends Error {}

// Plain-language reasons for the errors GitHub gives most often here.
function explain(path: string, output: string): string {
  if (/HTTP 404/.test(output) && path.includes("/environments")) {
    return "GitHub refused environments on this repository. In private repositories they need GitHub Pro, Team or Enterprise; on GitHub Free, make the repository public.";
  }
  if (/billing plan/i.test(output)) {
    return "GitHub's plan for this repository doesn't allow required reviewers (in private repositories they need GitHub Enterprise). Make the repository public, or run again without --reviewer to set up everything else.";
  }
  if (/HTTP 409/.test(output) && path.endsWith("/actions/permissions/workflow")) {
    return "an organization or enterprise policy sets the workflow permissions; change them there.";
  }
  if (/HTTP 403|Resource not accessible|Must have admin rights/i.test(output)) {
    return "you need admin rights on the repository (and a gh login with the repo scope: gh auth refresh -s repo).";
  }
  return output.trim().split("\n")[0] || "no details from gh";
}

function api<T = unknown>(gh: Gh, method: string, path: string, body?: unknown): T {
  const args = ["api", "-X", method, "-H", "Accept: application/vnd.github+json", path];
  if (body !== undefined) args.push("--input", "-");
  const r = gh(args, body === undefined ? undefined : JSON.stringify(body));
  if (r.status !== 0) throw new SetupError(`${method} ${path}: ${explain(path, r.stderr + r.stdout)}`);
  return (r.stdout.trim() ? JSON.parse(r.stdout) : undefined) as T;
}

function run(gh: Gh, args: string[], input?: string): void {
  const r = gh(args, input);
  if (r.status !== 0) throw new SetupError(`gh ${args.slice(0, 3).join(" ")}: ${explain("", r.stderr + r.stdout)}`);
}

// The repository's default branch, read from GitHub instead of assuming "main".
export function defaultBranch(gh: Gh, repo: string): string {
  const info = api<{ default_branch?: unknown } | undefined>(gh, "GET", `repos/${repo}`);
  const branch = info?.default_branch;
  if (typeof branch !== "string" || branch === "") throw new SetupError(`GET repos/${repo}: GitHub didn't say which branch is the default`);
  return branch;
}

export interface BranchPolicy {
  id: number;
  name: string;
  type?: string;
}

const isBranchPolicy = (p: BranchPolicy, branch: string) => p.name === branch && (p.type ?? "branch") === "branch";

function listPolicies(gh: Gh, repo: string, name: string): BranchPolicy[] {
  const r = api<{ branch_policies?: BranchPolicy[] } | undefined>(gh, "GET", `repos/${repo}/environments/${name}/deployment-branch-policies?per_page=100`);
  return Array.isArray(r?.branch_policies) ? r.branch_policies : [];
}

// Deployment branch policies other than the default branch, which the environment step removes
// (an old "master" or "*" policy would let another branch deploy). Read at plan time so the plan
// can name them. An environment that doesn't exist yet (404) has none to remove. Any other failure
// is returned as `error`, so the plan can say the old policies weren't checked; none are removed.
export function stalePolicies(gh: Gh, repo: string, name: string, branch: string): { stale: BranchPolicy[]; error?: string } {
  const path = `repos/${repo}/environments/${name}/deployment-branch-policies?per_page=100`;
  const r = gh(["api", "-X", "GET", "-H", "Accept: application/vnd.github+json", path]);
  if (r.status !== 0) {
    const output = r.stderr + r.stdout;
    if (/HTTP 404/.test(output)) return { stale: [] };
    return { stale: [], error: explain("", output) };
  }
  try {
    const list = (r.stdout.trim() ? JSON.parse(r.stdout) : undefined) as { branch_policies?: BranchPolicy[] } | undefined;
    const policies = Array.isArray(list?.branch_policies) ? list.branch_policies : [];
    return { stale: policies.filter((p) => !isBranchPolicy(p, branch)) };
  } catch {
    return { stale: [], error: "GitHub's answer wasn't JSON" };
  }
}

function policyTitle(found: { stale: BranchPolicy[]; error?: string }): string {
  if (found.error) return `; couldn't check for old deployment branch policies (${found.error}), so none are removed`;
  const stale = found.stale;
  if (stale.length === 0) return "";
  const names = stale.map((p) => `"${p.name}"${p.type === "tag" ? " (tag)" : ""}`).join(", ");
  return `, remove old deployment branch polic${stale.length === 1 ? "y" : "ies"} ${names}`;
}

// An environment limited to deployments from one branch, optionally with required reviewers.
// Removes the policies in `remove` (from the plan) once the default branch policy is in place.
function environment(
  gh: Gh,
  repo: string,
  name: string,
  branch: string,
  reviewerIds: number[],
  blockAdminBypass?: boolean,
  remove: BranchPolicy[] = [],
): void {
  const body: Record<string, unknown> = {
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  // Set it both ways: a solo re-run after an earlier team setup must turn bypass back on, or the
  // owner (blocked from approving their own deployment) could never release Production.
  if (blockAdminBypass !== undefined) body.can_admins_bypass = !blockAdminBypass;
  if (reviewerIds.length > 0) {
    body.reviewers = reviewerIds.map((id) => ({ type: "User", id }));
    body.prevent_self_review = true;
  }
  api(gh, "PUT", `repos/${repo}/environments/${name}`, body);
  const policies = listPolicies(gh, repo, name);
  if (!policies.some((p) => isBranchPolicy(p, branch))) {
    api(gh, "POST", `repos/${repo}/environments/${name}/deployment-branch-policies`, { name: branch, type: "branch" });
  }
  // Only the planned ones, and only if they are still there, so a re-run removes nothing more.
  const planned = new Set(remove.map((p) => p.id));
  for (const p of policies) {
    if (planned.has(p.id) && !isBranchPolicy(p, branch)) {
      api(gh, "DELETE", `repos/${repo}/environments/${name}/deployment-branch-policies/${p.id}`);
    }
  }
}

// The GitHub Actions app. Tying the required check to it means a commit status named "validate"
// posted by anyone else (a writer with a token, another app) can't stand in for the real run.
export const GITHUB_ACTIONS_APP_ID = 15368;

export function rulesetBody(approvals: number, codeOwnerReview = true) {
  return {
    name: RULESET_NAME,
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: approvals,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: codeOwnerReview,
          // Team mode: whoever pushed last can't be the one who approves, so a reviewer can't
          // approve and then slip in one more commit.
          require_last_push_approval: codeOwnerReview,
          required_review_thread_resolution: false,
        },
      },
      {
        type: "required_status_checks",
        parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "validate", integration_id: GITHUB_ACTIONS_APP_ID }] },
      },
    ],
  };
}

// Code owner review only in team mode, and not when the user turned review off with --approvals 0.
export function codeOwnerReview(o: Pick<SetupOptions, "solo" | "approvals">): boolean {
  return !o.solo && o.approvals > 0;
}

function rulesetTitle(o: SetupOptions, branch: string): string {
  const rest = `the "validate" check, no force-push or deletion`;
  const head = `Ruleset "${RULESET_NAME}" on the default branch (${branch}): `;
  if (!o.solo && o.approvals === 0) {
    return head + `pull requests need no approval and no code owner review (--approvals 0), although others can write here. Also ${rest}`;
  }
  if (!o.solo) return head + `pull requests with ${o.approvals} approval${o.approvals === 1 ? "" : "s"} and code owner review, ${rest}`;
  if (o.approvals === 0) return head + `you're the only maintainer, so pull requests need no approval; add --reviewer <teammate> for real review. Also ${rest}`;
  return (
    head +
    `pull requests with ${o.approvals} approval${o.approvals === 1 ? "" : "s"}, no code owner review, ${rest}. ` +
    `Warning: you're the only maintainer and can't approve your own pull requests, so you may be unable to merge; use --approvals 0 or add --reviewer <teammate>`
  );
}

export interface WorkflowPermissions {
  default_workflow_permissions: string; // "read" or "write"
  can_approve_pull_request_reviews: boolean;
}

// The repository's Actions workflow permissions: the GITHUB_TOKEN default, and whether workflows
// may approve pull requests. `error` says why they couldn't be read (often an organization or
// enterprise policy that sets them, or no admin rights).
export function workflowPermissions(gh: Gh, repo: string): { current?: WorkflowPermissions; error?: string } {
  const r = gh(["api", "-X", "GET", "-H", "Accept: application/vnd.github+json", `repos/${repo}/actions/permissions/workflow`]);
  if (r.status !== 0) return { error: explain("", r.stderr + r.stdout) };
  try {
    const p = JSON.parse(r.stdout) as Partial<WorkflowPermissions> | null;
    if (typeof p?.default_workflow_permissions === "string" && typeof p.can_approve_pull_request_reviews === "boolean") {
      return { current: { default_workflow_permissions: p.default_workflow_permissions, can_approve_pull_request_reviews: p.can_approve_pull_request_reviews } };
    }
    return { error: "GitHub's answer didn't include them" };
  } catch {
    return { error: "GitHub's answer wasn't JSON" };
  }
}

// Steps that stop a workflow's GITHUB_TOKEN from approving a flags pull request (which would meet
// the approval rule with no person involved) and give it read access unless a workflow asks for
// more. No step when both are already so. When they can't be read, a note asks to check by hand.
export function workflowPermissionSteps(gh: Gh, repo: string, notes: string[]): Step[] {
  const found = workflowPermissions(gh, repo);
  if (!found.current) {
    notes.push(
      `Couldn't read the repository's Actions workflow permissions (${found.error}); an organization or enterprise policy may set them. ` +
        `Check by hand in Settings -> Actions -> General -> Workflow permissions: "Read repository contents and packages permissions" selected and ` +
        `"Allow GitHub Actions to create and approve pull requests" off. Otherwise any workflow could approve a flags pull request in place of a person.`,
    );
    return [];
  }
  const path = `repos/${repo}/actions/permissions/workflow`;
  const steps: Step[] = [];
  if (found.current.can_approve_pull_request_reviews) {
    const body = { default_workflow_permissions: found.current.default_workflow_permissions, can_approve_pull_request_reviews: false };
    steps.push({
      title: `Actions: turn off "Allow GitHub Actions to create and approve pull requests", so no workflow can approve a flags pull request in place of a person`,
      run: () => api(gh, "PUT", path, body),
    });
  }
  if (found.current.default_workflow_permissions === "write") {
    const body = { default_workflow_permissions: "read", can_approve_pull_request_reviews: false };
    steps.push({
      title: `Actions: GITHUB_TOKEN gets read access by default, not write (the FlagOps workflows ask for what they need)`,
      run: () => api(gh, "PUT", path, body),
    });
  }
  return steps;
}

// GitHub's own runners (ubuntu-latest in the example workflows) can only reach a public address.
// Returns a warning for a local or private one (localhost, 127.x, 10.x, 172.16-31.x, 192.168.x,
// link-local, *.local, host.docker.internal, a name without a dot), else undefined.
export function privateAddressWarning(apiUrl: string): string | undefined {
  let host: string;
  try {
    host = new URL(apiUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
  const v4 = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  const [a, b] = v4 ? [Number(v4[1]), Number(v4[2])] : [NaN, NaN];
  const isPrivate =
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "host.docker.internal" ||
    host === "::1" || host === "0.0.0.0" || /^f[cd]/.test(host) || /^fe80:/.test(host) ||
    a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (!host.includes(".") && !host.includes(":"));
  if (!isPrivate) return undefined;
  return (
    `${apiUrl} is a local or private address. GitHub's own runners (runs-on: ubuntu-latest in the workflows) can't reach it, so plan, apply and drift would fail. ` +
    "Either run the workflows on a self-hosted runner that can reach Flagsmith (change runs-on in the four workflow files), or give Flagsmith a public HTTPS address and run setup-github again with that FLAGSMITH_API_URL."
  );
}

// Notes (things to check by hand) go into `notes`.
export function planSetup(gh: Gh, o: SetupOptions, notes: string[] = []): Step[] {
  const reviewerIds = () => o.reviewers.map((login) => api<{ id: number }>(gh, "GET", `users/${login}`).id);
  const branch = defaultBranch(gh, o.repo);
  const ruleset = rulesetBody(o.approvals, codeOwnerReview(o));
  const staleNonProd = stalePolicies(gh, o.repo, "non-production", branch);
  const staleProd = stalePolicies(gh, o.repo, "production", branch);
  const workflowSteps = workflowPermissionSteps(gh, o.repo, notes);
  return [
    {
      title: `Variable FLAGSMITH_API_URL = ${o.apiUrl}`,
      run: () => run(gh, ["variable", "set", "FLAGSMITH_API_URL", "--repo", o.repo, "--body", o.apiUrl]),
    },
    {
      title: `Secret FLAGSMITH_ENVIRONMENT_KEYS (${o.environmentKeys.length} read-only key${o.environmentKeys.length === 1 ? "" : "s"}, for plan and drift)`,
      run: () => run(gh, ["secret", "set", "FLAGSMITH_ENVIRONMENT_KEYS", "--repo", o.repo], o.environmentKeys.join(" ")),
    },
    {
      title: `Environment "non-production": deployments from ${branch} only, secret FLAGSMITH_ADMIN_KEY` + policyTitle(staleNonProd),
      run: () => {
        environment(gh, o.repo, "non-production", branch, [], undefined, staleNonProd.stale);
        run(gh, ["secret", "set", "FLAGSMITH_ADMIN_KEY", "--env", "non-production", "--repo", o.repo], o.adminKey);
      },
    },
    {
      title:
        `Environment "production": deployments from ${branch} only, secret FLAGSMITH_ADMIN_KEY` +
        (o.reviewers.length > 0 ? `, required reviewers ${o.reviewers.join(", ")}, self-review blocked` : ", no reviewers (add --reviewer)") +
        (o.blockAdminBypass ? ", no admin bypass" : "") +
        policyTitle(staleProd),
      run: () => {
        environment(gh, o.repo, "production", branch, reviewerIds(), o.blockAdminBypass, staleProd.stale);
        run(gh, ["secret", "set", "FLAGSMITH_ADMIN_KEY", "--env", "production", "--repo", o.repo], o.adminKey);
      },
    },
    {
      title: rulesetTitle(o, branch),
      run: () => {
        const existing = api<{ id: number; name: string }[]>(gh, "GET", `repos/${o.repo}/rulesets`).find((r) => r.name === RULESET_NAME);
        if (existing) api(gh, "PUT", `repos/${o.repo}/rulesets/${existing.id}`, ruleset);
        else api(gh, "POST", `repos/${o.repo}/rulesets`, ruleset);
      },
    },
    ...workflowSteps,
  ];
}

// Other people who can push to the repository (write, maintain or admin), read from its
// collaborators. `error` says why the list couldn't be read (usually: only admins may read it).
// Reads the first 100; any other writer among them is enough to call it a team. `writers` holds
// every login that can write (me included, lower case), and is left out when the list may be
// cut short at 100, since then a missing login proves nothing.
export interface Writers {
  others: string[];
  writers?: Set<string>;
  error?: string;
}

export function otherWriters(gh: Gh, repo: string, me: string): Writers {
  let list: unknown;
  try {
    list = api(gh, "GET", `repos/${repo}/collaborators?affiliation=all&per_page=100`);
  } catch (err) {
    return { others: [], error: (err as Error).message };
  }
  if (!Array.isArray(list)) return { others: [], error: "GitHub didn't return a list of collaborators" };
  const others: string[] = [];
  const writers = new Set<string>();
  for (const c of list as { login?: unknown; permissions?: Record<string, unknown>; role_name?: unknown }[]) {
    if (!c || typeof c.login !== "string") continue;
    const p = c.permissions ?? {};
    const role = typeof c.role_name === "string" ? c.role_name.toLowerCase() : "";
    if (!(p.push === true || p.maintain === true || p.admin === true || ["write", "maintain", "admin"].includes(role))) continue;
    writers.add(c.login.toLowerCase());
    if (c.login.toLowerCase() !== me.toLowerCase()) others.push(c.login);
  }
  return list.length >= 100 ? { others } : { others, writers };
}

export interface ReviewMode {
  solo: boolean; // nobody else can review: no code owner review, approvals default to 0
  blockAdminBypass: boolean; // a production reviewer other than me exists
  approvals: number;
  notes: string[];
  teammates: string[]; // --reviewer logins other than me whose approval GitHub counts
}

// Team or solo. Solo only when no --reviewer names someone else and nobody else can write to the
// repository. If the collaborators couldn't be read, assume a team: that is the safe side.
// Admin bypass on production stays tied to --reviewer, or the owner could be locked out of it.
// A reviewer without write access doesn't count: GitHub ignores their approval, so counting them
// would ask a solo owner for an approval nobody can give. Only judged when the list was read.
export function reviewMode(me: string, reviewers: string[], givenApprovals: number | undefined, writers: Writers): ReviewMode {
  const notes: string[] = [];
  const named = [...new Set(reviewers.map((r) => r.replace(/^@/, "")))].filter((r) => r.toLowerCase() !== me.toLowerCase());
  const canJudge = !writers.error && writers.writers !== undefined;
  const noAccess = canJudge ? named.filter((r) => !writers.writers!.has(r.toLowerCase())) : [];
  const teammates = named.filter((r) => !noAccess.includes(r));
  for (const r of noAccess) {
    notes.push(
      `${r} has no write access, so GitHub won't count their approval and won't accept them as a required reviewer: add them as a collaborator with write access first.`,
    );
  }
  const blockAdminBypass = teammates.length > 0;
  const solo = !blockAdminBypass && !writers.error && writers.others.length === 0;
  const approvals = givenApprovals ?? (solo ? 0 : 1);
  const review = `${approvals} approval${approvals === 1 ? "" : "s"}${approvals > 0 ? " and code owner review" : ""}`;
  if (!blockAdminBypass && writers.error) {
    notes.push(`Couldn't read who else can write to the repository (${writers.error}), so assuming a team repository: pull requests need ${review}.`);
  } else if (!blockAdminBypass && writers.others.length > 0) {
    notes.push(`Others can write to this repository (${writers.others.join(", ")}), so it is set up as a team repository: pull requests need ${review}.`);
  }
  if (!solo && approvals === 0) notes.push("--approvals 0: pull requests to the default branch won't need anyone's review, although others can write here.");
  return { solo, blockAdminBypass, approvals, notes, teammates };
}

// The paths whose owners matter for the warning below: the apply workflow (it holds the
// production gate), CODEOWNERS itself, and any other file (a flag file, say), for "* @me".
export const CODEOWNERS_PATHS = [".github/workflows/flagops-apply.yml", ".github/CODEOWNERS", "flags/x.yaml"];

// Where GitHub looks for CODEOWNERS, in order; it uses the first it finds. Relative to the top
// of the repository.
export const CODEOWNERS_PLACES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

export function findCodeowners(exists: (relative: string) => boolean): string | undefined {
  return CODEOWNERS_PLACES.find(exists);
}

const escapeRegExp = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

// One CODEOWNERS pattern as a regular expression over a path from the repository root, with
// gitignore-style rules: a leading "/" or a "/" inside anchors it at the root, otherwise it
// matches at any depth; "*" stays within one folder, "**" crosses folders; a trailing "/" means
// everything in that folder; a pattern also matches everything under a folder it names, except
// one ending in "/*", which GitHub limits to the folder's own files.
export function codeownersPattern(pattern: string): RegExp {
  let p = pattern;
  const anchored = p.startsWith("/") || p.slice(0, -1).includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  const folder = p.endsWith("/");
  if (folder) p = p.slice(0, -1);
  let re = "";
  for (let i = 0; i < p.length; ) {
    if (p.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 3;
    } else if (p.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (p[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else if (p[i] === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += escapeRegExp(p[i]);
      i += 1;
    }
  }
  const tail = folder ? "/.*" : pattern.endsWith("/*") ? "" : "(?:/.*)?";
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${re}${tail}$`);
}

// The owners GitHub gives a file: the last matching line wins, and a matching line with no owners
// leaves the file unowned (empty list). Owners come back lower case, without "@".
export function codeownersFor(text: string, file: string): string[] {
  let owners: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...rest] = line.split(/\s+/);
    if (codeownersPattern(pattern).test(file)) owners = rest.map((o) => o.replace(/^@/, "").toLowerCase());
  }
  return owners;
}

// The paths (of `paths`) whose only code owner is `me`. With code owner review on, nobody
// could approve a pull request that changes them (GitHub blocks self-approval).
export function codeownersOnlyMe(text: string, me: string, paths: string[] = CODEOWNERS_PATHS): string[] {
  return paths.filter((file) => {
    const owners = codeownersFor(text, file);
    return owners.length > 0 && owners.every((o) => o === me.toLowerCase());
  });
}

// Runs the steps in order and stops at the first failure. Steps are safe to repeat.
export function runSetup(steps: Step[], log: (line: string) => void): { done: number; failed?: string } {
  let done = 0;
  for (const step of steps) {
    try {
      step.run();
      log(`  done   ${step.title}`);
      done++;
    } catch (err) {
      log(`  FAILED ${step.title}\n         ${(err as Error).message}`);
      return { done, failed: (err as Error).message };
    }
  }
  return { done };
}

// What --create-keys needs from the Flagsmith client (a fake in tests).
export interface KeyClient {
  listServerKeys(envApiKey: string): Promise<ServerKey[]>;
  createServerKey(envApiKey: string, name: string): Promise<string>;
}

function usable(k: ServerKey, name: string, now: number): boolean {
  if (k.name !== name || k.active === false) return false;
  return !k.expires_at || !(Date.parse(k.expires_at) <= now);
}

// One read-only key per environment: reuses a key with this name when Flagsmith lists one with
// its value, and creates one only when it can't. Notes say why a key had to be created.
export async function ensureServerKeys(
  client: KeyClient,
  environments: { name: string; api_key: string }[],
  name: string,
  now = Date.now(),
): Promise<{ keys: string[]; reused: number; created: number; notes: string[] }> {
  const keys: string[] = [];
  const notes: string[] = [];
  let reused = 0;
  let created = 0;
  for (const env of environments) {
    let existing: ServerKey[] = [];
    try {
      existing = await client.listServerKeys(env.api_key);
    } catch (err) {
      notes.push(`Couldn't list the keys of "${env.name}" (${(err as Error).message}), so created a new one.`);
    }
    const matches = (Array.isArray(existing) ? existing : []).filter((k) => k && usable(k, name, now));
    const found = matches.find((k) => typeof k.key === "string" && k.key !== "");
    if (found) {
      keys.push(found.key!);
      reused++;
      continue;
    }
    if (matches.length > 0) notes.push(`Flagsmith lists a "${name}" key for "${env.name}" but not its value, so created a new one.`);
    keys.push(await client.createServerKey(env.api_key, name));
    created++;
  }
  return { keys, reused, created, notes };
}
