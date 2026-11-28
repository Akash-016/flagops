import { describe, expect, it } from "vitest";
import {
  COMMENT_MARKER,
  DRIFT_MARKER,
  changedFlags,
  countActions,
  countDrift,
  diffEnvironment,
  formatDrift,
  formatDriftMarkdown,
  formatPlan,
  formatPlanMarkdown,
  guardOutput,
  isProduction,
  multivariateNote,
  planFailedMarkdown,
  sortByEnvironment,
  variantProblems,
  type LiveFlags,
  type LiveVariant,
} from "./diff.js";
import type { FlagFile } from "./flagfile.js";

const live = (entries: Record<string, [boolean, string | number | boolean | null]>): LiveFlags =>
  new Map(Object.entries(entries).map(([name, [enabled, value]], i) => [name, { enabled, value, stateId: i + 1 }]));

const wanted = (flags: FlagFile["flags"]): FlagFile => ({ environment: "Production", flags });

describe("diffEnvironment", () => {
  it("finds nothing when YAML matches Flagsmith", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [true, null] }));
    expect(plan.changes).toEqual([]);
  });

  it("finds an on/off change and keeps the state id", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] }));
    expect(plan.changes).toEqual([
      { kind: "update", flag: "a", before: { enabled: false, value: null }, after: { enabled: true, value: null }, stateId: 1 },
    ]);
  });

  it("finds a value change", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: "v2" } }), live({ a: [true, "v1"] }));
    expect(plan.changes[0]).toMatchObject({ kind: "update", flag: "a" });
  });

  it("treats 5 and '5' as different values", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: "5" } }), live({ a: [true, 5] }));
    expect(plan.changes).toHaveLength(1);
  });

  it("marks flags missing from Flagsmith as new", () => {
    const plan = diffEnvironment(wanted({ b: { enabled: false, value: null } }), live({}));
    expect(plan.changes).toEqual([{ kind: "create", flag: "b", after: { enabled: false, value: null } }]);
  });

  it("handles flags named like built-in object properties", () => {
    const plan = diffEnvironment(wanted({ toString: { enabled: true, value: null } }), live({ constructor: [true, null], hasOwnProperty: [false, null] }));
    expect(plan.changes.map((c) => [c.kind, c.flag])).toEqual([
      ["untracked", "constructor"],
      ["untracked", "hasOwnProperty"],
      ["create", "toString"],
    ]);
  });

  it("marks flags missing from YAML as untracked, not deleted", () => {
    const plan = diffEnvironment(wanted({}), live({ old: [true, null] }));
    expect(plan.changes).toEqual([{ kind: "untracked", flag: "old", before: { enabled: true, value: null } }]);
  });
});

