// Checks that need no Flagsmith connection, so they can run anywhere (including on
// pull requests from forks, which get no secrets).

import { isProduction } from "./diff.js";
import { isArchived, type FlagFile } from "./flagfile.js";

export interface NamedFlagFile {
  source: string; // file name, for messages
  file: FlagFile;
}

// A Flagsmith flag always exists in every environment of the project. If a flag is listed
// in only some files, apply would create it everywhere and the other environments would
// then report it as drift. So every file must list the same flags.
export function checkSameFlags(files: NamedFlagFile[]): string[] {
  if (files.length < 2) return [];
  const all = new Set(files.flatMap((f) => Object.keys(f.file.flags)));
  const problems: string[] = [];
  for (const flag of [...all].sort()) {
    const missing = files.filter((f) => !Object.hasOwn(f.file.flags, flag)).map((f) => f.source);
    if (missing.length === 0) {
      // Archiving is per project too, so every file must agree.
      const archivedIn = files.filter((f) => isArchived(f.file.flags[flag])).map((f) => f.source);
      if (archivedIn.length > 0 && archivedIn.length < files.length) {
        problems.push(`"${flag}" is marked archived in ${archivedIn.join(", ")} but not in the other files. Archiving applies to every environment.`);
      }
      continue;
    }
    const present = files.filter((f) => Object.hasOwn(f.file.flags, flag)).map((f) => f.source);
    problems.push(
      `"${flag}" is in ${present.join(", ")} but missing from ${missing.join(", ")}. ` +
        `Flagsmith creates a flag in every environment, so add it there too (enabled: false to keep it off).`,
    );
  }
  return problems;
}

// "Development, Staging" -> ["Development", "Staging"]. Names may hold spaces ("Production EU"),
// so only commas separate them.
export const parseList = (value: string) => value.split(",").map((e) => e.trim()).filter(Boolean);

// The non-production list (the apply workflow's two jobs: "environments" in the one without
// approval, "skip-environments" in the one with it). A name with no flag file makes both apply
// jobs fail after merge, and a production-like name would be applied without approval.
// Returns one line, so the failed-plan comment shows all of it. Empty when the list is fine.
export function checkNonProduction(list: string[], environments: string[]): string {
  if (list.length === 0) return "The non-production list is empty; give at least one environment name.";
  const known = new Set(environments.map((e) => e.toLowerCase()));
  const missing = list.filter((n) => !known.has(n.toLowerCase()));
  const prodLike = list.filter(isProduction);
  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(
      `No flag file for non-production environment(s) ${missing.map((n) => JSON.stringify(n)).join(", ")}: both apply jobs would fail after merge. ` +
        `Fix the workflows' lists or the flag files' environment names.`,
    );
  }
  if (prodLike.length > 0) {
    problems.push(`${prodLike.join(", ")} looks like production, so it must not be in the non-production list (it would apply without approval).`);
  }
  return problems.join(" ");
}

// Commander keeps only the last value of an option given twice. For --non-production that
// would quietly drop a list, so refuse instead. Use as the option's parser.
export function onceList(value: string, previous: string | undefined): string {
  if (previous !== undefined) throw new Error("give --non-production once, as a comma-separated list");
  return value;
}
