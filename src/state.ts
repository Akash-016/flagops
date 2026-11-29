// Load both sides of the comparison: the YAML files and live Flagsmith.

import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { parseFlagFile, type FlagFile } from "./flagfile.js";
import { fromTyped, readEnvironmentDocument, type Environment, type EnvironmentDocument, type Feature, type FlagsmithClient, type FlagValue } from "./flagsmith.js";
import { diffEnvironment, sortByEnvironment, variantIssues, type EnvironmentPlan, type LiveFlag, type LiveFlags, type LiveOverride } from "./diff.js";
import { checkSameFlags, type NamedFlagFile } from "./validate.js";

// Reads every flag file and runs all offline checks: schema, one file per environment,
// and the same flags in every file. Throws with every problem found.
export async function readFlagFiles(dir: string): Promise<FlagFile[]> {
  const named = await readNamedFlagFiles(dir);
  const problems = checkSameFlags(named);
  if (problems.length > 0) {
    throw new Error(`Flag files don't agree:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return named.map((n) => n.file);
}

export interface StaleFlagFile {
  name: string; // file name in the folder
  environment: string; // the environment it names
}

// The flag files in dir with the environment each names. Only regular .yaml/.yml files that
// parse as flag files count: symbolic links, folders and anything else are never read or listed.
// A missing folder has none.
export async function listFlagFiles(dir: string): Promise<StaleFlagFile[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/i.test(n)).sort();
  } catch {
    return [];
  }
  const found: StaleFlagFile[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      if (!(await lstat(full)).isFile()) continue;
      const file = parseFlagFile(await readFile(full, "utf8"), name);
      found.push({ name, environment: file.environment });
    } catch {
      // Not a flag file (or gone): not ours to touch.
    }
  }
  return found;
}

// Flag files in dir whose environment Flagsmith doesn't have (renamed or deleted there), for
// pull. keep: file names pull is about to write, which get replaced anyway.
export async function findStaleFlagFiles(dir: string, environments: string[], keep: string[] = []): Promise<StaleFlagFile[]> {
  const known = new Set(environments.map((e) => e.toLowerCase()));
  return (await listFlagFiles(dir)).filter((f) => !keep.includes(f.name) && !known.has(f.environment.toLowerCase()));
}

// Why pull must not treat the stale files as stale: Flagsmith lists no environments, or none of
// the flag files matches this project. Both usually mean the wrong project (or an empty one), and
// pruning would delete every flag file. Empty when the stale list looks like real renames.
export function staleMismatch(project: string, environmentCount: number, stale: StaleFlagFile[], flagFileCount: number): string {
  if (stale.length === 0) return "";
  if (environmentCount === 0) {
    return `Flagsmith lists no environments for project ${JSON.stringify(project)}, so none of the flag files match it. Check --project.`;
  }
  if (stale.length >= flagFileCount) {
    return `None of the flag files match an environment of project ${JSON.stringify(project)} (it has a different set of environments). Check --project. If you renamed every environment, delete the old files by hand.`;
  }
  return "";
}

// pull --prune: deletes the stale files and says which.
export async function removeStaleFlagFiles(dir: string, stale: StaleFlagFile[]): Promise<string[]> {
  const lines: string[] = [];
  for (const s of stale) {
    await unlink(path.join(dir, s.name));
    lines.push(`  removed ${path.join(dir, s.name)} (environment ${JSON.stringify(s.environment)} isn't in Flagsmith)`);
  }
  return lines;
}

// pull without --prune: names each stale file and how to remove it.
export function staleFlagFileWarning(dir: string, stale: StaleFlagFile[]): string[] {
  if (stale.length === 0) return [];
  return [
    ...stale.map((s) => `  stale ${path.join(dir, s.name)}: environment ${JSON.stringify(s.environment)} isn't in Flagsmith (renamed or deleted?), so apply stops while this file is there.`),
    `  Run flagops pull --prune to delete ${stale.length === 1 ? "it" : "them"}, or rename the environment back in Flagsmith.`,
  ];
}

async function readNamedFlagFiles(dir: string): Promise<NamedFlagFile[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/i.test(n)).sort();
  } catch {
    throw new Error(`Folder "${dir}" not found. Run "flagops pull" first.`);
  }
  if (names.length === 0) throw new Error(`No .yaml files in "${dir}". Run "flagops pull" first.`);

  const files: NamedFlagFile[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    if ((await lstat(path.join(dir, name))).isSymbolicLink()) {
      throw new Error(`${name} is a symbolic link. Flag files must be regular files in "${dir}".`);
    }
    const file = parseFlagFile(await readFile(path.join(dir, name), "utf8"), name);
    const key = file.environment.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`${name} and ${seen.get(key)} both describe environment "${file.environment}".`);
    }
    seen.set(key, name);
    files.push({ source: name, file });
  }
  return files;
}

