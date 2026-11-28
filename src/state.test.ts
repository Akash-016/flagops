import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { adminSource, buildPlans, liveFromDocument, readVariants, type LiveSource } from "./state.js";
import type { EnvironmentDocument, FlagsmithClient } from "./flagsmith.js";
import { archiveConflicts, countActions, countDrift, formatDrift, formatDriftMarkdown, segmentProblems } from "./diff.js";
import { applyPlans } from "./apply.js";

const doc: EnvironmentDocument = {
  id: 3,
  name: "Production",
  api_key: "abc",
  project: {
    id: 1,
    name: "Shop",
    segments: [
      { id: 7, name: "beta", feature_states: [{ django_id: 20, feature: { id: 1, name: "checkout_v2" }, enabled: false, feature_state_value: 3, feature_segment: { priority: 1 } }] },
      { id: 8, name: "staff", feature_states: [{ django_id: 21, feature: { id: 1, name: "checkout_v2" }, enabled: true, feature_state_value: null, feature_segment: { priority: 0 } }] },
    ],
  },
  feature_states: [
    { django_id: 10, feature: { id: 1, name: "checkout_v2" }, enabled: true, feature_state_value: "v2", feature_segment: null },
    { django_id: 11, feature: { id: 2, name: "dark_mode" }, enabled: false, feature_state_value: null, feature_segment: null },
    { django_id: 12, feature: { id: 1, name: "checkout_v2" }, enabled: false, feature_state_value: null, feature_segment: { priority: 0 } },
  ],
};

describe("liveFromDocument", () => {
  it("reads each flag's environment default, and its segment overrides in priority order", () => {
    const live = liveFromDocument(doc);
    expect([...live.keys()]).toEqual(["checkout_v2", "dark_mode"]);
    expect(live.get("checkout_v2")).toMatchObject({ enabled: true, value: "v2", stateId: 10, featureId: 1 });
    expect(live.get("checkout_v2")!.overrides!.map((o) => [o.segment, o.enabled, o.value])).toEqual([
      ["staff", true, null],
      ["beta", false, 3],
    ]);
    expect(live.get("dark_mode")).toEqual({ enabled: false, value: null, stateId: 11, featureId: 2, overrides: [], multivariate: false });
  });
});