describe("segment overrides", () => {
  const ov = (segment: string, enabled: boolean, value: string | number | null, id: number) => ({ segment, enabled, value, stateId: id, featureSegmentId: id * 10 });
  const liveWith = (overrides: ReturnType<typeof ov>[]): LiveFlags =>
    new Map([["f", { enabled: true, value: null, stateId: 1, featureId: 5, overrides }]]);
  const want = (segments?: { segment: string; enabled: boolean; value: string | number | null }[]) =>
    wanted({ f: { enabled: true, value: null, ...(segments ? { segments } : {}) } });

  it("leaves overrides alone when YAML has no segments key", () => {
    expect(diffEnvironment(want(), liveWith([ov("beta", true, 1, 1)])).changes).toEqual([]);
  });

  it("adds, changes and removes overrides, and reports a new order", () => {
    const plan = diffEnvironment(
      want([
        { segment: "staff", enabled: true, value: 2 },
        { segment: "beta", enabled: false, value: 1 },
        { segment: "new", enabled: true, value: null },
      ]),
      liveWith([ov("beta", true, 1, 1), ov("staff", true, 2, 2), ov("old", true, null, 3)]),
    );
    expect(plan.changes.map((c) => [c.kind, "segment" in c ? c.segment : "", "before" in c && c.before ? "had" : "-", "after" in c && c.after ? "wants" : "-"])).toEqual([
      ["override", "beta", "had", "wants"],
      ["override", "new", "-", "wants"],
      ["override", "old", "had", "-"],
      ["order", "", "had", "wants"],
    ]);
    expect(countActions([plan])).toBe(4);
    expect(changedFlags([plan])).toEqual(["f"]);
    const text = formatPlan([plan]);
    expect(text).toContain("  ~ f [segment beta]: on, value 1 -> off, value 1");
    expect(text).toContain("  + f [segment new]: new override (on, value null)");
    expect(text).toContain("  - f [segment old]: override removed (was on, value null)");
    expect(text).toContain("  ~ f: segment order beta, staff, old -> staff, beta, new");
    const md = formatPlanMarkdown([plan]);
    expect(md).toContain("| + | <code>f</code> for segment <code>new</code> | (new override) | **on, <code>null</code>** |");
    expect(md).toContain("| - | <code>f</code> for segment <code>old</code> | on, <code>null</code> | **override removed** |");
    const drift = formatDrift([plan]);
    expect(drift).toContain("(override added outside Git)");
    expect(drift).toContain("(override deleted outside Git)");
    expect(drift).toContain("(segment order changed outside Git)");
  });

  it("doesn't report order when only new overrides change positions", () => {
    const plan = diffEnvironment(want([{ segment: "new", enabled: true, value: null }, { segment: "beta", enabled: true, value: 1 }]), liveWith([ov("beta", true, 1, 1)]));
    expect(plan.changes.map((c) => c.kind)).toEqual(["override"]);
  });

  it("applies an archived flag's overrides too, since Flagsmith still serves them", () => {
    const plan = diffEnvironment(
      wanted({ f: { archived: true, enabled: true, value: null, segments: [{ segment: "beta", enabled: false, value: null }] } }),
      liveWith([ov("beta", true, null, 1)]),
    );
    expect(plan.changes).toMatchObject([{ kind: "override", segment: "beta" }]);
    expect(countActions([plan])).toBe(1);
  });
});