// Where live flags come from: the Admin API (admin key), or environment documents
// (read-only server-side keys, one per environment).
export interface LiveSource {
  listEnvironments(): Promise<Environment[]>;
  readLive(env: Environment): Promise<LiveFlags>;
  // Ends the error when a flag file names an environment this source doesn't have.
  missing: string;
  // Names of archived flags. Only the Admin API reports them; environment documents
  // include archived flags like any other.
  archived?(): Promise<string[]>;
  // Names of the project's segments, one entry per segment (names can repeat in Flagsmith).
  segmentNames(): Promise<string[]>;
}

const byPriority = (a: { priority: number }, b: { priority: number }) => a.priority - b.priority;

// A multivariate flag's options as YAML names them: by value, as text. If two options read
// the same (5 and "5"), or one has no value, YAML can't name them, so the reason is kept
// instead and FlagOps leaves the weights alone.
export function readVariants(options: { optionId: number; value: FlagValue; percent: number; id?: number }[]): Pick<LiveFlag, "variants" | "variantProblem"> {
  const sorted = [...options].sort((a, b) => a.optionId - b.optionId);
  const seen = new Set<string>();
  for (const o of sorted) {
    if (o.value === null) return { variantProblem: "an option has no value, so YAML can't name it" };
    const key = String(o.value);
    if (key === "__proto__") return { variantProblem: 'an option is named "__proto__"' };
    if (seen.has(key)) return { variantProblem: `two options read as ${JSON.stringify(key)}` };
    seen.add(key);
  }
  return { variants: sorted.map((o) => ({ optionId: o.optionId, key: String(o.value), percent: o.percent, ...(o.id === undefined ? {} : { id: o.id }) })) };
}

export function adminSource(fs: FlagsmithClient, projectId: number): LiveSource {
  let features: Promise<Feature[]> | undefined;
  return {
    listEnvironments: () => fs.listEnvironments(projectId),
    async readLive(env) {
      features ??= fs.listFeatures(projectId);
      // Archived flags too: Flagsmith still serves them, and environment documents include them.
      const nameById = new Map((await features).map((f) => [f.id, f.name]));
      const mv = new Set((await features).filter((f) => f.type === "MULTIVARIATE").map((f) => f.id));
      const options = new Map((await features).map((f) => [f.id, f.multivariate_options ?? []]));
      const live: LiveFlags = new Map();
      for (const s of await fs.listEnvironmentStates(env.api_key)) {
        const name = nameById.get(s.feature);
        if (!name) continue;
        const flag: LiveFlag = { enabled: s.enabled, value: s.feature_state_value ?? null, stateId: s.id, featureId: s.feature, overrides: [], multivariate: mv.has(s.feature) };
        // Every option of the flag. One with no weight record here gets 0%.
        const opts = options.get(s.feature) ?? [];
        if (flag.multivariate || opts.length > 0) {
          Object.assign(flag, readVariants(opts.map((o) => {
            const w = s.multivariate_feature_state_values?.find((v) => v.multivariate_feature_option === o.id);
            return { optionId: o.id, value: fromTyped(o), percent: w?.percentage_allocation ?? 0, id: w?.id };
          })));
        }
        live.set(name, flag);
      }
      // Segment overrides: states from one call, then segment names and priorities per flag
      // that has any (Flagsmith only lists those per flag).
      const overrides = await fs.listOverrideStates(env.id);
      for (const featureId of new Set(overrides.map((o) => o.feature))) {
        const flag = live.get(nameById.get(featureId) ?? "");
        if (!flag) continue;
        const list = [];
        for (const fseg of await fs.listFeatureSegments(env.id, featureId)) {
          const state = overrides.find((o) => o.feature === featureId && o.feature_segment === fseg.id);
          if (!state) continue;
          list.push({ segment: fseg.segment_name, enabled: state.enabled, value: fromTyped(state.feature_state_value), stateId: state.id, featureSegmentId: fseg.id, priority: fseg.priority });
        }
        flag.overrides = list.sort(byPriority).map(({ priority: _, ...o }) => o);
      }
      return live;
    },
    missing: "Flagsmith only has",
    async archived() {
      features ??= fs.listFeatures(projectId);
      return (await features).filter((f) => f.is_archived).map((f) => f.name);
    },
    segmentNames: async () => (await fs.listSegments(projectId)).map((s) => s.name),
  };
}