describe("buildPlans", () => {
  const source = (live: Record<string, boolean>, archived: string[] = []): LiveSource => ({
    listEnvironments: async () => [{ id: 1, name: "Production", api_key: "k", project: 1 }],
    readLive: async () =>
      new Map(Object.entries(live).map(([name, enabled], i) => [name, { enabled, value: null, stateId: i + 1 }])),
    missing: "Flagsmith only has",
    archived: async () => archived,
    segmentNames: async () => ["beta", "staff", "twice", "twice"],
  });

  async function flagsDir(flags: string[]): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "flagops-"));
    const body = flags.map((f) => `  ${f}:\n    enabled: true\n    value: null\n`).join("");
    await writeFile(path.join(dir, "production.yaml"), `environment: Production\nflags:${body ? `\n${body}` : " {}\n"}`);
    return dir;
  }

  const readOnly = (live: Record<string, boolean>): LiveSource => ({ ...source(live), archived: undefined });
  const archivedDir = async () => {
    const dir = await flagsDir([]);
    await writeFile(path.join(dir, "production.yaml"), "environment: Production\nflags:\n  old:\n    archived: true\n    enabled: true\n    value: null\n");
    return dir;
  };

  it("reports a flag archived in Flagsmith but not in YAML, and apply refuses", async () => {
    const dir = await flagsDir(["dark_mode"]);
    const plans = await buildPlans(source({ dark_mode: true }, ["dark_mode"]), dir);
    expect(plans[0].changes).toEqual([{ kind: "status", flag: "dark_mode", archivedInGit: false }]);
    expect(countActions(plans)).toBe(0);
    expect(countDrift(plans)).toBe(1);
    expect(formatDrift(plans)).toContain("dark_mode: Git says not archived, Flagsmith has archived (archived outside Git)");
    expect(archiveConflicts(plans)[0]).toContain('"dark_mode" is archived in Flagsmith');
    await expect(applyPlans({} as FlagsmithClient, 1, plans)).rejects.toThrow(/archived in Flagsmith/);
  });

  it("checks and applies an archived flag's settings in both modes, since Flagsmith still serves it", async () => {
    const dir = await archivedDir();
    // Same settings: nothing to report, in admin and read-only mode alike.
    expect((await buildPlans(source({ old: true }, ["old"]), dir))[0].changes).toEqual([]);
    expect((await buildPlans(readOnly({ old: true }), dir))[0].changes).toEqual([]);
    // Turned off in the dashboard after archiving: Flagsmith still serves it, so it is drift.
    for (const s of [source({ old: false }, ["old"]), readOnly({ old: false })]) {
      const plans = await buildPlans(s, dir);
      expect(plans[0].changes).toMatchObject([{ kind: "update", flag: "old", before: { enabled: false } }]);
      expect(countDrift(plans)).toBe(1);
      expect(countActions(plans)).toBe(1);
    }
    // Deleted from Flagsmith: drift, but apply can't create an archived flag.
    expect((await buildPlans(readOnly({}), dir))[0].changes).toMatchObject([{ kind: "archived", flag: "old", before: null }]);
  });

  it("reports a flag unarchived (or deleted and recreated) in Flagsmith as drift, not an error", async () => {
    const plans = await buildPlans(source({ old: true }), await archivedDir());
    expect(plans[0].changes).toEqual([{ kind: "status", flag: "old", archivedInGit: true }]);
    expect(formatDrift(plans)).toContain("(unarchived outside Git)");
  });

  it("reports an archived flag missing from YAML the same way in both modes", async () => {
    const dir = await flagsDir([]);
    const admin = await buildPlans(source({ old: true }, ["old"]), dir);
    const ro = await buildPlans(readOnly({ old: true }), dir);
    expect(admin[0].changes).toEqual(ro[0].changes);
    expect(admin[0].changes).toMatchObject([{ kind: "untracked", flag: "old" }]);
  });

  it("stops when a new flag differs from a live one only in case", async () => {
    const dir = await flagsDir(["Dark_Mode"]);
    await expect(buildPlans(source({ dark_mode: true }), dir)).rejects.toThrow(/differs only in case from "dark_mode"/);
  });

  it("reports a segment name that's missing or not unique as drift, and leaves that flag's overrides alone", async () => {
    const dir = await flagsDir([]);
    const seg = (name: string) => `environment: Production
flags:
  a:
    enabled: true
    value: null
    segments:
      - segment: ${name}
        enabled: true
        value: null
`;
    await writeFile(path.join(dir, "production.yaml"), seg("nope"));
    const [missing] = await buildPlans(source({ a: true }), dir);
    expect(missing.changes).toEqual([{ kind: "segment", flag: "a", segment: "nope", found: 0 }]);
    expect(countDrift([missing])).toBe(1);
    expect(countActions([missing])).toBe(0);
    expect(segmentProblems([missing])[0]).toContain("segment \"nope\" isn't in Flagsmith (renamed or deleted?)");
    await writeFile(path.join(dir, "production.yaml"), seg("twice"));
    expect((await buildPlans(source({ a: true }), dir))[0].changes).toEqual([{ kind: "segment", flag: "a", segment: "twice", found: 2 }]);
    await writeFile(path.join(dir, "production.yaml"), seg("beta"));
    const [plan] = await buildPlans(source({ a: true }), dir);
    expect(plan.changes).toMatchObject([{ kind: "override", flag: "a", segment: "beta", before: null }]);
    expect(plan.segmentOrder.get("a")).toEqual(["beta"]);
  });

  it("leaves out skipped environments, and stops on an unknown one", async () => {
    const dir = await flagsDir(["dark_mode"]);
    await writeFile(path.join(dir, "qa.yaml"), "environment: QA\nflags:\n  dark_mode:\n    enabled: true\n    value: null\n");
    const twoEnvs: LiveSource = {
      ...source({ dark_mode: false }),
      listEnvironments: async () => [{ id: 1, name: "Production", api_key: "k", project: 1 }, { id: 2, name: "QA", api_key: "q", project: 1 }],
    };
    expect((await buildPlans(twoEnvs, dir, undefined, ["production"])).map((p) => p.environment)).toEqual(["QA"]);
    await expect(buildPlans(twoEnvs, dir, undefined, ["Prod"])).rejects.toThrow(/to skip: prod/);
  });

  it("reports an environment missing from Flagsmith as drift, checks the others, and apply refuses", async () => {
    const dir = await flagsDir(["dark_mode"]);
    await writeFile(path.join(dir, "qa.yaml"), "environment: QA\nflags:\n  dark_mode:\n    enabled: true\n    value: null\n");
    const plans = await buildPlans(source({ dark_mode: false }), dir);
    expect(plans.map((p) => [p.environment, p.changes.map((c) => c.kind)])).toEqual([
      ["QA", ["environment"]],
      ["Production", ["update"]],
    ]);
    expect(countDrift(plans)).toBe(2);
    expect(formatDrift(plans).split("\n")).toContain(
      "  (environment): Git says this environment, Flagsmith has no such environment (Flagsmith has Production) (environment renamed or deleted outside Git)",
    );
    expect(formatDrift(plans)).toContain("Drift found in 2 places.");
    expect(formatDriftMarkdown(plans)).toContain("| (environment) | this environment |");
    expect(formatDriftMarkdown(plans)).not.toContain("<code></code>");
    await expect(applyPlans({} as FlagsmithClient, 1, plans)).rejects.toThrow(/no environment named QA/);
  });

  it("plans normally otherwise", async () => {
    const dir = await flagsDir(["dark_mode"]);
    const [plan] = await buildPlans(source({ dark_mode: false }, ["old_flag"]), dir);
    expect(plan.changes).toMatchObject([{ kind: "update", flag: "dark_mode" }]);
  });
});

