// Compare what the YAML files want with what Flagsmith has now.

import { isArchived, nameProblem, roundPercent, type FlagEntry, type FlagFile } from "./flagfile.js";
import type { FlagValue } from "./flagsmith.js";
import { formatReferences, type Reference } from "./references.js";

export interface FlagSetting {
  enabled: boolean;
  value: FlagValue;
}

// What Flagsmith has now for one environment: flag name -> setting + the ids we need to change it.
// Archived flags are included: Flagsmith still serves them to SDKs.
export interface LiveOverride extends FlagSetting {
  segment: string;
  stateId: number;
  featureSegmentId: number;
}
// One option of a multivariate flag and its weight in this environment. key is the option's
// value as YAML names it; id is the weight's own record, if Flagsmith has one here.
export interface LiveVariant {
  optionId: number;
  key: string;
  percent: number;
  id?: number;
}
export type LiveFlag = FlagSetting & {
  stateId: number;
  featureId?: number;
  overrides?: LiveOverride[];
  multivariate?: boolean;
  // Every option of a multivariate flag. Left out, with variantProblem set, when YAML can't
  // name the options (two read as the same text, say).
  variants?: LiveVariant[];
  variantProblem?: string;
  // Environment documents list only options with a weight record here, so an option YAML
  // names may exist with no record (0%). Only the Admin API lists every option.
  variantsPartial?: boolean;
};
export type LiveFlags = Map<string, LiveFlag>;

export type Change =
  | { kind: "update"; flag: string; before: FlagSetting; after: FlagSetting; stateId: number }
  | { kind: "create"; flag: string; after: FlagSetting }
  | { kind: "untracked"; flag: string; before: FlagSetting }
  // Marked archived in YAML but missing from Flagsmith. Apply can't create an archived flag,
  // so this is only reported.
  | { kind: "archived"; flag: string; before: null; after: FlagSetting }
  // Archived on one side only. Only the Admin API can see this. Apply stops until they agree.
  | { kind: "status"; flag: string; archivedInGit: boolean }
  // A segment override to add (before null), change, or remove (after null).
  | { kind: "override"; flag: string; segment: string; before: FlagSetting | null; after: FlagSetting | null; live?: LiveOverride }
  // A multivariate flag's variant weights (option value -> percent, every option).
  | { kind: "variants"; flag: string; before: Record<string, number>; after: Record<string, number>; stateId: number; live: LiveVariant[]; unseen?: string[] }
  // drift only: YAML variants that no longer match Flagsmith's options (renamed in the dashboard)
  | { kind: "badvariants"; flag: string; message: string }
  // The order of a flag's segment overrides (first match wins).
  | { kind: "order"; flag: string; before: string[]; after: string[] }
  // YAML gives the flag an override for a segment name that matches no segment in Flagsmith
  // (renamed or deleted in the dashboard), or several. Apply skips this flag's overrides here.
  | { kind: "segment"; flag: string; segment: string; found: number }
  // The flag file names an environment Flagsmith doesn't have (renamed or deleted there).
  // flag is "" so it sorts first; apply stops before changing anything while this is so.
  | { kind: "environment"; flag: ""; known: string[] }
  // Flagsmith has this environment but no flag file describes it (added or renamed there).
  // Only drift reports it, and only when it looks at the whole project.
  | { kind: "nofile"; flag: "" };

export interface EnvironmentPlan {
  environment: string;
  changes: Change[];
}

const differ = (a: FlagSetting, b: FlagSetting) => a.enabled !== b.enabled || a.value !== b.value;
const settingOf = (s: FlagSetting): FlagSetting => ({ enabled: s.enabled, value: s.value });