describe("formatPlanMarkdown", () => {
  it("starts with the marker and warns about production changes", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: "x|y" } }), live({ a: [false, null] }));
    const md = formatPlanMarkdown([plan]);
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain("### <code>Production</code> (production)");
    expect(md).toContain("A reviewer must approve");
    expect(md).toContain("| ~ | <code>a</code> | off, <code>null</code> | **on, <code>&#34;x&#124;y&#34;</code>** |");
  });

  it("can't be broken by names, values or environment names set in the Flagsmith dashboard", () => {
    const evil = "evil`|<!-- @someone **x** #1 :rocket: 😀";
    const plan = { ...diffEnvironment(wanted({}), live({ [evil]: [true, evil] })), environment: "#2 GH-3 :tada:" };
    const md = formatPlanMarkdown([plan]);
    const body = md.slice(COMMENT_MARKER.length);
    const shown = body.replace(/&#\d+;/g, ""); // what GitHub could still parse once entities are set aside
    for (const bad of ["`", "<!--", "@someone", "**x", "#1", ":rocket:", "#2", ":tada:"]) expect(shown).not.toContain(bad);
    expect(body).not.toContain("&#55357;");
    expect(body).toContain("&#128512;"); // the emoji as one code point, not two halves
    expect(body).toContain("### <code>&#35;2 GH-3 &#58;tada&#58;</code>");
    const rows = body.split("\n").filter((l) => l.includes("evil"));
    expect(rows).toHaveLength(1);
    expect(rows[0].split("|")).toHaveLength(6); // the name's pipe didn't add a column
  });

  it("leaves names a flag file can't hold out of drift (pull skips them and says why)", () => {
    const plan = diffEnvironment(wanted({}), live({ "tab\there": [true, null], " lead": [true, null] }));
    expect(plan.changes).toEqual([]);
  });

  it("stops Markdown emphasis, links and email links from names and values", () => {
    // Each form below was checked against GitHub's Markdown renderer.
    const plan = diffEnvironment(wanted({}), live({ __init__: [true, "https://evil.example/x"], _beta_: [true, "a@b.io www.x.io"] }));
    const md = formatPlanMarkdown([plan]);
    expect(md).toContain("<code>&#95;&#95;init&#95;&#95;</code>");
    expect(md).toContain("https&#58;//evil&#46;example/x");
    expect(md).toContain("a&#64;<wbr>b&#46;io www&#46;x&#46;io");
    expect(md).not.toMatch(/https:|www\.|@b|__/);
    expect(formatDrift([plan])).toContain('_beta_: Git says (not in Git), Flagsmith has on, "a@b.io www.x.io"');
  });

  it("can't start a workflow command in a log, from output or error messages", () => {
    const plan = { ...diffEnvironment(wanted({}), live({ a: [true, null] })), environment: "QA\n::warning::y" };
    expect(formatPlan([plan])).toContain('"QA\\n::warning::y":');
    expect(guardOutput("Missing environment QA\n::warning::y and\r::error::z")).toBe("Missing environment QA\n: :warning::y and\\r::error::z");
    expect(guardOutput("  ::notice::x")).toBe("  : :notice::x");
  });

  it("applies an archived flag's settings, and puts a summary line and notes up top", () => {
    const dev = { ...diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] })), environment: "Development" };
    const prod = diffEnvironment(
      wanted({ a: { enabled: true, value: null }, old: { archived: true, enabled: true, value: null } }),
      live({ a: [false, null], old: [false, null] }),
    );
    const md = formatPlanMarkdown([dev, prod], undefined, ["read-only note"]);
    expect(md).toContain("**3 changes**");
    expect(md).toContain("<code>Development</code>: 1 · <code>Production</code>: 2");
    expect(md).toContain("> read-only note");
    expect(md).toContain("| ~ | <code>old</code> | off, <code>null</code> | **on, <code>null</code>** |");
  });

  it("reports an archived flag missing from Flagsmith, without trying to create it", () => {
    const plan = diffEnvironment(wanted({ old: { archived: true, enabled: false, value: null } }), live({}));
    expect(plan.changes).toMatchObject([{ kind: "archived", flag: "old" }]);
    expect(countActions([plan])).toBe(0);
    expect(countDrift([plan])).toBe(1);
  });

  it("escapes flag names in the multivariate note", () => {
    const note = multivariateNote(["mv @octocat [x](https://evil.example) <img src=x> **b**"]);
    for (const bad of ["@octocat", "[x]", "https:", "<img", "**b"]) expect(note).not.toContain(bad);
    expect(note).toContain("<code>mv &#64;<wbr>octocat");
  });

  it("lists production first, so a comment cut short loses other environments' rows", () => {
    const dev = { ...diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] })), environment: "Development" };
    const prod = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] }));
    const md = formatPlanMarkdown([dev, prod]);
    expect(md.indexOf("### <code>Production</code>")).toBeLessThan(md.indexOf("### <code>Development</code>"));
    const drift = formatDriftMarkdown([dev, prod]);
    expect(drift.indexOf("### <code>Production</code>")).toBeLessThan(drift.indexOf("### <code>Development</code>"));
  });

  it("treats any production-like name as production: warning, and listed first", () => {
    const dev = { ...diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] })), environment: "Dev-b" };
    const dev2 = { ...dev, environment: "Dev-a" };
    const prod = { ...dev, environment: "Prod" };
    const md = formatPlanMarkdown([dev2, dev, prod]);
    expect(md).toContain("### <code>Prod</code> (production)");
    expect(md).toContain("A reviewer must approve");
    expect(md.indexOf("<code>Prod</code> (production)")).toBeLessThan(md.indexOf("### <code>Dev-a</code>"));
    expect(md.indexOf("### <code>Dev-a</code>")).toBeLessThan(md.indexOf("### <code>Dev-b</code>"));
  });

  it("errs towards production for the safety net: prefixes, digits, accents, full-width letters", () => {
    for (const name of ["Prod2", "ProdEU", "Production1", "prd01", "GoLive", "Live2", "LiveEU", "Produktion", "Producción", "\uff30roduction", "PRD"]) {
      expect(isProduction(name), name).toBe(true);
    }
    for (const name of ["Product Sandbox", "Products", "Non-Prod", "nonprod", "Preprod", "Pre Production EU", "Pre-Live", "NonLive", "Development", "QA"]) {
      expect(isProduction(name), name).toBe(false);
    }
  });

  it("says in the text plan when apply will stop on a missing environment", () => {
    const plan = { environment: "QA2", changes: [{ kind: "environment" as const, flag: "" as const, known: ["Production"] }] };
    expect(formatPlan([plan])).toContain("Apply will stop, changing nothing: Flagsmith has no environment named QA2.");
  });

  it("recognises production as a whole word, not a substring", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] }));
    const md = (environment: string) => formatPlanMarkdown([{ ...plan, environment }]);
    for (const name of ["Production", "prod-eu", "prd", "Live", "live-eu"]) expect(md(name)).toContain("(production)");
    for (const name of ["Non-Prod", "nonprod", "Preprod", "Pre-Prod", "Product Sandbox", "Development"]) expect(md(name)).not.toContain("(production)");
    const order = sortByEnvironment(["Production", "Non-Prod", "Development", "Preprod"].map((environment) => ({ environment })));
    expect(order.map((p) => p.environment)).toEqual(["Development", "Non-Prod", "Preprod", "Production"]);
  });

  it("shortens very long values for reading, but compares the full value", () => {
    const long = "x".repeat(20000);
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: long } }), live({ a: [true, long.slice(0, 19999) + "y"] }));
    expect(plan.changes).toHaveLength(1);
    const out = formatPlan([plan]);
    expect(out.length).toBeLessThan(600);
    expect(out).toContain("... (20000 characters)");
  });

  it("replaces the plan comment with a failure note when the plan can't run", () => {
    const md = planFailedMarkdown("Flagsmith GET https://x/api/v1/environment-document/ failed: no answer in 30 s\nmore");
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain("## FlagOps plan failed");
    expect(md).not.toContain("more");
  });

  it("says so when there is nothing to change", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [true, null] }));
    const md = formatPlanMarkdown([plan]);
    expect(md).toContain("No flag changes.");
    expect(md).not.toContain("approve");
  });

  it("lists unchanged environments on one line instead of a section each", () => {
    const changed = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] }));
    const same = { environment: "Staging", changes: [] };
    const md = formatPlanMarkdown([same, changed]);
    expect(md).toContain("**1 change** will be applied");
    expect(md).not.toContain("### <code>Staging");
    expect(md).toContain("No changes in: <code>Staging</code>.");
  });
});