export function liveFromDocument(doc: EnvironmentDocument): LiveFlags {
  const live: LiveFlags = new Map();
  for (const s of doc.feature_states) {
    if (s.feature_segment) continue; // segment override, not the environment default
    const flag: LiveFlag = {
      enabled: s.enabled,
      value: s.feature_state_value ?? null,
      stateId: s.django_id,
      featureId: s.feature.id,
      overrides: [],
      multivariate: s.feature.type === "MULTIVARIATE",
    };
    // The document lists only options with a weight record in this environment.
    const weights = s.multivariate_feature_state_values ?? [];
    if (flag.multivariate || weights.length > 0) {
      Object.assign(flag, readVariants(weights.map((w) => ({ optionId: w.multivariate_feature_option.id, value: w.multivariate_feature_option.value, percent: w.percentage_allocation, id: w.id }))));
      flag.variantsPartial = true;
    }
    live.set(s.feature.name, flag);
  }
  // Segment overrides sit under each segment, with their priority.
  const found = new Map<string, (LiveOverride & { priority: number })[]>();
  for (const seg of doc.project.segments ?? []) {
    for (const s of seg.feature_states) {
      const list = found.get(s.feature.name) ?? [];
      list.push({ segment: seg.name, enabled: s.enabled, value: s.feature_state_value ?? null, stateId: s.django_id, featureSegmentId: 0, priority: s.feature_segment?.priority ?? 0 });
      found.set(s.feature.name, list);
    }
  }
  for (const [name, list] of found) {
    const flag = live.get(name);
    if (flag) flag.overrides = list.sort(byPriority).map(({ priority: _, ...o }) => o);
  }
  return live;
}

export async function keySource(apiUrl: string, keys: string[]): Promise<LiveSource> {
  // One at a time: a small Flagsmith building several large documents at once times out.
  const docs: EnvironmentDocument[] = [];
  for (const k of keys) docs.push(await readEnvironmentDocument(apiUrl, k));
  const projects = new Set(docs.map((d) => d.project.id));
  if (projects.size > 1) {
    throw new Error(`The environment keys belong to different projects: ${[...new Set(docs.map((d) => d.project.name))].join(", ")}`);
  }
  const envs = docs.map((d) => ({ id: d.id, name: d.name, api_key: d.api_key, project: d.project.id }));
  return {
    listEnvironments: async () => envs,
    readLive: async (env) => liveFromDocument(docs.find((d) => d.id === env.id)!),
    missing: "the environment keys only cover",
    segmentNames: async () => (docs[0]?.project.segments ?? []).map((s) => s.name),
  };
}

export interface PlannedEnvironment extends EnvironmentPlan {
  env: Environment;
  featureIds: Map<string, number>; // flags in Flagsmith -> feature id, for apply
  segmentOrder: Map<string, string[]>; // flags with "segments" in YAML -> segment names in order
  multivariate: Set<string>; // multivariate flags without "variants" in YAML: FlagOps leaves their weights alone
}

