// Safety checks that decide whether an apply may go ahead. Kept apart from action.ts and cli.ts
// so they can be tested without git, a network or Flagsmith.

import { isProduction, type EnvironmentPlan } from "./diff.js";

export interface GitResult {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
}
export type GitRunner = (args: string[]) => GitResult;

export type Decision = { ok: true; message?: string } | { ok: false; message: string };

// latest-only: re-running an old workflow run reuses its commit. For apply that could put old
// flag files back, so apply only goes ahead if its flag files are the same as on the tip of its
// branch. Other commits since (a README change, say) don't matter. Any doubt refuses.
// ref and sha come from GITHUB_REF and GITHUB_SHA; dir is the flag folder relative to the checkout.
export function checkLatestOnly(ref: string, sha: string, dir: string, git: GitRunner): Decision {
  // Tags and pull request refs have no branch tip to compare with.
  if (!ref.startsWith("refs/heads/") || !sha) return { ok: true };
  const branch = ref.slice("refs/heads/".length);
  const r = git(["ls-remote", "origin", ref]);
  // ls-remote matches any ref that ends with this one ("a/refs/heads/main" too): take the exact line.
  const tip =
    (r.stdout ?? "")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find((f) => f[1] === ref)?.[0] ?? "";
  if (r.status !== 0 || !tip) {
    // A failed ls-remote, or a branch that no longer exists: don't guess.
    return { ok: false, message: `Couldn't check ${branch} for newer flag files (is the repository checked out, and does the branch still exist?). Set latest-only: false to skip this check.` };
  }
  if (tip === sha) return { ok: true };
  const fetched = git(["fetch", "--no-tags", "--depth=1", "origin", tip]);
  const diff = fetched.status === 0 ? git(["diff", "--quiet", sha, "FETCH_HEAD", "--", dir]) : fetched;
  if (diff.status === 1) {
    return {
      ok: false,
      message: `This run is for ${sha.slice(0, 7)}, but the flag files on ${branch} have changed since (now ${tip.slice(0, 7)}). Re-running an old run would apply old flag files; the newer commit's run applies the current ones. To apply the current flag files again, use "Run workflow" on the apply workflow.`,
    };
  }
  if (diff.status !== 0) {
    return { ok: false, message: `Couldn't compare the flag files with ${branch} (${(diff.stderr ?? "").trim().split("\n")[0]}). Set latest-only: false to skip this check.` };
  }
  return { ok: true, message: `${branch} has moved on to ${tip.slice(0, 7)}, but its flag files are the same as in ${sha.slice(0, 7)}, so this apply goes ahead.` };
}

// --no-production: a job without an approval step must never reach production, even one added
// later under a new name ("Production EU"). It refuses when any planned environment looks like
// production, with changes or without: whether a run has changes must not decide whether a job
// without approval may touch production.
export function productionRefusal(plans: EnvironmentPlan[]): Decision {
  const prod = plans.filter((p) => isProduction(p.environment)).map((p) => p.environment);
  if (prod.length === 0) return { ok: true };
  return {
    ok: false,
    message: `${prod.join(", ")} looks like production, and this apply doesn't apply production (--no-production). Nothing changed. Leave it to the production job.`,
  };
}