describe("blast radius in the plan", () => {
  it("lists where each changed flag is used, but not untracked ones", () => {
    const plan = diffEnvironment(
      wanted({ cart: { enabled: true, value: 25 }, banner: { enabled: true, value: null } }),
      live({ cart: [true, 10], banner: [false, null], old: [true, null] }),
    );
    const refs = new Map([
      ["cart", [{ file: "src/cart.ts", line: 4 }]],
      ["banner", []],
    ]);
    const md = formatPlanMarkdown([plan], refs);
    expect(md).toContain("### Where these flags are used");
    expect(md).toContain("- <code>banner</code>: not found in code");
    expect(md).toContain("- <code>cart</code>: <code>src/cart&#46;ts&#58;4</code>");
    expect(md).not.toContain("<code>old</code>:");
    expect(formatPlan([plan], refs)).toContain("  cart: src/cart.ts:4");
  });
});

describe("drift", () => {
  it("reports changed, deleted and added flags from Git's point of view", () => {
    const plan = diffEnvironment(
      wanted({ cart: { enabled: true, value: 10 }, gone: { enabled: true, value: null } }),
      live({ cart: [true, 99], extra: [false, null] }),
    );
    expect(countDrift([plan])).toBe(3);
    const md = formatDriftMarkdown([plan]);
    expect(md.startsWith(DRIFT_MARKER)).toBe(true);
    expect(md).toContain("differs from the flag files in Git in **3 places**");
    expect(md).toContain("| <code>cart</code> | on, <code>10</code> | **on, <code>99</code>** | changed outside Git |");
    expect(md).toContain("| <code>gone</code> | on, <code>null</code> | **missing** | deleted outside Git |");
    expect(md).toContain("| <code>extra</code> | (not in Git) | **off, <code>null</code>** | added outside Git |");
    expect(formatDrift([plan])).toContain("cart: Git says on, 10, Flagsmith has on, 99 (changed outside Git)");
  });

  it("reports no drift when everything matches", () => {
    const plan = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [true, null] }));
    expect(countDrift([plan])).toBe(0);
    expect(formatDriftMarkdown([plan])).toContain("## No flag drift");
    expect(formatDrift([plan])).toBe("No drift: Flagsmith matches the flag files.");
  });
});