// Build the plan for every YAML file. Fails if a file names an environment the source doesn't have.
// onlyEnvs: if given, only these environments (by name, any case) are planned.
// skipEnvs: environments left out, e.g. Production for the job that applies everything else.
// missingFiles: also report each environment the source lists that no flag file describes
// (drift does this). Not with onlyEnvs. skipEnvs may then also name a Flagsmith environment with
// no flag file, which leaves it unmanaged on purpose; the others are still checked. With read-only
// keys the source only lists the environments it has keys for, so only those are checked.
export async function buildPlans(
  source: LiveSource,
  dir: string,
  onlyEnvs?: string[],
  skipEnvs?: string[],
  missingFiles = false,
): Promise<PlannedEnvironment[]> {
  const [allFiles, environments] = await Promise.all([readFlagFiles(dir), source.listEnvironments()]);

  let files = allFiles;
  if (onlyEnvs && onlyEnvs.length > 0) {
    const wanted = onlyEnvs.map((e) => e.toLowerCase());
    files = allFiles.filter((f) => wanted.includes(f.environment.toLowerCase()));
    const missing = wanted.filter((w) => !files.some((f) => f.environment.toLowerCase() === w));
    if (missing.length > 0) throw new Error(`No flag file for environment(s): ${missing.join(", ")}`);
  }
  if (skipEnvs && skipEnvs.length > 0) {
    const skip = skipEnvs.map((e) => e.toLowerCase());
    const unknown = skip.filter(
      (w) => !allFiles.some((f) => f.environment.toLowerCase() === w) && !(missingFiles && environments.some((e) => e.name.toLowerCase() === w)),
    );
    if (unknown.length > 0) {
      throw new Error(`No flag file${missingFiles ? " or Flagsmith environment" : ""} for environment(s) to skip: ${unknown.join(", ")}`);
    }
    files = files.filter((f) => !skip.includes(f.environment.toLowerCase()));
  }

  // Only the Admin API can tell archived flags apart; with it, a flag archived on one side
  // only is reported (drift) and blocks apply. Read-only keys compare archived flags' settings.
  const archivedNames = await source.archived?.();
  const archived = archivedNames && new Set(archivedNames.map((n) => n.toLowerCase()));

  // Overrides name segments, which live in Flagsmith. A name that matches no segment (renamed or
  // deleted in the dashboard) or several is reported per flag; it doesn't stop the whole run.
  const used = new Set(files.flatMap((f) => Object.values(f.flags).flatMap((e) => (e.segments ?? []).map((o) => o.segment))));
  let segmentCount: Map<string, number> | undefined;
  if (used.size > 0) {
    const names = await source.segmentNames();
    segmentCount = new Map([...used].map((name) => [name, names.filter((n) => n === name).length]));
  }

  const plans: PlannedEnvironment[] = [];
  const variantNames: string[] = [];
  for (const file of files) {
    const matches = environments.filter((e) => e.name.toLowerCase() === file.environment.toLowerCase());
    if (matches.length > 1) {
      throw new Error(
        `Flagsmith has ${matches.length} environments named "${file.environment}" (${matches.map((e) => `"${e.name}"`).join(", ")}, ignoring case), so the flag file for ${file.environment} could mean either. Rename one in Flagsmith.`,
      );
    }
    const env = matches[0];
    if (!env) {
      // Report it as drift for this environment and go on with the others.
      plans.push({
        environment: file.environment,
        changes: [{ kind: "environment", flag: "", known: environments.map((e) => e.name) }],
        env: { id: -1, name: file.environment, api_key: "", project: 0 },
        featureIds: new Map(),
        segmentOrder: new Map(),
        multivariate: new Set(),
      });
      continue;
    }
    const live = await source.readLive(env);
    const issues = variantIssues(file, live);
    const planned = diffEnvironment(file, live, archived, segmentCount);
    // Drift reports options renamed or deleted in the dashboard as drift, with everything else.
    // Plan and apply stop on them.
    if (missingFiles) planned.changes.push(...issues.map((i) => ({ kind: "badvariants" as const, flag: i.flag, message: i.message })));
    else variantNames.push(...issues.map((i) => i.message));
    plans.push({
      ...planned,
      env,
      multivariate: new Set([...live].filter(([name, l]) => l.multivariate && !(Object.hasOwn(file.flags, name) && file.flags[name].variants)).map(([name]) => name)),
      featureIds: new Map([...live].flatMap(([name, l]) => (l.featureId === undefined ? [] : [[name, l.featureId] as [string, number]]))),
      segmentOrder: new Map(Object.entries(file.flags).flatMap(([name, e]) => (e.segments ? [[name, e.segments.map((o) => o.segment)] as [string, string[]]] : []))),
    });
  }

  if (missingFiles && (onlyEnvs?.length ?? 0) === 0) {
    const skip = (skipEnvs ?? []).map((e) => e.toLowerCase());
    for (const env of environments) {
      if (allFiles.some((f) => f.environment.toLowerCase() === env.name.toLowerCase())) continue;
      if (skip.includes(env.name.toLowerCase())) continue;
      plans.push({ environment: env.name, changes: [{ kind: "nofile", flag: "" }], env, featureIds: new Map(), segmentOrder: new Map(), multivariate: new Set() });
    }
  }

  // Flagsmith rejects a new flag whose name matches an existing one in any case, archived or
  // not. Stop here, before apply changes anything, with a message that says what to do.
  // Same for variants naming options Flagsmith doesn't have: FlagOps can't create them.
  const problems: string[] = [...variantNames];
  for (const p of plans) {
    const liveNames = new Map(
      p.changes.filter((c) => c.kind === "untracked").map((c) => [c.flag.toLowerCase(), c.flag]),
    );
    for (const c of p.changes) {
      const other = c.kind === "create" ? liveNames.get(c.flag.toLowerCase()) : undefined;
      if (other) problems.push(`"${c.flag}" differs only in case from "${other}" in Flagsmith. Use the same spelling.`);
    }
  }
  if (problems.length > 0) throw new Error([...new Set(problems)].join("\n"));

  return sortByEnvironment(plans);
}
