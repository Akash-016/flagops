#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { getApiUrl, getConfig, getEnvironmentKeys } from "./config.js";
import { FlagsmithClient, type FeatureState, type Project } from "./flagsmith.js";
import { buildFlagFile, fileNameFor, flagFileSchema, toYaml, type FlagFile } from "./flagfile.js";
import { createInterface } from "node:readline/promises";
import {
  archiveConflicts,
  isProduction,
  missingEnvironments,
  multivariateNote,
  segmentProblems,
  changedFlags,
  guardOutput,
  countActions,
  countDrift,
  formatDrift,
  formatDriftMarkdown,
  formatPlan,
  formatPlanMarkdown,
} from "./diff.js";
import { findReferences } from "./references.js";
import { findStaleFlags, formatStale, formatStaleMarkdown } from "./stale.js";
import { adminSource, buildPlans, findStaleFlagFiles, keySource, listFlagFiles, removeStaleFlagFiles, staleFlagFileWarning, staleMismatch, readFlagFiles, type LiveSource } from "./state.js";
import { applyPlans } from "./apply.js";
import { productionRefusal } from "./guards.js";
import { checklist, githubRepo, pickNonProduction, writeRepoFiles, writeWorkflows } from "./init.js";
import { fileURLToPath } from "node:url";
import { codeOwnerReview, codeownersOnlyMe, ensureServerKeys, findCodeowners, otherWriters, planSetup, realGh, reviewMode, runSetup } from "./setup.js";
import { spawnSync } from "node:child_process";
import { checkNonProduction, onceList, parseList } from "./validate.js";

for (const method of ["log", "error"] as const) {
  const write = console[method];
  console[method] = (...args: unknown[]) => write(...args.map((a) => (typeof a === "string" ? guardOutput(a) : a)));
}

const program = new Command();