// Segment overrides of one flag, for a flag whose YAML lists "segments".
// segmentCount: how many segments in Flagsmith have each name YAML uses.
function diffOverrides(flag: string, entry: FlagEntry, current: LiveFlag | undefined, segmentCount?: Map<string, number>): Change[] {
  const wanted = entry.segments ?? [];
  const live = current?.overrides ?? [];
  // A name that doesn't pick out one segment: report it, and leave this flag's overrides
  // alone until it's fixed, since the rest of the comparison would be guesswork.
  const unclear = wanted.filter((w) => segmentCount && segmentCount.get(w.segment) !== 1);
  if (unclear.length > 0) {
    return unclear.map((w) => ({ kind: "segment", flag, segment: w.segment, found: segmentCount?.get(w.segment) ?? 0 }));
  }
  const changes: Change[] = [];
  for (const w of wanted) {
    const l = live.find((o) => o.segment === w.segment);
    if (!l) changes.push({ kind: "override", flag, segment: w.segment, before: null, after: settingOf(w) });
    else if (differ(l, w)) changes.push({ kind: "override", flag, segment: w.segment, before: settingOf(l), after: settingOf(w), live: l });
  }
  for (const l of live) {
    if (!wanted.some((w) => w.segment === l.segment)) {
      changes.push({ kind: "override", flag, segment: l.segment, before: settingOf(l), after: null, live: l });
    }
  }
  // Order only matters among overrides that exist on both sides; new ones go where YAML says.
  const both = wanted.map((w) => w.segment).filter((s) => live.some((l) => l.segment === s));
  const liveBoth = live.map((l) => l.segment).filter((s) => both.includes(s));
  if (both.join("\n") !== liveBoth.join("\n")) {
    changes.push({ kind: "order", flag, before: live.map((l) => l.segment), after: wanted.map((w) => w.segment) });
  }
  return changes;
}

// Variant weights of one flag, for a flag whose YAML lists "variants". Every option is
// compared: one YAML leaves out is wanted at 0%. Names that match no option are reported
// by variantProblems, which stops the plan, so they produce no change here. From an
// environment document, a name it doesn't list counts as an option at 0%.
function diffVariants(flag: string, wanted: Record<string, number>, current: LiveFlag): Change[] {
  const live = current.variants ?? [];
  const unseen = Object.keys(wanted).filter((k) => !live.some((v) => v.key === k));
  if (unseen.length > 0 && !current.variantsPartial) return [];
  const keys = [...live.map((v) => v.key), ...unseen];
  const before = Object.fromEntries(keys.map((k) => [k, live.find((v) => v.key === k)?.percent ?? 0]));
  const after = Object.fromEntries(keys.map((k) => [k, Object.hasOwn(wanted, k) ? wanted[k] : 0]));
  if (keys.every((k) => before[k] === after[k])) return [];
  return [{ kind: "variants", flag, before, after, stateId: current.stateId, live, ...(unseen.length > 0 ? { unseen } : {}) }];
}

// YAML variants that can't be matched to Flagsmith's options. FlagOps doesn't create or delete
// options (they belong to the whole project), so these stop plan, drift and apply.
export function variantProblems(wanted: FlagFile, live: LiveFlags): string[] {
  return variantIssues(wanted, live).map((i) => i.message);
}

export function variantIssues(wanted: FlagFile, live: LiveFlags): { flag: string; message: string }[] {
  const problems: { flag: string; message: string }[] = [];
  const push = (flag: string, message: string) => problems.push({ flag, message });
  const where = (flag: string) => `"${flag}" in ${wanted.environment}`;
  for (const [flag, entry] of Object.entries(wanted.flags)) {
    if (!entry.variants) continue;
    const names = Object.keys(entry.variants);
    const current = live.get(flag);
    if (current?.variantProblem) {
      push(flag, `${where(flag)}: FlagOps can't manage its variant weights: ${current.variantProblem}. Remove "variants" from it in every flag file, or fix the options in Flagsmith.`);
      continue;
    }
    if (names.length === 0) continue; // no weights wanted: fine for any flag
    if (!current) {
      push(flag, `${where(flag)}: lists variants, but the flag isn't in Flagsmith and FlagOps can't create its options. Create the flag and its options in Flagsmith, or remove "variants".`);
      continue;
    }
    const options = current.variants ?? [];
    const unknown = names.filter((n) => !options.some((o) => o.key === n));
    // An environment document can't tell an option with no weight record from no option;
    // apply checks with the admin key.
    if (unknown.length === 0 || current.variantsPartial) continue;
    const has = options.length === 0 ? "it has no options (not multivariate)" : `it has: ${options.map((o) => JSON.stringify(o.key)).join(", ")}`;
    push(
      flag,
      `${where(flag)}: no option ${unknown.map((n) => JSON.stringify(n)).join(", ")} in Flagsmith (${has}). FlagOps doesn't create options; add them in Flagsmith or fix the names in YAML.`,
    );
  }
  return problems;
}