describe("sortByEnvironment", () => {
  it("puts development first and production last", () => {
    const names = ["Production", "Staging", "Development", "QA"].map((environment) => ({ environment }));
    expect(sortByEnvironment(names).map((p) => p.environment)).toEqual(["Development", "QA", "Staging", "Production"]);
  });
});

describe("countActions and formatPlan", () => {
  it("does not count untracked flags as actions", () => {
    const plan = diffEnvironment(
      wanted({ a: { enabled: true, value: null } }),
      live({ a: [false, null], old: [true, null] }),
    );
    expect(countActions([plan])).toBe(1);
    expect(formatPlan([plan])).toBe(
      [
        "Production:",
        "  ~ a: off -> on",
        "  ! old: in Flagsmith but not in YAML (left alone)",
        "",
        "1 change to apply.",
      ].join("\n"),
    );
  });
});

describe("variant weights", () => {
  const opts = (pairs: [string, number][]): LiveVariant[] => pairs.map(([key, percent], i) => ({ optionId: i + 1, key, percent, id: 100 + i }));
  const mvLive = (variants: LiveVariant[] | undefined, extra: object = {}): LiveFlags =>
    new Map([["btn", { enabled: true, value: "blue", stateId: 9, featureId: 5, multivariate: variants !== undefined, variants, ...extra }]]);
  const want = (variants?: Record<string, number>, value = "blue") => wanted({ btn: { enabled: true, value, ...(variants ? { variants } : {}) } });

  it("finds nothing when the weights match, and leaves weights alone without a variants key", () => {
    const live = mvLive(opts([["green", 30], ["red", 20]]));
    expect(diffEnvironment(want({ green: 30, red: 20 }), live).changes).toEqual([]);
    expect(diffEnvironment(want(), mvLive(opts([["green", 99]]))).changes).toEqual([]);
  });

  it("plans a weight change, with an option left out of YAML wanted at 0%", () => {
    const live = mvLive(opts([["green", 30], ["red", 20], ["teal", 5]]));
    const plan = diffEnvironment(want({ green: 40, red: 20 }), live);
    expect(plan.changes).toEqual([
      { kind: "variants", flag: "btn", before: { green: 30, red: 20, teal: 5 }, after: { green: 40, red: 20, teal: 0 }, stateId: 9, live: live.get("btn")!.variants },
    ]);
    expect(countActions([plan])).toBe(1);
    expect(changedFlags([plan])).toEqual(["btn"]);
    expect(formatPlan([plan])).toContain("  ~ btn: variants green 30% -> 40%, teal 5% -> 0%");
    expect(formatPlanMarkdown([plan])).toContain("| ~ | <code>btn</code> variants | <code>green</code> 30%, <code>teal</code> 5% | **<code>green</code> 40%, <code>teal</code> 0%** |");
    expect(formatDrift([plan])).toContain("btn: Git says variants green 40%, teal 0%, Flagsmith has variants green 30%, teal 5% (variant weights changed outside Git)");
    expect(formatDriftMarkdown([plan])).toContain("variant weights changed outside Git");
  });

  it("plans a value change and a weight change as two changes, in that order", () => {
    const plan = diffEnvironment(want({ green: 10 }, "black"), mvLive(opts([["green", 30]])));
    expect(plan.changes.map((c) => c.kind)).toEqual(["update", "variants"]);
  });

  it("shows decimals without float noise, and escapes option names in Markdown", () => {
    const plan = diffEnvironment(want({ "<b>@x</b>": 33.3 }), mvLive(opts([["<b>@x</b>", 0.1 + 0.2]])));
    expect(formatPlan([plan])).toContain("variants <b>@x</b> 0.3% -> 33.3%");
    const md = formatPlanMarkdown([plan]);
    expect(md).not.toContain("<b>");
    expect(md).toContain("&#64;<wbr>x");
  });

  it("reports option names Flagsmith doesn't have, and plans nothing for them", () => {
    const file = want({ green: 30, purple: 10 });
    const live = mvLive(opts([["green", 30], ["red", 20]]));
    expect(variantProblems(file, live)).toEqual([
      '"btn" in Production: no option "purple" in Flagsmith (it has: "green", "red"). FlagOps doesn\'t create options; add them in Flagsmith or fix the names in YAML.',
    ]);
    expect(diffEnvironment(file, live).changes).toEqual([]);
  });

  it("with read-only keys, flags an option name Flagsmith doesn't list instead of passing it quietly", () => {
    const live = mvLive(opts([["green", 30], ["red", 20]]), { variantsPartial: true });
    const plan = diffEnvironment(want({ green: 30, red: 20, nosuch: 10 }), live);
    expect(plan.changes[0]).toMatchObject({ kind: "variants", unseen: ["nosuch"] });
    expect(formatPlan([plan])).toContain("Flagsmith doesn't list nosuch in this environment: check the spelling; apply stops, changing nothing, if there is no such option");
    expect(formatPlanMarkdown([plan])).toContain("Flagsmith doesn't list <code>nosuch</code>");
    expect(formatDrift([plan])).toContain("or no option nosuch in Flagsmith");
  });

  it("drift reports options renamed in Flagsmith as drift, next to other changes", () => {
    const plan = { environment: "Production", changes: [{ kind: "badvariants" as const, flag: "btn", message: '"btn" in Production: no option "blue" in Flagsmith' }] };
    expect(formatDrift([plan])).toContain("variant options changed outside Git");
    expect(formatDriftMarkdown([plan])).toContain("variant options changed outside Git");
    expect(formatPlan([plan])).toContain('  ! "btn" in Production: no option "blue" in Flagsmith');
    expect(countActions([plan])).toBe(0);
  });

  it("reports variants for a flag that isn't multivariate, isn't in Flagsmith, or whose options can't be named", () => {
    expect(variantProblems(want({ green: 1 }), mvLive(undefined))[0]).toContain("it has no options (not multivariate)");
    expect(variantProblems(want({ green: 1 }), new Map())[0]).toContain("isn't in Flagsmith and FlagOps can't create its options");
    expect(variantProblems(want({}), new Map())).toEqual([]);
    expect(variantProblems(want({}), mvLive(undefined))).toEqual([]);
    expect(variantProblems(want({ green: 1 }), mvLive(undefined, { variantProblem: 'two options read as "5"' }))[0]).toContain('can\'t manage its variant weights: two options read as "5"');
    expect(variantProblems(want(), mvLive(undefined, { variantProblem: "x" }))).toEqual([]);
  });
});