// The version from package.json, next to dist/ in the installed package and the Action.
function packageVersion(): string {
  try {
    const dir = typeof __dirname === "string" ? __dirname : ".";
    return (JSON.parse(readFileSync(path.join(dir, "..", "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

program
  .name("flagops")
  .description("Manage Flagsmith flags like code: every change reviewed in a pull request.")
  .version(packageVersion(), "-V, --version");

function client(): FlagsmithClient {
  const { apiUrl, adminKey } = getConfig();
  return new FlagsmithClient(apiUrl, adminKey);
}

// Pick the project from --project (id or name), FLAGSMITH_PROJECT, or the only one there is.
async function resolveProject(fs: FlagsmithClient, wanted?: string): Promise<Project> {
  const projects = await fs.listProjects();
  const choice = wanted ?? process.env.FLAGSMITH_PROJECT;
  if (choice) {
    const match = projects.find((p) => String(p.id) === choice || p.name === choice);
    if (!match) throw new Error(`No project "${choice}". Available: ${projects.map((p) => `${p.id} (${p.name})`).join(", ")}`);
    return match;
  }
  if (projects.length === 1) return projects[0];
  if (projects.length === 0) throw new Error("This Flagsmith instance has no projects.");
  throw new Error(
    `Several projects found. Pick one with --project: ${projects.map((p) => `${p.id} (${p.name})`).join(", ")}`,
  );
}

program
  .command("init")
  .description("Add the FlagOps GitHub workflows to this repo and list the setup steps left to do")
  .option("-d, --dir <dir>", "folder for the flag files", "flags")
  .option(
    "--non-production <names>",
    "comma-separated environments applied without approval; every other one waits for a reviewer (default: the non-production environments in the flag files, else Development, Staging)",
    onceList,
  )
  .option("--force", "overwrite workflow files that already exist")
  .option("--branch <name>", "branch that apply runs on (default: the remote's default branch, else main)")
  .option("--reviewer <login>", "teammate who also reviews workflow changes, added to CODEOWNERS (repeat for more)", collect)
  .action(async (opts: { dir: string; nonProduction?: string; force?: boolean; branch?: string; reviewer?: string[] }) => {
    let nonProduction: string[];
    if (opts.nonProduction === undefined) {
      const picked = await pickNonProduction(opts.dir);
      console.log(picked.note);
      nonProduction = picked.list;
    } else {
      nonProduction = opts.nonProduction.split(",").map((e) => e.trim()).filter(Boolean);
    }
    if (nonProduction.length === 0) throw new Error("--non-production needs at least one environment name");
    const prodLike = nonProduction.filter(isProduction);
    if (prodLike.length > 0) throw new Error(`${prodLike.join(", ")} looks like production; it must not be applied without approval.`);
    // The branch apply runs on: --branch, else the remote's default branch, else main.
    const head = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8" }).stdout?.trim() ?? "";
    const branch = opts.branch ?? (head.startsWith("origin/") ? head.slice("origin/".length) : "main");
    const options = { dir: opts.dir, nonProduction, branch, force: Boolean(opts.force) };
    // The example workflows ship with FlagOps, next to dist/.
    const here = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
    const { written, kept } = await writeWorkflows(".", path.resolve(here, "..", "examples", "workflows"), options);
    for (const name of written) console.log(`  wrote .github/workflows/${name}`);
    for (const name of kept) console.log(`  kept  .github/workflows/${name} (already there; --force overwrites it)`);
    const remote = spawnSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).stdout ?? "";
    const repo = githubRepo(remote);
    const files = await writeRepoFiles(".", repo?.split("/")[0], undefined, (opts.reviewer ?? []).map((r) => r.replace(/^@/, "")));
    for (const file of files.written) console.log(`  wrote ${file}`);
    for (const note of files.notes) console.log(`\nNote: ${note}`);
    if (kept.length > 0) console.log("\nKept files weren't changed, so they may not match the list below. Run with --force to rewrite them.");
    console.log("\n" + checklist(options, repo));
  });

program
  .command("setup-github")
  .description("Set up the GitHub side for this repo with the gh CLI: variable, secrets, environments, ruleset")
  .option("--repo <owner/name>", "GitHub repository (default: this folder's origin remote)")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("--reviewer <login>", "GitHub user who may approve production (repeat for more)", collect)
  .option("--approvals <n>", "approvals a pull request to the default branch needs (default: 1 when a teammate reviewer is given or others can write to the repo, 0 when you're the only one)")
  .option("--create-keys", "create the read-only server-side keys in Flagsmith (otherwise FLAGSMITH_ENVIRONMENT_KEYS is used)")
  .option("-y, --yes", "don't ask for confirmation")
  .action(async (opts: { repo?: string; project?: string; reviewer?: string[]; approvals?: string; createKeys?: boolean; yes?: boolean }) => {
    const givenApprovals = opts.approvals === undefined ? undefined : opts.approvals.trim() === "" ? Number.NaN : Number(opts.approvals);
    if (givenApprovals !== undefined && (!Number.isInteger(givenApprovals) || givenApprovals < 0 || givenApprovals > 6)) {
      throw new Error("--approvals must be a whole number from 0 to 6");
    }
    if (realGh(["auth", "status"]).status !== 0) throw new Error("The GitHub CLI isn't installed or logged in. Install it from https://cli.github.com, then run: gh auth login");
    const remote = spawnSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).stdout ?? "";
    const repo = opts.repo ?? githubRepo(remote);
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error("Couldn't tell which GitHub repository to set up. Use --repo owner/name.");

    const { apiUrl, adminKey } = getConfig();
    let environmentKeys = getEnvironmentKeys();
    const fs = client();
    if (opts.createKeys) {
      const project = await resolveProject(fs, opts.project);
      const keys = await ensureServerKeys(fs, await fs.listEnvironments(project.id), "flagops-ci");
      environmentKeys = keys.keys;
      for (const note of keys.notes) console.log(`Note: ${note}`);
      console.log(`Read-only server-side keys in Flagsmith (named "flagops-ci"): ${keys.reused} reused, ${keys.created} created.`);
    } else if (environmentKeys.length === 0) {
      throw new Error("No read-only keys: set FLAGSMITH_ENVIRONMENT_KEYS, or add --create-keys to create them in Flagsmith.");
    }
    if (/\/\/(localhost|127\.|\[::1\])/.test(apiUrl)) {
      console.log(`Note: ${apiUrl} is only reachable from this machine. GitHub's own runners need a public address, or use a self-hosted runner.`);
    }

    // "@bob" and "bob" are the same reviewer; strip "@" once so no lookup or note sees it.
    const reviewers = (opts.reviewer ?? []).map((r) => r.replace(/^@/, ""));
    const me = realGh(["api", "user", "--jq", ".login"]).stdout.trim();
    if (!me) throw new Error("Couldn't read your GitHub login (gh api user). Check gh auth status and try again.");
    if (reviewers.length === 0) console.log("Note: no --reviewer given, so production won't wait for an approval.");
    if (reviewers.length === 1 && reviewers[0].toLowerCase() === me.toLowerCase()) {
      console.log("Note: you're the only reviewer, and self-review is blocked, so you can't approve your own production changes. Production still pauses, and you can release it as admin, since admin bypass stays on. Add a teammate with --reviewer later and run this again to require their approval.");
    }

    // Team unless nobody else can review or write; production admin bypass follows --reviewer only.
    const writers = otherWriters(realGh, repo, me);
    const mode = reviewMode(me, reviewers, givenApprovals, writers);
    for (const note of mode.notes) console.log(`Note: ${note}`);
    const { solo, blockAdminBypass, approvals, teammates } = mode;
    const planNotes: string[] = [];
    const steps = planSetup(realGh, { repo, apiUrl, adminKey, environmentKeys, reviewers, approvals, blockAdminBypass, solo }, planNotes);
    for (const note of planNotes) console.log(`Note: ${note}`);
    console.log(`\nPlan for ${repo}:`);
    for (const step of steps) console.log(`  - ${step.title}`);
    // The local CODEOWNERS only matters when this folder is the repository being set up. GitHub
    // reads it from the top of the repository, not from the current folder.
    if (codeOwnerReview(mode) && githubRepo(remote)?.toLowerCase() === repo.toLowerCase()) {
      const teammate = teammates[0] ?? writers.others[0] ?? "teammate";
      const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || ".";
      const found = findCodeowners((rel) => existsSync(path.join(top, rel)));
      const text = found ? readFileSync(path.join(top, found), "utf8") : "";
      const onlyMe = codeownersOnlyMe(text, me);
      if (found && onlyMe.length > 0) {
        console.log(
          `\nWarning: ${found} names only you (@${me}) as code owner of ${onlyMe.join(", ")}, and code owner review will be on, so nobody else can approve changes to ${onlyMe.length === 1 ? "that path" : "those paths"}. ` +
            `Add a teammate to the CODEOWNERS lines that own them (the last matching line wins; for example /.github/ @${me} @${teammate}) and commit it.`,
        );
      }
    }
    if (!opts.yes) {
      if (!process.stdin.isTTY) throw new Error("Not asking for confirmation without a terminal. Use --yes.");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question("\nMake these changes? (y/n) ");
      rl.close();
      if (answer.trim().toLowerCase() !== "y") {
        console.log("Nothing changed.");
        return;
      }
    }
    console.log("");
    const result = runSetup(steps, (line) => console.log(line));
    if (result.failed) {
      console.error(`\nStopped after ${result.done} of ${steps.length} steps. Fix the cause and run it again; finished steps are safe to repeat.`);
      process.exit(1);
    }
    console.log(
      `\nDone. Still to do by hand: check .github/CODEOWNERS (flagops init writes it; GitHub needs @user or @org/team)` +
        (solo ? "" : `. List your reviewers there too (for example /.github/ @${me || "you"} @${teammates[0] ?? "teammate"}), or nobody can approve your workflow changes`) +
        (blockAdminBypass ? "" : ', turn off "Allow administrators to bypass" on the production environment once a teammate can approve') +
        ", then open a pull request that adds your flags folder.",
    );
  });

program
  .command("check")
  .description("Check the connection to Flagsmith")
  .action(async () => {
    const projects = await client().listProjects();
    console.log(`Connected to ${getConfig().apiUrl}`);
    for (const p of projects) console.log(`  project ${p.id}: ${p.name}`);
  });

program
  .command("pull")
  .description("Export each environment's flags to <dir>/<environment>.yaml")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("-d, --dir <dir>", "folder for the flag files", "flags")
  .option("--prune", "delete flag files whose environment Flagsmith no longer has (renamed or deleted there)")
  .action(async (opts: { project?: string; dir: string; prune?: boolean }) => {
    const fs = client();
    const project = await resolveProject(fs, opts.project);
    const [environments, features] = await Promise.all([
      fs.listEnvironments(project.id),
      fs.listFeatures(project.id),
    ]);

    console.log(`Project ${project.name}: ${features.length} flags, ${environments.length} environments`);
    const source = adminSource(fs, project.id);
    // Overrides can only be written for segment names that pick out one segment.
    const names = await source.segmentNames();
    const segmentCount = new Map(names.map((n) => [n, names.filter((m) => m === n).length]));

    // Read everything before writing anything, so a problem never leaves half the files updated.
    const files: { target: string; file: ReturnType<typeof buildFlagFile> }[] = [];
    for (const env of environments) {
      const target = path.join(opts.dir, fileNameFor(env.name));
      const other = files.find((f) => f.target === target);
      if (other) throw new Error(`Environments "${other.file.environment}" and "${env.name}" would both be written to ${target}. Rename one in Flagsmith.`);
      const live = await source.readLive(env);
      const states = [...live].map(([, l]) => ({ id: l.stateId, feature: l.featureId!, enabled: l.enabled, feature_state_value: l.value, identity: null, feature_segment: null }));
      const overrides = new Map([...live].map(([name, l]) => [name, l.overrides ?? []]));
      // Multivariate flags: every option's weight, 0% included, so pull then plan shows nothing.
      const variants = new Map<string, { variants?: Record<string, number>; problem?: string }>();
      for (const [name, l] of live) {
        if (l.variantProblem) variants.set(name, { problem: l.variantProblem });
        else if (l.variants) variants.set(name, { variants: Object.fromEntries(l.variants.map((v) => [v.key, v.percent])) });
      }
      files.push({ target, file: buildFlagFile(env.name, features, states, overrides, segmentCount, variants) });
    }

    // Flagsmith accepts some names and values that validate rejects (a name with a tab, say).
    // Leave those flags out of every file, and say so, instead of writing files that won't validate.
    const skipped = new Map<string, string>();
    if (features.some((f) => f.name === "__proto__")) skipped.set("__proto__", "a flag can't be named __proto__ in a flag file");
    const noOverrides = new Map<string, string>();
    const noVariants = new Map<string, string>();
    for (const { file } of files) {
      for (const [name, entry] of Object.entries(file.flags)) {
        if (entry.dropSegments) noOverrides.set(name, entry.dropSegments);
        if (entry.dropVariants) noVariants.set(name, entry.dropVariants);
        delete entry.dropSegments;
        delete entry.dropVariants;
      }
    }
    for (const { file } of files) {
      const result = flagFileSchema.safeParse(file);
      for (const issue of result.success ? [] : result.error.issues) {
        const name = issue.path[0] === "flags" && typeof issue.path[1] === "string" ? issue.path[1] : undefined;
        if (name === undefined) throw new Error(`Environment "${file.environment}": ${issue.message}`);
        if (issue.path[2] === "segments") noOverrides.set(name, issue.message);
        else if (issue.path[2] === "variants") noVariants.set(name, issue.message);
        else if (!skipped.has(name)) skipped.set(name, issue.message);
      }
    }
    // Overrides are per environment, but whether FlagOps manages them is per flag: drop the
    // list from every file, or one environment would look like it has none.
    for (const { file } of files) {
      for (const name of skipped.keys()) delete file.flags[name];
      for (const name of noOverrides.keys()) if (file.flags[name]) delete file.flags[name].segments;
      for (const name of noVariants.keys()) if (file.flags[name]) delete file.flags[name].variants;
    }

    // Flag files left from environments renamed or deleted in Flagsmith: apply stops while they
    // are there. Files pull is about to write are replaced anyway, so they don't count.
    const envNames = environments.map((e) => e.name);
    const written = files.map((f) => path.basename(f.target));
    const stale = await findStaleFlagFiles(opts.dir, envNames, written);
    // No environments, or not one flag file that matches: most likely the wrong project. Pruning
    // would delete every flag file, so refuse before deleting or writing anything.
    const mismatch = staleMismatch(project.name, environments.length, stale, (await listFlagFiles(opts.dir)).length);
    if (opts.prune && mismatch) throw new Error(`Not pruning: ${mismatch} Nothing was deleted or written.`);
    // Delete before writing: on a case-insensitive disk "Staging.yaml" and "staging.yaml" are one file.
    if (opts.prune) for (const line of await removeStaleFlagFiles(opts.dir, stale)) console.log(line);

    await mkdir(opts.dir, { recursive: true });
    for (const { target, file } of files) {
      await writeFile(target, toYaml(file), "utf8");
      console.log(`  wrote ${target} (${Object.keys(file.flags).length} flags)`);
    }
    for (const [name, reason] of skipped) {
      console.error(`  skipped ${JSON.stringify(name)}: ${reason}. Rename or fix it in Flagsmith to manage it here.`);
    }
    for (const [name, reason] of noOverrides) {
      console.error(`  ${JSON.stringify(name)}: segment overrides left out (${reason}); the flag's own settings were written, and its overrides stay unmanaged until that is fixed.`);
    }
    for (const [name, reason] of noVariants) {
      console.error(`  ${JSON.stringify(name)}: variant weights left out (${reason}); the flag's own settings were written, and its weights stay unmanaged until that is fixed.`);
    }
    if (!opts.prune && mismatch) {
      console.error(`  ${mismatch} The flag files already in ${opts.dir} were left alone.`);
    } else if (!opts.prune && stale.length > 0) {
      // Check again: writing may have replaced one of them (a name that differs only in case).
      const still = await findStaleFlagFiles(opts.dir, envNames, written);
      for (const line of staleFlagFileWarning(opts.dir, still)) console.error(line);
    }
  });

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

// plan and drift only read flags: with FLAGSMITH_ENVIRONMENT_KEYS set they use those read-only
// server-side keys and never touch the admin key. Everything else needs the admin key.
async function readSource(project?: string): Promise<LiveSource> {
  const keys = getEnvironmentKeys();
  if (keys.length > 0) return keySource(getApiUrl(), keys);
  const fs = client();
  return adminSource(fs, (await resolveProject(fs, project)).id);
}

const NON_PRODUCTION_HELP =
  "comma-separated environments the apply workflow applies without approval; each must have a flag file, and plan warns that every other one waits for a reviewer";

// --non-production for plan and validate: the apply workflow's list, checked against the files.
function nonProductionList(value: string | undefined, files: FlagFile[]): string[] | undefined {
  if (value === undefined) return undefined;
  const list = parseList(value);
  const problem = checkNonProduction(list, files.map((f) => f.environment));
  if (problem) throw new Error(problem);
  return list;
}

program
  .command("validate")
  .description("Check the flag files without connecting to Flagsmith (no API key needed)")
  .option("-d, --dir <dir>", "folder with the flag files", "flags")
  .option("--non-production <names>", NON_PRODUCTION_HELP, onceList)
  .action(async (opts: { dir: string; nonProduction?: string }) => {
    const files = await readFlagFiles(opts.dir);
    nonProductionList(opts.nonProduction, files);
    const flags = new Set(files.flatMap((f) => Object.keys(f.flags))).size;
    console.log(`OK: ${files.length} environment file${files.length === 1 ? "" : "s"}, ${flags} flag${flags === 1 ? "" : "s"} each.`);
  });

interface PlanOptions {
  project?: string;
  dir: string;
  env?: string[];
  skipEnv?: string[];
  format: string;
  out?: string;
  code: string | false; // false when --no-code is given
  nonProduction?: string;
}

program
  .command("plan")
  .description("Show what apply would change, without changing anything")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("-d, --dir <dir>", "folder with the flag files", "flags")
  .option("-e, --env <name>", "only this environment (repeat for more)", collect)
  .option("--skip-env <name>", "leave this environment out (repeat for more)", collect)
  .option("-f, --format <format>", "text or markdown", "text")
  .option("-o, --out <file>", "also write the plan to this file")
  .option("--code <dir>", "folder to search for code that uses changed flags", ".")
  .option("--no-code", "don't search the code")
  .option("--non-production <names>", NON_PRODUCTION_HELP, onceList)
  .action(async (opts: PlanOptions) => {
    if (!["text", "markdown"].includes(opts.format)) throw new Error(`--format must be text or markdown`);
    // Checked against every flag file, before Flagsmith is asked anything.
    const nonProduction = opts.nonProduction === undefined ? undefined : nonProductionList(opts.nonProduction, await readFlagFiles(opts.dir));
    const source = await readSource(opts.project);
    const plans = await buildPlans(source, opts.dir, opts.env, opts.skipEnv);
    const refs = opts.code === false ? undefined : await findReferences(opts.code, changedFlags(plans), [opts.dir]);
    const notes = source.archived
      ? []
      : ["Planned with read-only keys, which can't see whether a flag is archived or an environment uses feature versioning (v2). Apply checks both with the admin key and stops, changing nothing, if needed."];
    const changed = new Set(changedFlags(plans));
    const mv = [...new Set(plans.flatMap((p) => [...p.multivariate].filter((f) => changed.has(f))))].sort();
    if (mv.length > 0) {
      notes.push(multivariateNote(mv));
    }
    const output = opts.format === "markdown" ? formatPlanMarkdown(plans, refs, notes, nonProduction) : formatPlan(plans, refs, { nonProduction });
    console.log(output);
    if (opts.out) await writeFile(opts.out, output, "utf8");
  });

program
  .command("drift")
  .description("Check whether Flagsmith still matches the flag files. Exit code 2 means drift.")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("-d, --dir <dir>", "folder with the flag files", "flags")
  .option("-e, --env <name>", "only this environment (repeat for more)", collect)
  .option("--skip-env <name>", "leave this environment out (repeat for more)", collect)
  .option("-f, --format <format>", "text or markdown", "text")
  .option("-o, --out <file>", "also write the report to this file")
  .action(async (opts: { project?: string; dir: string; env?: string[]; skipEnv?: string[]; format: string; out?: string }) => {
    if (!["text", "markdown"].includes(opts.format)) throw new Error(`--format must be text or markdown`);
    // missingFiles: also report Flagsmith environments with no flag file (whole-project runs only).
    const plans = await buildPlans(await readSource(opts.project), opts.dir, opts.env, opts.skipEnv, true);
    const output = opts.format === "markdown" ? formatDriftMarkdown(plans) : formatDrift(plans);
    console.log(output);
    if (opts.out) await writeFile(opts.out, output, "utf8");
    if (countDrift(plans) > 0) process.exitCode = 2;
  });

program
  .command("stale")
  .description("List flags with the same setting in every environment, unchanged for N days")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("--days <n>", "how long a flag must be unchanged", "30")
  .option("-d, --dir <dir>", "folder with the flag files (left out of the code search)", "flags")
  .option("--code <dir>", "folder to search for code that uses the flags", ".")
  .option("--no-code", "don't search the code")
  .option("-f, --format <format>", "text or markdown", "text")
  .option("-o, --out <file>", "also write the report to this file")
  .action(async (opts: { project?: string; days: string; dir: string; code: string | false; format: string; out?: string }) => {
    if (!["text", "markdown"].includes(opts.format)) throw new Error(`--format must be text or markdown`);
    const days = Number(opts.days);
    if (!Number.isInteger(days) || days < 0) throw new Error("--days must be a whole number, 0 or more");

    const fs = client();
    const project = await resolveProject(fs, opts.project);
    const [environments, features, tags] = await Promise.all([
      fs.listEnvironments(project.id),
      fs.listFeatures(project.id),
      fs.listTags(project.id),
    ]);
    const statesByEnv = new Map<string, FeatureState[]>();
    // A flag whose default is the same everywhere can still matter to some users.
    const overrides = new Map<number, string>();
    for (const env of environments) {
      statesByEnv.set(env.name, await fs.listEnvironmentStates(env.api_key));
      for (const o of await fs.listNonDefaultStates(env.id)) {
        if (!overrides.has(o.feature)) overrides.set(o.feature, `${o.identity !== null ? "identity" : "segment"} override in ${env.name}`);
      }
    }

    const stale = findStaleFlags(features, statesByEnv, tags, days, new Date(), overrides);
    const refs = opts.code === false ? undefined : await findReferences(opts.code, stale.filter((s) => !s.keptBecause).map((s) => s.name), [opts.dir]);
    const output = opts.format === "markdown" ? formatStaleMarkdown(stale, days, refs) : formatStale(stale, days, refs);
    console.log(output);
    if (opts.out) await writeFile(opts.out, output, "utf8");
  });

program
  .command("apply")
  .description("Make Flagsmith match the YAML files (never deletes flags)")
  .option("-p, --project <id-or-name>", "Flagsmith project")
  .option("-d, --dir <dir>", "folder with the flag files", "flags")
  .option("-e, --env <name>", "only this environment (repeat for more)", collect)
  .option("--skip-env <name>", "leave this environment out (repeat for more)", collect)
  .option("-y, --yes", "don't ask for confirmation (for CI)")
  .option("--no-production", "refuse to apply any environment that looks like production (for the job that has no approval step)")
  .action(async (opts: { project?: string; dir: string; env?: string[]; skipEnv?: string[]; yes?: boolean; production: boolean }) => {
    const fs = client();
    const project = await resolveProject(fs, opts.project);
    const plans = await buildPlans(adminSource(fs, project.id), opts.dir, opts.env, opts.skipEnv);
    // A job without an approval step must never reach production, even one added later under a
    // new name ("Production EU").
    if (!opts.production) {
      const decision = productionRefusal(plans);
      if (!decision.ok) throw new Error(decision.message);
    }
    const missingEnvs = missingEnvironments(plans);
    if (missingEnvs.length > 0) {
      throw new Error(`Flagsmith has no environment named ${missingEnvs.join(", ")}. Nothing changed. Rename the flag file's environment, or the environment in Flagsmith.`);
    }
    const conflicts = archiveConflicts(plans);
    if (conflicts.length > 0) {
      // Show the plan without its "N changes to apply" line: none will be.
      console.log(formatPlan(plans).replace(/\n\n[^\n]*$/, ""));
      throw new Error(`\nApply stopped; nothing changed:\n${conflicts.join("\n")}`);
    }
    console.log(formatPlan(plans));
    if (countActions(plans) === 0) {
      const skipped = segmentProblems(plans);
      if (skipped.length > 0) throw new Error(`Skipped, fix and run again:\n${skipped.map((s) => `  ${s}`).join("\n")}`);
      return;
    }

    if (!opts.yes) {
      if (!process.stdin.isTTY) throw new Error("Not asking for confirmation without a terminal. Use --yes.");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question("\nApply these changes? (y/n) ");
      rl.close();
      if (answer.trim().toLowerCase() !== "y") {
        console.log("Nothing changed.");
        return;
      }
    }

    const result = await applyPlans(fs, project.id, plans);
    console.log("");
    for (const line of result.applied) console.log(`  done   ${line}`);
    if (result.failed) {
      console.error(`  FAILED ${result.failed.what}\n         ${result.failed.error}`);
      console.error(`\nStopped after ${result.applied.length} change(s). Run "flagops plan" to see what is left.`);
      process.exit(1);
    }
    console.log(`\nApplied ${result.applied.length} change(s).`);
    if (result.skipped) {
      console.error(`\nSkipped, fix and run again:\n${result.skipped.map((s) => `  ${s}`).join("\n")}`);
      process.exit(1);
    }
  });

program.parseAsync().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