// archivedLive: lowercase names of flags archived in Flagsmith, when the source can tell.
export function diffEnvironment(
  wanted: FlagFile,
  live: LiveFlags,
  archivedLive?: Set<string>,
  segmentCount?: Map<string, number>,
): EnvironmentPlan {
  const changes: Change[] = [];

  for (const [flag, entry] of Object.entries(wanted.flags)) {
    const after = { enabled: entry.enabled, value: entry.value };
    const current = live.get(flag);
    const before = current ? { enabled: current.enabled, value: current.value } : null;
    if (current && archivedLive && isArchived(entry) !== archivedLive.has(flag.toLowerCase())) {
      changes.push({ kind: "status", flag, archivedInGit: isArchived(entry) });
      continue; // settle which flags are live first
    } else if (!current || !before) {
      // Flagsmith still serves archived flags, so apply keeps their settings in step like any
      // other's. It can't create one, though: that would make a live flag.
      changes.push(isArchived(entry) ? { kind: "archived", flag, before: null, after } : { kind: "create", flag, after });
    } else if (differ(before, after)) {
      changes.push({ kind: "update", flag, before, after, stateId: current.stateId });
    }
    // No "variants" key: the weights are left as they are in Flagsmith.
    if (entry.variants && current) changes.push(...diffVariants(flag, entry.variants, current));
    // No "segments" key: the flag's overrides are left alone, as before FlagOps managed them.
    // An archived flag missing from Flagsmith can't be created, so neither can its overrides.
    if (entry.segments && (current || !isArchived(entry))) changes.push(...diffOverrides(flag, entry, current, segmentCount));
  }

  for (const [flag, current] of live) {
    // Names a flag file can't hold (pull skips them and says why) can't be managed or fixed in Git.
    if (!Object.hasOwn(wanted.flags, flag) && !nameProblem(flag)) {
      changes.push({ kind: "untracked", flag, before: { enabled: current.enabled, value: current.value } });
    }
  }

  changes.sort((a, b) => a.flag.localeCompare(b.flag)); // stable: a flag's own changes keep their order
  return { environment: wanted.environment, changes };
}

export const isAction = (c: Change) =>
  c.kind === "update" || c.kind === "create" || c.kind === "override" || c.kind === "order" || c.kind === "variants";

// Changes that apply would actually make (the other kinds are only reported).
export function countActions(plans: EnvironmentPlan[]): number {
  return plans.reduce((n, p) => n + p.changes.filter(isAction).length, 0);
}

// Overrides apply skips because their segment name is missing or not unique in Flagsmith.
export function segmentProblems(plans: EnvironmentPlan[]): string[] {
  const seen = new Set<string>();
  for (const p of plans) {
    for (const c of p.changes) {
      if (c.kind !== "segment") continue;
      seen.add(
        c.found === 0
          ? `"${c.flag}" in ${p.environment}: segment "${c.segment}" isn't in Flagsmith (renamed or deleted?). Its overrides were left alone. Fix the name in YAML or recreate the segment.`
          : `"${c.flag}" in ${p.environment}: ${c.found} segments are named "${c.segment}". Its overrides were left alone. Rename the segments so each name is unique.`,
      );
    }
  }
  return [...seen];
}

// Flag files whose environment Flagsmith doesn't have: apply must not run until that's fixed.
export function missingEnvironments(plans: EnvironmentPlan[]): string[] {
  return plans.filter((p) => p.changes.some((c) => c.kind === "environment")).map((p) => p.environment);
}

// Flags archived on one side only: apply must not run until YAML and Flagsmith agree.
export function archiveConflicts(plans: EnvironmentPlan[]): string[] {
  const seen = new Map<string, string>();
  for (const p of plans) {
    for (const c of p.changes) {
      if (c.kind !== "status" || seen.has(c.flag)) continue;
      seen.set(
        c.flag,
        c.archivedInGit
          ? `"${c.flag}" is marked archived in YAML but isn't archived in Flagsmith. Archive it there, or remove "archived: true" from it in every flag file.`
          : `"${c.flag}" is archived in Flagsmith. Add "archived: true" to it in every flag file (flagops pull writes this), or unarchive it.`,
      );
    }
  }
  return [...seen.values()];
}

const changesLabel = (n: number) => `${n} change${n === 1 ? "" : "s"}`;

