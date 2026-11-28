import { describe, expect, it } from "vitest";
import { checkNonProduction, checkSameFlags, onceList, parseList, type NamedFlagFile } from "./validate.js";

const named = (source: string, flags: string[]): NamedFlagFile => ({
  source,
  file: { environment: source.replace(".yaml", ""), flags: Object.fromEntries(flags.map((f) => [f, { enabled: false, value: null }])) },
});

describe("checkSameFlags", () => {
  it("passes when every file lists the same flags", () => {
    expect(checkSameFlags([named("development.yaml", ["a", "b"]), named("production.yaml", ["b", "a"])])).toEqual([]);
  });

  it("reports a new flag added to only one file, naming where it is missing", () => {
    const problems = checkSameFlags([
      named("development.yaml", ["a", "new_flag"]),
      named("staging.yaml", ["a"]),
      named("production.yaml", ["a"]),
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"new_flag" is in development.yaml but missing from staging.yaml, production.yaml');
  });

  it("notices a flag named like a built-in object property missing from a file", () => {
    const problems = checkSameFlags([named("development.yaml", ["constructor"]), named("production.yaml", [])]);
    expect(problems[0]).toContain('"constructor" is in development.yaml but missing from production.yaml');
  });

  it("has nothing to compare with a single file", () => {
    expect(checkSameFlags([named("production.yaml", ["a"])])).toEqual([]);
  });

  it("requires every file to agree on archived flags", () => {
    const a = named("development.yaml", ["old"]);
    const b = named("production.yaml", ["old"]);
    b.file.flags.old = { archived: true, enabled: false, value: null };
    expect(checkSameFlags([a, b])[0]).toContain('"old" is marked archived in production.yaml but not in the other files');
  });
});

describe("checkNonProduction", () => {
  const envs = ["Development", "Stage", "Production"];

  it("passes when every name has a flag file, in any case", () => {
    expect(checkNonProduction(["development", "Stage"], envs)).toBe("");
  });

  it("names the missing ones and says both apply jobs would fail", () => {
    const problem = checkNonProduction(["Development", "Staging", "QA"], envs);
    expect(problem).toContain('No flag file for non-production environment(s) "Staging", "QA"');
    expect(problem).toContain("both apply jobs would fail after merge");
    expect(problem).not.toContain("\n"); // one line: the failed-plan comment shows the first line
  });

  it("refuses a production-like name, even one with a flag file", () => {
    const problem = checkNonProduction(["Development", "Production"], envs);
    expect(problem).toContain("Production looks like production");
    expect(problem).not.toContain("No flag file");
  });

  it("quotes each missing name, so a comma inside one shows", () => {
    expect(checkNonProduction(["QA, EU"], envs)).toContain('environment(s) "QA, EU":');
  });

  it("refuses an empty list", () => {
    expect(checkNonProduction(parseList(" , "), envs)).toContain("empty");
  });
});

describe("parseList", () => {
  it("splits on commas only, so names may hold spaces", () => {
    expect(parseList(" Development, Production EU ,,")).toEqual(["Development", "Production EU"]);
  });
});

describe("onceList", () => {
  it("takes the first --non-production and refuses a second", () => {
    expect(onceList("Development, Staging", undefined)).toBe("Development, Staging");
    expect(() => onceList("QA", "Development")).toThrow("give --non-production once, as a comma-separated list");
    // An empty first value still counts as given.
    expect(() => onceList("QA", "")).toThrow("once");
  });
});