describe("variant weights", () => {
  it("names options by value as text, and gives up when two read the same or one has none", () => {
    expect(readVariants([{ optionId: 2, value: 5, percent: 10, id: 7 }, { optionId: 1, value: "green", percent: 30 }])).toEqual({
      variants: [{ optionId: 1, key: "green", percent: 30 }, { optionId: 2, key: "5", percent: 10, id: 7 }],
    });
    expect(readVariants([{ optionId: 1, value: 5, percent: 0 }, { optionId: 2, value: "5", percent: 0 }])).toEqual({ variantProblem: 'two options read as "5"' });
    expect(readVariants([{ optionId: 1, value: true, percent: 0 }, { optionId: 2, value: "true", percent: 0 }]).variantProblem).toContain('"true"');
    expect(readVariants([{ optionId: 1, value: null, percent: 0 }]).variantProblem).toContain("no value");
    expect(readVariants([{ optionId: 1, value: "__proto__", percent: 0 }]).variantProblem).toContain("__proto__");
    expect(readVariants([])).toEqual({ variants: [] });
  });

  it("reads every option from the Admin API, 0% for one with no weight record here", async () => {
    const fs = {
      listFeatures: async () => [
        {
          id: 1,
          name: "btn",
          is_archived: false,
          type: "MULTIVARIATE",
          multivariate_options: [
            { id: 11, type: "unicode", string_value: "green" },
            { id: 12, type: "int", integer_value: 5 },
            { id: 13, type: "bool", boolean_value: false },
          ],
        },
        { id: 2, name: "plain", is_archived: false, type: "STANDARD", multivariate_options: [] },
      ],
      listEnvironmentStates: async () => [
        { id: 100, feature: 1, enabled: true, feature_state_value: "blue", identity: null, feature_segment: null, multivariate_feature_state_values: [{ id: 51, multivariate_feature_option: 11, percentage_allocation: 30 }, { id: 52, multivariate_feature_option: 12, percentage_allocation: 12.5 }] },
        { id: 101, feature: 2, enabled: false, feature_state_value: null, identity: null, feature_segment: null, multivariate_feature_state_values: [] },
      ],
      listOverrideStates: async () => [],
    } as unknown as FlagsmithClient;
    const live = await adminSource(fs, 1).readLive({ id: 3, name: "Production", api_key: "k", project: 1 });
    expect(live.get("btn")!.variants).toEqual([
      { optionId: 11, key: "green", percent: 30, id: 51 },
      { optionId: 12, key: "5", percent: 12.5, id: 52 },
      { optionId: 13, key: "false", percent: 0 },
    ]);
    expect(live.get("btn")!.variantsPartial).toBeUndefined();
    expect(live.get("plain")).toEqual({ enabled: false, value: null, stateId: 101, featureId: 2, overrides: [], multivariate: false });
  });

  it("reads the weights from an environment document, marked as possibly missing options", () => {
    const live = liveFromDocument({
      ...doc,
      feature_states: [
        {
          django_id: 10,
          feature: { id: 1, name: "btn", type: "MULTIVARIATE" },
          enabled: true,
          feature_state_value: "blue",
          feature_segment: null,
          multivariate_feature_state_values: [
            { id: 52, multivariate_feature_option: { id: 12, value: 5 }, percentage_allocation: 20 },
            { id: 51, multivariate_feature_option: { id: 11, value: "green" }, percentage_allocation: 30 },
          ],
        },
      ],
    });
    expect(live.get("btn")).toMatchObject({
      variants: [{ optionId: 11, key: "green", percent: 30, id: 51 }, { optionId: 12, key: "5", percent: 20, id: 52 }],
      variantsPartial: true,
    });
  });

  const mvSource = (partial: boolean): LiveSource => ({
    listEnvironments: async () => [{ id: 1, name: "Production", api_key: "k", project: 1 }],
    readLive: async () =>
      new Map([
        ["btn", { enabled: true, value: "blue", stateId: 1, featureId: 5, multivariate: true, variants: [{ optionId: 11, key: "green", percent: 30, id: 51 }], ...(partial ? { variantsPartial: true } : {}) }],
        ["other", { enabled: true, value: "x", stateId: 2, featureId: 6, multivariate: true, variants: [] }],
      ]),
    missing: "Flagsmith only has",
    archived: partial ? undefined : async () => [],
    segmentNames: async () => [],
  });
  const mvDir = async (variants: string) => {
    const dir = await mkdtemp(path.join(tmpdir(), "flagops-"));
    await writeFile(path.join(dir, "production.yaml"), `environment: Production\nflags:\n  btn:\n    enabled: true\n    value: blue\n    variants:\n${variants}  other:\n    enabled: true\n    value: x\n`);
    return dir;
  };

  it("stops on an option Flagsmith doesn't have, and notes only flags whose weights it leaves alone", async () => {
    await expect(buildPlans(mvSource(false), await mvDir("      purple: 10\n"))).rejects.toThrow('"btn" in Production: no option "purple" in Flagsmith (it has: "green")');
    const [plan] = await buildPlans(mvSource(false), await mvDir("      green: 40\n"));
    expect(plan.changes).toMatchObject([{ kind: "variants", flag: "btn", before: { green: 30 }, after: { green: 40 } }]);
    expect([...plan.multivariate]).toEqual(["other"]);
  });

  it("with read-only keys, counts an option the document doesn't list as 0% instead of stopping", async () => {
    expect((await buildPlans(mvSource(true), await mvDir("      green: 30\n      purple: 0\n")))[0].changes).toEqual([]);
    const [plan] = await buildPlans(mvSource(true), await mvDir("      green: 30\n      purple: 10\n"));
    expect(plan.changes).toMatchObject([{ kind: "variants", before: { green: 30, purple: 0 }, after: { green: 30, purple: 10 } }]);
    expect(formatDrift([plan])).toContain("Git says variants purple 10%, Flagsmith has variants purple 0%");
  });
});