// Order environments the way changes flow: development first, then staging, production last.
// A word that starts with "prod", "prd" or "live" counts as production ("Production", "prod-eu",
// "Prod2", "ProdEU", "prd01", "Produktion", "Producción", "Live2", "LiveEU"), and so does "golive". Not "Product
// Sandbox", and not when "non" or "pre" comes first ("Non-Prod", "Preprod", "Pre Production"),
// which rank with staging. Accents and full-width letters are folded first. This is the safety
// net for the job without approval, so it errs towards "production".
const prodWord = (w: string) =>
  ((w.startsWith("prod") && !(w.startsWith("product") && !w.startsWith("production"))) || /^prd/.test(w) || w.startsWith("live") || w === "golive");
function environmentRank(name: string): number {
  const folded = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const words = folded.split(/[^a-z0-9]+/).filter(Boolean);
  const negated = (i: number) => i > 0 && ["non", "pre"].includes(words[i - 1]);
  const inner = (w: string) => /^(non|pre)(prod|prd|live)/.test(w);
  if (words.some((w, i) => prodWord(w) && !negated(i))) return 2;
  if (words.some((w, i) => (prodWord(w) && negated(i)) || inner(w))) return 1;
  if (/stag|qa|test|uat/.test(words.join(" "))) return 1;
  return 0;
}

// Production-like names ("Production", "prod-eu", "live") get the warning and the reviewer note.
export const isProduction = (name: string) => environmentRank(name) === 2;

// Whether apply waits for a reviewer before changing this environment. Given the non-production
// list (the apply workflow applies those without approval and every other one after approval),
// the list decides. Without it, the name does.
export const waitsForApproval = (name: string, nonProduction?: string[]) =>
  nonProduction ? !nonProduction.some((n) => n.toLowerCase() === name.toLowerCase()) : isProduction(name);

// For reading: production first, then staging, then development, each group alphabetical.
// A comment cut at GitHub's size limit then loses the least important rows.
function productionFirst<T extends { environment: string }>(plans: T[]): T[] {
  return [...plans].sort(
    (a, b) => environmentRank(b.environment) - environmentRank(a.environment) || a.environment.localeCompare(b.environment),
  );
}

export function sortByEnvironment<T extends { environment: string }>(plans: T[]): T[] {
  return [...plans].sort(
    (a, b) => environmentRank(a.environment) - environmentRank(b.environment) || a.environment.localeCompare(b.environment),
  );
}

// Long text is shortened for reading (plan, drift, comments); comparisons use the full value.
const SHOW_MAX = 120;
const show = (v: FlagValue) => {
  if (v === null) return "null";
  if (typeof v === "string" && [...v].length > SHOW_MAX) {
    const chars = [...v];
    return `${JSON.stringify(chars.slice(0, SHOW_MAX).join(""))}... (${chars.length} characters)`;
  }
  return JSON.stringify(v);
};

// Terminal and log output. Flag and environment names come from Flagsmith, where a name can
// hold a newline; in a GitHub Actions log, a line starting with "::" is a workflow command.
// Names with control characters are printed quoted, with the characters escaped.
export const safe = (s: string) => (/[\x00-\x1f\x7f\x85\u2028\u2029]/.test(s) ? JSON.stringify(s) : s);