describe("approval notes from the non-production list", () => {
  const changed = diffEnvironment(wanted({ a: { enabled: true, value: null } }), live({ a: [false, null] }));
  const env = (environment: string) => ({ ...changed, environment });
  const list = ["Development", "Staging"];
  const note = "Not in the non-production list, so these changes wait for a reviewer's approval.";

  it("warns on every changed environment outside the list, whatever its name", () => {
    const md = formatPlanMarkdown([env("Development"), env("staging"), env("QA"), env("Production")], undefined, [], list);
    const section = (name: string) => md.slice(md.indexOf(`### <code>${name}</code>`)).split("\n### ")[0];
    expect(section("QA")).toContain(note);
    expect(section("Production")).toContain(note);
    expect(section("Development")).not.toContain("[!WARNING]");
    expect(section("staging")).not.toContain("[!WARNING]"); // names match in any case, as --env does
    expect(md).not.toContain("Changes production.");
    // Heading and order stay name-based.
    expect(md).toContain("### <code>Production</code> (production)");
    expect(md).not.toContain("<code>QA</code> (production)");
    expect(md.indexOf("<code>Production</code> (production)")).toBeLessThan(md.indexOf("### <code>Development</code>"));
  });

  it("gives no warning to an environment without changes to apply", () => {
    const untracked = { ...diffEnvironment(wanted({}), live({ old: [true, null] })), environment: "QA" };
    expect(formatPlanMarkdown([untracked], undefined, [], list)).not.toContain("[!WARNING]");
    expect(formatPlan([untracked], undefined, { nonProduction: list })).not.toContain("approval");
  });

  it("keeps the name-based warning when no list is given", () => {
    const md = formatPlanMarkdown([env("QA"), env("Production")]);
    expect(md).toContain("> Changes production. A reviewer must approve before they apply.");
    expect(md.split("[!WARNING]")).toHaveLength(2); // only Production
  });

  it("says the same in the text plan, and nothing when apply prints it", () => {
    const text = formatPlan([env("Development"), env("QA")], undefined, { nonProduction: list });
    expect(text).toContain(`QA:\n  (${note})\n  ~ a: off -> on`);
    expect(text).toContain("Development:\n  ~ a: off -> on");
    const byName = formatPlan([env("QA"), env("Production")], undefined, {});
    expect(byName).toContain("Production:\n  (Changes production. A reviewer must approve before they apply.)");
    expect(byName).toContain("QA:\n  ~ a");
    expect(formatPlan([env("Production")])).not.toContain("approve");
  });
});