// Last line of defence for anything printed, error messages included: in a GitHub Actions
// log a line starting with "::" is a workflow command, so is "##[" anywhere in a line (the
// runner's older syntax), and a lone carriage return starts a new line. Names from Flagsmith
// can hold any of these.
export const guardOutput = (s: string) =>
  s.replace(/\r(?!\n)/g, "\\r").replace(/^(\s*)::/gm, "$1: :").replace(/##\[/g, "## [");

// Only the options whose weight changes, in Flagsmith's option order.
const changedOptions = (c: { before: Record<string, number>; after: Record<string, number>; live: LiveVariant[] }) => {
  const keys = c.live.map((v) => v.key);
  return [...keys, ...Object.keys(c.after).filter((k) => !keys.includes(k))].filter((k) => c.before[k] !== c.after[k]);
};
const pct = (n: number) => `${roundPercent(n)}%`;

const setting = (s: FlagSetting) => `${s.enabled ? "on" : "off"}, value ${show(s.value)}`;

function describe(change: Change): string {
  const flag = safe(change.flag);
  switch (change.kind) {
    case "update": {
      const parts: string[] = [];
      if (change.before.enabled !== change.after.enabled) {
        parts.push(`${change.before.enabled ? "on" : "off"} -> ${change.after.enabled ? "on" : "off"}`);
      }
      if (change.before.value !== change.after.value) {
        parts.push(`value ${show(change.before.value)} -> ${show(change.after.value)}`);
      }
      return `  ~ ${flag}: ${parts.join(", ")}`;
    }
    case "create":
      return `  + ${flag}: new flag (${setting(change.after)})`;
    case "untracked":
      return `  ! ${flag}: in Flagsmith but not in YAML (left alone)`;
    case "archived":
      return `  ! ${flag}: archived in YAML but missing from Flagsmith (apply can't create an archived flag)`;
    case "status":
      return change.archivedInGit
        ? `  ! ${flag}: archived in YAML but not in Flagsmith (apply stops until they agree)`
        : `  ! ${flag}: archived in Flagsmith but not in YAML (apply stops until they agree)`;
    case "override": {
      const where = `${flag} [segment ${safe(change.segment)}]`;
      if (!change.before) return `  + ${where}: new override (${setting(change.after!)})`;
      if (!change.after) return `  - ${where}: override removed (was ${setting(change.before)})`;
      return `  ~ ${where}: ${setting(change.before)} -> ${setting(change.after)}`;
    }
    case "environment":
      return `  ! no such environment in Flagsmith (renamed or deleted?); it has: ${change.known.map(safe).join(", ")}`;
    case "nofile":
      return `  ! no flag file for this environment (run flagops pull, or leave it unmanaged with --skip-env, Action input skip-environments)`;
    case "segment":
      return `  ! ${flag} [segment ${safe(change.segment)}]: ${change.found === 0 ? "no such segment in Flagsmith" : `${change.found} segments have this name`} (apply leaves this flag's overrides alone)`;
    case "variants":
      return `  ~ ${flag}: variants ${changedOptions(change).map((k) => `${safe(k)} ${pct(change.before[k])} -> ${pct(change.after[k])}`).join(", ")}${unseenNote(change.unseen, safe)}`;
    case "badvariants":
      return `  ! ${safe(change.message)}`;
    case "order":
      return `  ~ ${flag}: segment order ${change.before.map(safe).join(", ")} -> ${change.after.map(safe).join(", ")}`;
  }
}

// With read-only keys, an option name the environment document doesn't list may be a typo or a
// renamed option. Only the admin key can tell, so the plan says apply will check.
function unseenNote(unseen: string[] | undefined, show: (s: string) => string): string {
  if (!unseen || unseen.length === 0) return "";
  return ` (Flagsmith doesn't list ${unseen.map(show).join(", ")} in this environment: check the spelling; apply stops, changing nothing, if there is no such option)`;
}

// Hidden marker so the GitHub Action can find and update its own comment instead of adding a new one.
export const COMMENT_MARKER = "<!-- flagops-plan -->";

// Flag names, values and environment names can come from the Flagsmith dashboard, so they must
// not be able to add Markdown, HTML, links or @mentions to a comment. Every character other
// than letters, digits, space and , / = ? + % - becomes an HTML entity, which GitHub shows as
// plain text. Escaping _ stops bold and italics, and escaping : and . stops URL autolinks.
// Email addresses still autolink after entities are decoded, so an invisible <wbr> follows
// every @. All of this was checked against GitHub's Markdown renderer.
export function text(s: string): string {
  return s.replace(/[^A-Za-z0-9 ,/=?+%-]/gu, (c) => `&#${c.codePointAt(0)};${c === "@" ? "<wbr>" : ""}`);
}
export const code = (s: string) => `<code>${text(s)}</code>`;
const plain = (s: string) =>
  s.replace(/<\/?code>|<wbr>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const cell = (v: FlagValue) => code(show(v));
const onOff = (enabled: boolean) => (enabled ? "on" : "off");
const both = (s: FlagSetting) => `${onOff(s.enabled)}, ${cell(s.value)}`;

// Flags that apply would change or create (the ones whose blast radius matters).
export function changedFlags(plans: EnvironmentPlan[]): string[] {
  const names = new Set<string>();
  for (const p of plans) for (const c of p.changes) if (isAction(c)) names.add(c.flag);
  return [...names].sort();
}

function referencesMarkdown(plans: EnvironmentPlan[], refs?: Map<string, Reference[]>): string[] {
  const flags = changedFlags(plans);
  if (!refs || flags.length === 0) return [];
  const lines = ["", "### Where these flags are used", ""];
  const max = 5;
  for (const flag of flags) {
    const found = refs.get(flag) ?? [];
    let where = "not found in code";
    if (found.length > 0) {
      where = found.slice(0, max).map((r) => code(`${r.file}:${r.line}`)).join(", ");
      if (found.length > max) where += ` (+${found.length - max} more)`;
    }
    lines.push(`- ${code(flag)}: ${where}`);
  }
  return lines;
}


function planRow(c: Change): string {
  switch (c.kind) {
    case "update":
      return `| ~ | ${code(c.flag)} | ${both(c.before)} | **${both(c.after)}** |`;
    case "create":
      return `| + | ${code(c.flag)} | (new flag) | **${both(c.after)}** |`;
    case "untracked":
      return `| ! | ${code(c.flag)} | ${both(c.before)} | not in YAML, left alone |`;
    case "archived":
      return `| ! | ${code(c.flag)} | (missing) | ${both(c.after)}: archived in YAML, can't be created |`;
    case "status":
      return c.archivedInGit
        ? `| ! | ${code(c.flag)} | not archived | archived in YAML: **apply stops** until they agree |`
        : `| ! | ${code(c.flag)} | archived | not archived in YAML: **apply stops** until they agree |`;
    case "override": {
      const mark = c.before === null ? "+" : c.after === null ? "-" : "~";
      return `| ${mark} | ${code(c.flag)} for segment ${code(c.segment)} | ${c.before ? both(c.before) : "(new override)"} | **${c.after ? both(c.after) : "override removed"}** |`;
    }
    case "variants": {
      const keys = changedOptions(c);
      const list = (r: Record<string, number>) => keys.map((k) => `${code(k)} ${text(pct(r[k]))}`).join(", ");
      return `| ~ | ${code(c.flag)} variants | ${list(c.before)} | **${list(c.after)}**${unseenNote(c.unseen, code)} |`;
    }
    case "badvariants":
      return `| ! | ${code(c.flag)} variants | options changed in Flagsmith | ${text(c.message)} |`;
    case "order": {
      return `| ~ | ${code(c.flag)} segment order | ${c.before.map(code).join(", ")} | **${c.after.map(code).join(", ")}** |`;
    }
    case "environment":
      return `| ! | (environment) | no such environment in Flagsmith | apply stops until the file or Flagsmith is fixed |`;
    case "nofile":
      return `| ! | (environment) | no flag file | run flagops pull to add one, or leave it unmanaged with <code>--skip-env</code> (Action input <code>skip-environments</code>) |`;
    case "segment":
      return `| ! | ${code(c.flag)} for segment ${code(c.segment)} | ${c.found === 0 ? "no such segment in Flagsmith" : `${c.found} segments with this name`} | apply leaves this flag's overrides alone until fixed |`;
  }
}

// A plan note for changed multivariate flags. Names are escaped: notes are Markdown.
export function multivariateNote(flags: string[]): string {
  return `Multivariate: ${flags.map(code).join(", ")}. FlagOps sets the control value; the variant weights stay as set in Flagsmith, so some users get a variant instead. Add ${code("variants")} to a flag to manage its weights here.`;
}

// notes: extra lines under the headline (Markdown), such as what a read-only plan can't check.
// nonProduction: the apply workflow's non-production list; see waitsForApproval.
export function formatPlanMarkdown(plans: EnvironmentPlan[], refs?: Map<string, Reference[]>, notes: string[] = [], nonProduction?: string[]): string {
  const actions = countActions(plans);
  const lines: string[] = [COMMENT_MARKER, "## FlagOps plan", ""];
  lines.push(actions === 0 ? "No flag changes." : `**${changesLabel(actions)}** will be applied when this is merged.`);
  // Counts for each environment up front, in the order changes flow.
  const changed = plans.filter((p) => p.changes.some(isAction));
  if (changed.length > 1) {
    lines.push("", changed.map((p) => `${code(p.environment)}: ${p.changes.filter(isAction).length}`).join(" · "));
  }
  for (const note of notes) lines.push("", `> ${note}`);

  // Production first (see productionFirst).
  for (const p of productionFirst(plans)) {
    if (p.changes.length === 0) continue;
    const isProd = isProduction(p.environment);
    lines.push("", `### ${code(p.environment)}${isProd ? " (production)" : ""}`, "");
    if (waitsForApproval(p.environment, nonProduction) && p.changes.some(isAction)) {
      lines.push("> [!WARNING]", `> ${approvalNote(nonProduction)}`, "");
    }
    lines.push("| | Flag | Before | After |", "|---|---|---|---|");
    for (const c of p.changes) lines.push(planRow(c));
  }

  const unchanged = plans.filter((p) => p.changes.length === 0).map((p) => p.environment);
  if (unchanged.length > 0 && actions > 0) lines.push("", `No changes in: ${unchanged.map(code).join(", ")}.`);
  lines.push(...referencesMarkdown(plans, refs));
  return lines.join("\n") + "\n";
}

// --- Drift: the same comparison, described from the other side. Git is the truth;
// anything different in Flagsmith was changed outside Git (usually in the dashboard).

export const DRIFT_MARKER = "<!-- flagops-drift -->";

export function countDrift(plans: EnvironmentPlan[]): number {
  return plans.reduce((n, p) => n + p.changes.length, 0);
}

// environment: the plan's environment, named in the hint for a missing flag file.
function describeDrift(c: Change, environment = ""): { git: string; live: string; what: string } {
  switch (c.kind) {
    case "update":
      return { git: both(c.after), live: both(c.before), what: "changed outside Git" };
    case "create":
      return { git: both(c.after), live: "missing", what: "deleted outside Git" };
    case "untracked":
      return { git: "(not in Git)", live: both(c.before), what: "added outside Git" };
    case "archived":
      return { git: `archived, ${both(c.after)}`, live: "missing", what: "deleted outside Git" };
    case "status":
      return c.archivedInGit
        ? { git: "archived", live: "not archived", what: "unarchived outside Git" }
        : { git: "not archived", live: "archived", what: "archived outside Git" };
    case "override": {
      const seg = ` for segment ${code(c.segment)}`;
      if (!c.before) return { git: `${both(c.after!)}${seg}`, live: "missing", what: "override deleted outside Git" };
      if (!c.after) return { git: "(not in Git)", live: `${both(c.before)}${seg}`, what: "override added outside Git" };
      return { git: `${both(c.after)}${seg}`, live: `${both(c.before)}${seg}`, what: "override changed outside Git" };
    }
    case "variants": {
      const keys = changedOptions(c);
      const list = (r: Record<string, number>) => keys.map((k) => `${code(k)} ${text(pct(r[k]))}`).join(", ");
      return { git: `variants ${list(c.after)}`, live: `variants ${list(c.before)}`, what: c.unseen ? `variant weights changed outside Git, or no option ${c.unseen.map(code).join(", ")} in Flagsmith` : "variant weights changed outside Git" };
    }
    case "badvariants":
      return { git: "variants", live: text(c.message), what: "variant options changed outside Git" };
    case "order":
      return { git: `segments ${c.after.map(code).join(", ")}`, live: `segments ${c.before.map(code).join(", ")}`, what: "segment order changed outside Git" };
    case "environment":
      return { git: "this environment", live: `no such environment (Flagsmith has ${c.known.map(code).join(", ")})`, what: "environment renamed or deleted outside Git" };
    case "nofile":
      return {
        git: "no flag file",
        live: "this environment",
        what:
          `environment added or renamed outside Git; run flagops pull, or leave it unmanaged with ${code(`--skip-env ${!environment ? "<name>" : /^[\w.-]+$/.test(environment) ? environment : JSON.stringify(environment)}`)} ` +
          `(Action input ${code("skip-environments")})`,
      };
    case "segment":
      return c.found === 0
        ? { git: `override for segment ${code(c.segment)}`, live: "no such segment", what: "segment renamed or deleted outside Git" }
        : { git: `override for segment ${code(c.segment)}`, live: `${c.found} segments with this name`, what: "segment name no longer unique" };
  }
}

const approvalNote = (nonProduction?: string[]) =>
  nonProduction ? "Not in the non-production list, so these changes wait for a reviewer's approval." : "Changes production. A reviewer must approve before they apply.";

// When the plan itself can't run: replaces the previous plan comment on the pull request.
export function planFailedMarkdown(reason: string): string {
  return [
    COMMENT_MARKER,
    "## FlagOps plan failed",
    "",
    "The plan for the latest commit couldn't be made, so an earlier plan on this pull request may be out of date:",
    "",
    "<pre>" + text(reason.split("\n")[0].slice(0, 500)) + "</pre>",
    "",
    "The full message is in the run log. Fix the cause and push again.",
  ].join("\n") + "\n";
}

// When the drift check itself can't run (Flagsmith down, a key rejected, an environment renamed).
export function driftFailedMarkdown(reason: string): string {
  return [
    DRIFT_MARKER,
    "## Drift check failed",
    "",
    "The drift check couldn't compare Flagsmith with Git, so drift may be going unnoticed:",
    "",
    "<pre>" + text(reason.split("\n")[0].slice(0, 200)) + "</pre>",
    "",
    "The full message is in the run log.",
    "",
    "Fix the cause and run the check again. This issue closes itself once Flagsmith and Git match.",
  ].join("\n") + "\n";
}

export function formatDriftMarkdown(plans: EnvironmentPlan[]): string {
  const total = countDrift(plans);
  const lines: string[] = [DRIFT_MARKER];
  if (total === 0) {
    lines.push("## No flag drift", "", "Flagsmith matches the flag files in Git.");
    return lines.join("\n") + "\n";
  }
  lines.push(
    "## Flag drift detected",
    "",
    `Flagsmith differs from the flag files in Git in **${total} place${total === 1 ? "" : "s"}**. ` +
      "Usually someone changed them in the Flagsmith dashboard. It can also be a production deployment that was rejected after its pull request was merged.",
  );
  const drifted = plans.filter((p) => p.changes.length > 0);
  if (drifted.length > 1) lines.push("", drifted.map((p) => `${code(p.environment)}: ${p.changes.length}`).join(" · "));
  for (const p of productionFirst(drifted)) {
    lines.push("", `### ${code(p.environment)}`, "", "| Flag | In Git | Live in Flagsmith | |", "|---|---|---|---|");
    for (const c of p.changes) {
      const d = describeDrift(c, p.environment);
      lines.push(`| ${c.flag === "" ? "(environment)" : code(c.flag)} | ${d.git} | **${d.live}** | ${d.what} |`);
    }
  }
  lines.push(
    "",
    "**To fix, pick one:**",
    "- Put Flagsmith back to what Git says: re-run the FlagOps apply workflow (or `flagops apply`). Apply never archives or unarchives a flag; do that in the dashboard.",
    "- Keep the dashboard change: run `flagops pull` and open a pull request with the updated files.",
    "",
    "This issue closes itself once Flagsmith and Git match again.",
  );
  return lines.join("\n") + "\n";
}

export function formatDrift(plans: EnvironmentPlan[]): string {
  const total = countDrift(plans);
  if (total === 0) return "No drift: Flagsmith matches the flag files.";
  const lines: string[] = [];
  for (const p of plans) {
    if (p.changes.length === 0) continue;
    lines.push(`${safe(p.environment)}:`);
    for (const c of p.changes) {
      const d = describeDrift(c, p.environment);
      // A missing environment has no flag name.
      lines.push(`  ${c.flag === "" ? "(environment)" : safe(c.flag)}: Git says ${plain(d.git)}, Flagsmith has ${plain(d.live)} (${plain(d.what)})`);
    }
  }
  lines.push("", `Drift found in ${total} place${total === 1 ? "" : "s"}.`);
  return lines.join("\n");
}

// approval: for plan, say which environments wait for a reviewer (see waitsForApproval). Left
// out by apply, which runs after any approval.
export function formatPlan(plans: EnvironmentPlan[], refs?: Map<string, Reference[]>, approval?: { nonProduction?: string[] }): string {
  const lines: string[] = [];
  for (const p of plans) {
    lines.push(`${safe(p.environment)}:`);
    if (approval && waitsForApproval(p.environment, approval.nonProduction) && p.changes.some(isAction)) {
      lines.push(`  (${approvalNote(approval.nonProduction)})`);
    }
    if (p.changes.length === 0) lines.push("  no changes");
    else lines.push(...p.changes.map(describe));
  }
  const flags = changedFlags(plans);
  if (refs && flags.length > 0) {
    lines.push("", "Used in:");
    for (const flag of flags) lines.push(`  ${safe(flag)}: ${formatReferences(refs.get(flag) ?? [])}`);
  }
  const actions = countActions(plans);
  lines.push("");
  const missing = missingEnvironments(plans);
  if (missing.length > 0) lines.push(`Apply will stop, changing nothing: Flagsmith has no environment named ${missing.map(safe).join(", ")}.`);
  else lines.push(actions === 0 ? "Nothing to apply." : `${changesLabel(actions)} to apply.`);
  return lines.join("\n");
}