describe("planFailedMarkdown", () => {
  it("shows a long first line, such as the non-production list check, in full", () => {
    const reason = "No flag file for non-production environment(s) Staging: both apply jobs would fail after merge. " + "x".repeat(250) + " end";
    expect(planFailedMarkdown(reason)).toContain(" end</pre>");
  });
});

describe("drift hint for a missing flag file", () => {
  it("quotes an environment name that needs it in the --skip-env hint", () => {
    const plans = [{ environment: "Production EU", changes: [{ kind: "nofile" as const, flag: "" as const }] }];
    expect(formatDrift(plans)).toContain('leave it unmanaged with --skip-env "Production EU" (Action input skip-environments)');
    expect(formatDriftMarkdown(plans)).toContain("<code>--skip-env &#34;Production EU&#34;</code>");
  });
});

describe("variant weights with the other change kinds", () => {
  const mv: LiveFlags = new Map([
    ["btn", { enabled: true, value: "blue", stateId: 9, featureId: 5, multivariate: true, variants: [{ optionId: 1, key: "green", percent: 30, id: 100 }] }],
  ]);
  const weightOnly = (environment: string) => ({ ...diffEnvironment(wanted({ btn: { enabled: true, value: "blue", variants: { green: 50 } } }), mv), environment });

  it("marks an environment outside the non-production list whose only change is a weight", () => {
    const list = ["Development"];
    const md = formatPlanMarkdown([weightOnly("Development"), weightOnly("QA")], undefined, [], list);
    const section = (name: string) => md.slice(md.indexOf(`### <code>${name}</code>`)).split("\n### ")[0];
    expect(section("QA")).toContain("Not in the non-production list, so these changes wait for a reviewer's approval.");
    expect(section("QA")).toContain("| ~ | <code>btn</code> variants | <code>green</code> 30% | **<code>green</code> 50%** |");
    expect(section("Development")).not.toContain("[!WARNING]");
    const text = formatPlan([weightOnly("QA")], undefined, { nonProduction: list });
    expect(text).toContain("QA:\n  (Not in the non-production list, so these changes wait for a reviewer's approval.)\n  ~ btn: variants green 30% -> 50%");
  });

  it("reports a weight change and a missing flag file in one drift report", () => {
    const plans = [weightOnly("Production"), { environment: "Stage", changes: [{ kind: "nofile" as const, flag: "" as const }] }];
    expect(countDrift(plans)).toBe(2);
    expect(countActions(plans)).toBe(1);
    const text = formatDrift(plans);
    expect(text).toContain("btn: Git says variants green 50%, Flagsmith has variants green 30% (variant weights changed outside Git)");
    expect(text).toContain("(environment): Git says no flag file");
    const md = formatDriftMarkdown(plans);
    expect(md).toContain("| <code>btn</code> | variants <code>green</code> 50% |");
    expect(md).toContain("| (environment) | no flag file |");
  });
});
