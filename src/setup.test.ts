import { afterEach, describe, expect, it, vi } from "vitest";
import { FlagsmithClient, type ServerKey } from "./flagsmith.js";
import {
  codeOwnerReview,
  codeownersFor,
  codeownersOnlyMe,
  codeownersPattern,
  findCodeowners,
  stalePolicies,
  workflowPermissions,
  ensureServerKeys,
  otherWriters,
  planSetup,
  reviewMode,
  RULESET_NAME,
  runSetup,
  type Gh,
  type KeyClient,
  type SetupOptions,
  privateAddressWarning,
} from "./setup.js";

const options: SetupOptions = {
  repo: "o/r",
  apiUrl: "https://flagsmith.example.com/api/v1",
  adminKey: "ADMIN-SECRET",
  environmentKeys: ["ser.a", "ser.b"],
  reviewers: ["teammate"],
  approvals: 1,
  blockAdminBypass: true,
  solo: false,
};

// A fake gh: answers GET requests from \`state\`, records every call with its stdin.
type Policy = string | { id: number; name: string; type?: string };
function fakeGh(
  state: {
    rulesets?: { id: number; name: string }[];
    policies?: Policy[] | Record<string, Policy[]>; // one list for both environments, or one per environment
    fail?: string;
    branch?: string | null;
    collaborators?: unknown;
    workflow?: unknown; // the answer to GET actions/permissions/workflow
  } = {},
) {
  const calls: { args: string[]; input?: string }[] = [];
  const gh: Gh = (args, input) => {
    calls.push({ args, input });
    const path = args[0] === "api" ? args[5].split("?")[0] : "";
    if (state.fail && args.join(" ").includes(state.fail)) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    if (path === "repos/o/r" && args[2] === "GET") {
      return { status: 0, stdout: JSON.stringify(state.branch === null ? {} : { default_branch: state.branch ?? "main" }), stderr: "" };
    }
    if (path === "users/teammate") return { status: 0, stdout: JSON.stringify({ id: 77 }), stderr: "" };
    if (path.endsWith("/deployment-branch-policies") && args[2] === "GET") {
      const env = path.split("/")[4];
      const list = Array.isArray(state.policies) ? state.policies : (state.policies?.[env] ?? []);
      const policies = list.map((p, i) => (typeof p === "string" ? { id: i + 1, name: p } : p));
      return { status: 0, stdout: JSON.stringify({ branch_policies: policies }), stderr: "" };
    }
    if (path === "repos/o/r/actions/permissions/workflow" && args[2] === "GET") {
      return { status: 0, stdout: JSON.stringify(state.workflow ?? { default_workflow_permissions: "read", can_approve_pull_request_reviews: false }), stderr: "" };
    }
    if (path === "repos/o/r/collaborators") return { status: 0, stdout: JSON.stringify(state.collaborators ?? []), stderr: "" };
    if (path === "repos/o/r/rulesets" && args[2] === "GET") return { status: 0, stdout: JSON.stringify(state.rulesets ?? []), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { gh, calls };
}

const body = (c: { input?: string }) => JSON.parse(c.input ?? "{}");

describe("setup-github", () => {
  it("explains a plan that doesn't allow required reviewers", () => {
    const gh: Gh = (args) =>
      args.includes("repos/o/r/environments/production") && args[2] === "PUT"
        ? { status: 1, stdout: "", stderr: "gh: Please ensure the billing plan supports the required reviewers protection rule. (HTTP 422)" }
        : fakeGh().gh(args);
    const result = runSetup(planSetup(gh, options), () => {});
    expect(result.done).toBe(3);
    expect(result.failed).toContain("run again without --reviewer");
  });

  it("sets the variable, secrets, environments and ruleset, with secrets only on stdin", () => {
    const { gh, calls } = fakeGh();
    const result = runSetup(planSetup(gh, options), () => {});
    expect(result).toEqual({ done: 5 });

    expect(calls.some((c) => c.args.join(" ") === "variable set FLAGSMITH_API_URL --repo o/r --body https://flagsmith.example.com/api/v1")).toBe(true);
    const secrets = calls.filter((c) => c.args[0] === "secret");
    expect(secrets.map((c) => [c.args.join(" "), c.input])).toEqual([
      ["secret set FLAGSMITH_ENVIRONMENT_KEYS --repo o/r", "ser.a ser.b"],
      ["secret set FLAGSMITH_ADMIN_KEY --env non-production --repo o/r", "ADMIN-SECRET"],
      ["secret set FLAGSMITH_ADMIN_KEY --env production --repo o/r", "ADMIN-SECRET"],
    ]);
    // No secret ever appears in an argument list.
    for (const c of calls) expect(c.args.join(" ")).not.toMatch(/ADMIN-SECRET|ser\.a/);

    const prod = calls.find((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/environments/production")!;
    expect(body(prod)).toMatchObject({ reviewers: [{ type: "User", id: 77 }], prevent_self_review: true, deployment_branch_policy: { custom_branch_policies: true } });
    const nonProd = calls.find((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/environments/non-production")!;
    expect(body(prod).can_admins_bypass).toBe(false);
    // Solo: bypass is turned back on explicitly.
    const solo = fakeGh();
    runSetup(planSetup(solo.gh, { ...options, blockAdminBypass: false, solo: true }), () => {});
    const soloProd = solo.calls.find((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/environments/production")!;
    expect(body(soloProd).can_admins_bypass).toBe(true);
    expect(body(nonProd).reviewers).toBeUndefined();
    expect(body(nonProd).can_admins_bypass).toBeUndefined();
    expect(calls.filter((c) => c.args[2] === "POST" && c.args[5].endsWith("/deployment-branch-policies")).map(body)).toEqual([
      { name: "main", type: "branch" },
      { name: "main", type: "branch" },
    ]);

    const ruleset = calls.find((c) => c.args[2] === "POST" && c.args[5] === "repos/o/r/rulesets")!;
    const rules = body(ruleset).rules.map((r: { type: string }) => r.type);
    expect(rules).toEqual(["deletion", "non_fast_forward", "pull_request", "required_status_checks"]);
  });

  it("updates on a second run instead of adding copies", () => {
    const { gh, calls } = fakeGh({ rulesets: [{ id: 9, name: RULESET_NAME }], policies: ["main"] });
    expect(runSetup(planSetup(gh, options), () => {}).failed).toBeUndefined();
    expect(calls.some((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/rulesets/9")).toBe(true);
    expect(calls.some((c) => c.args[2] === "POST")).toBe(false);
  });

  it("stops at the first failure and explains GitHub's plan limit in plain words", () => {
    const { gh } = fakeGh({ fail: "environments/non-production" });
    const log: string[] = [];
    const result = runSetup(planSetup(gh, options), (l) => log.push(l));
    expect(result.done).toBe(2);
    expect(result.failed).toContain("need GitHub Pro, Team or Enterprise");
    expect(log.at(-1)).toContain("FAILED");
  });

  it("uses the repository's default branch, not a fixed main", () => {
    const { gh, calls } = fakeGh({ branch: "trunk" });
    const steps = planSetup(gh, options);
    expect(steps[2].title).toContain("deployments from trunk only");
    expect(steps[3].title).toContain("deployments from trunk only");
    expect(steps[4].title).toContain("on the default branch (trunk)");
    expect(runSetup(steps, () => {})).toEqual({ done: 5 });
    expect(calls.filter((c) => c.args[2] === "POST" && c.args[5].endsWith("/deployment-branch-policies")).map(body)).toEqual([
      { name: "trunk", type: "branch" },
      { name: "trunk", type: "branch" },
    ]);
    const ruleset = calls.find((c) => c.args[2] === "POST" && c.args[5] === "repos/o/r/rulesets")!;
    expect(body(ruleset).conditions.ref_name.include).toEqual(["~DEFAULT_BRANCH"]);

    // A re-run with the trunk policy already there adds nothing.
    const again = fakeGh({ branch: "trunk", policies: ["trunk"], rulesets: [{ id: 9, name: RULESET_NAME }] });
    expect(runSetup(planSetup(again.gh, options), () => {}).failed).toBeUndefined();
    expect(again.calls.some((c) => c.args[2] === "POST")).toBe(false);
  });

  it("stops before planning when GitHub doesn't name a default branch", () => {
    expect(() => planSetup(fakeGh({ branch: null }).gh, options)).toThrow(/didn't say which branch is the default/);
  });

  it("keeps the strict ruleset when a teammate can review", () => {
    const { gh, calls } = fakeGh();
    const steps = planSetup(gh, options);
    expect(steps[4].title).toBe(
      `Ruleset "${RULESET_NAME}" on the default branch (main): pull requests with 1 approval and code owner review, the "validate" check, no force-push or deletion`,
    );
    runSetup(steps, () => {});
    const pr = body(calls.find((c) => c.args[5] === "repos/o/r/rulesets" && c.args[2] === "POST")!).rules[2];
    expect(pr.parameters).toMatchObject({ required_approving_review_count: 1, require_code_owner_review: true, require_last_push_approval: true });
    // Only the GitHub Actions run can satisfy the check, not a status anyone posts by hand.
    const checks = body(calls.find((c) => c.args[5] === "repos/o/r/rulesets" && c.args[2] === "POST")!).rules[3];
    expect(checks.parameters.required_status_checks).toEqual([{ context: "validate", integration_id: 15368 }]);
  });

  it("warns when GitHub's runners can't reach the Flagsmith address", () => {
    for (const url of [
      "http://localhost:8000/api/v1",
      "http://127.0.0.1:8000/api/v1",
      "http://[::1]:8000/api/v1",
      "http://10.1.2.3/api/v1",
      "http://172.20.0.5/api/v1",
      "http://192.168.1.10:8000/api/v1",
      "http://flagsmith.local/api/v1",
      "http://host.docker.internal:8000/api/v1",
      "http://flagsmith:8000/api/v1",
    ]) {
      expect(privateAddressWarning(url), url).toMatch(/local or private address.*self-hosted runner/);
    }
    for (const url of ["https://flags.example.com/api/v1", "https://172.32.0.1/api/v1", "https://api.flagsmith.com/api/v1"]) {
      expect(privateAddressWarning(url), url).toBeUndefined();
    }
  });

  it("doesn't lock out a solo maintainer", () => {
    const { gh, calls } = fakeGh();
    const solo = { ...options, reviewers: [], blockAdminBypass: false, solo: true, approvals: 0 };
    const steps = planSetup(gh, solo);
    expect(steps[4].title).toBe(
      `Ruleset "${RULESET_NAME}" on the default branch (main): you're the only maintainer, so pull requests need no approval; add --reviewer <teammate> for real review. Also the "validate" check, no force-push or deletion`,
    );
    expect(runSetup(steps, () => {})).toEqual({ done: 5 });
    const pr = body(calls.find((c) => c.args[5] === "repos/o/r/rulesets" && c.args[2] === "POST")!).rules[2];
    expect(pr.parameters).toMatchObject({ required_approving_review_count: 0, require_code_owner_review: false, require_last_push_approval: false });
    const prod = calls.find((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/environments/production")!;
    expect(body(prod).can_admins_bypass).toBe(true); // solo: bypass stays on, so the owner can always release Production
  });

  it("keeps a solo maintainer's explicit --approvals but warns", () => {
    const { gh, calls } = fakeGh();
    const steps = planSetup(gh, { ...options, reviewers: [], blockAdminBypass: false, solo: true, approvals: 2 });
    expect(steps[4].title).toContain("pull requests with 2 approvals, no code owner review");
    expect(steps[4].title).toContain("Warning: you're the only maintainer and can't approve your own pull requests, so you may be unable to merge");
    expect(runSetup(steps, () => {})).toEqual({ done: 5 });
    const pr = body(calls.find((c) => c.args[5] === "repos/o/r/rulesets" && c.args[2] === "POST")!).rules[2];
    expect(pr.parameters).toMatchObject({ required_approving_review_count: 2, require_code_owner_review: false });
  });

  it("removes old deployment branch policies named in the plan and keeps the default branch one", () => {
    const { gh, calls } = fakeGh({
      policies: {
        "non-production": [{ id: 5, name: "main", type: "branch" }, { id: 6, name: "master", type: "branch" }, { id: 7, name: "*" }],
        production: [{ id: 8, name: "main" }, { id: 9, name: "main", type: "tag" }],
      },
    });
    const steps = planSetup(gh, options);
    expect(steps[2].title).toContain(`, remove old deployment branch policies "master", "*"`);
    expect(steps[3].title).toContain(`, remove old deployment branch policy "main" (tag)`);
    expect(runSetup(steps, () => {})).toEqual({ done: 5 });
    expect(calls.filter((c) => c.args[2] === "DELETE").map((c) => c.args[5])).toEqual([
      "repos/o/r/environments/non-production/deployment-branch-policies/6",
      "repos/o/r/environments/non-production/deployment-branch-policies/7",
      "repos/o/r/environments/production/deployment-branch-policies/9",
    ]);
    // The default branch policy was already there: nothing added.
    expect(calls.some((c) => c.args[2] === "POST" && c.args[5].endsWith("/deployment-branch-policies"))).toBe(false);
  });

  it("removes nothing when only the default branch policy exists, or the environment is new", () => {
    const again = fakeGh({ policies: ["main"] });
    const steps = planSetup(again.gh, options);
    expect(steps[2].title).not.toContain("remove");
    runSetup(steps, () => {});
    expect(again.calls.some((c) => c.args[2] === "DELETE")).toBe(false);

    // Plan-time read fails (environment not created yet): plan still works, nothing removed.
    const fresh = fakeGh({ fail: "GET -H Accept: application/vnd.github+json repos/o/r/environments/production/deployment-branch-policies" });
    const freshSteps = planSetup(fresh.gh, options);
    expect(freshSteps[3].title).not.toContain("remove");
  });

  it("removes only what the plan named, even if more appears before the run", () => {
    const state: { policies: Policy[] } = { policies: ["main", { id: 2, name: "master" }] };
    const { gh, calls } = fakeGh(state);
    const steps = planSetup(gh, options);
    state.policies.push({ id: 3, name: "release" });
    runSetup(steps, () => {});
    expect(calls.filter((c) => c.args[2] === "DELETE").map((c) => c.args[5].split("/").at(-1))).toEqual(["2", "2"]);
  });

  it("asks for code owner review only in team mode with approvals", () => {
    expect(codeOwnerReview({ solo: false, approvals: 1 })).toBe(true);
    expect(codeOwnerReview({ solo: false, approvals: 0 })).toBe(false);
    expect(codeOwnerReview({ solo: true, approvals: 2 })).toBe(false);
  });

  it("team repository with --approvals 0: no review in the ruleset, and the plan says so", () => {
    const { gh, calls } = fakeGh();
    const steps = planSetup(gh, { ...options, reviewers: [], blockAdminBypass: false, solo: false, approvals: 0 });
    expect(steps[4].title).toContain("pull requests need no approval and no code owner review (--approvals 0), although others can write here");
    runSetup(steps, () => {});
    const pr = body(calls.find((c) => c.args[5] === "repos/o/r/rulesets" && c.args[2] === "POST")!).rules[2];
    expect(pr.parameters).toMatchObject({ required_approving_review_count: 0, require_code_owner_review: false });
  });
});

describe("team or solo", () => {
  const collaborators = [
    { login: "Me", permissions: { admin: true, push: true } },
    { login: "reader", permissions: { pull: true, push: false } },
    { login: "writer", permissions: { push: true } },
    { login: "keeper", permissions: { push: false }, role_name: "maintain" },
  ];

  it("finds other people with write access or more, but not me or readers", () => {
    const { gh, calls } = fakeGh({ collaborators });
    expect(otherWriters(gh, "o/r", "me")).toEqual({ others: ["writer", "keeper"], writers: new Set(["me", "writer", "keeper"]) });
    expect(calls[0].args[5]).toBe("repos/o/r/collaborators?affiliation=all&per_page=100");
    expect(otherWriters(fakeGh({ collaborators: [collaborators[0], collaborators[1]] }).gh, "o/r", "me")).toEqual({ others: [], writers: new Set(["me"]) });
  });

  it("leaves out the writer set when the list may be cut short at 100", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ login: `u${i}`, permissions: { pull: true } }));
    expect(otherWriters(fakeGh({ collaborators: many }).gh, "o/r", "me")).toEqual({ others: [] });
  });

  it("reports why the collaborators couldn't be read", () => {
    const gh: Gh = () => ({ status: 1, stdout: "", stderr: "gh: Must have push access to view repository collaborators. (HTTP 403)" });
    const w = otherWriters(gh, "o/r", "me");
    expect(w.others).toEqual([]);
    expect(w.error).toContain("admin rights");
    expect(otherWriters(fakeGh({ collaborators: { message: "odd" } }).gh, "o/r", "me").error).toContain("didn't return a list");
  });

  it("team repository without --reviewer: 1 approval and code owner review, bypass stays on", () => {
    const mode = reviewMode("me", [], undefined, { others: ["writer"] });
    expect(mode).toMatchObject({ solo: false, blockAdminBypass: false, approvals: 1 });
    expect(codeOwnerReview(mode)).toBe(true);
    expect(mode.notes).toEqual(["Others can write to this repository (writer), so it is set up as a team repository: pull requests need 1 approval and code owner review."]);
  });

  it("honours an explicit --approvals 0 on a team repository, with a note", () => {
    const mode = reviewMode("me", [], 0, { others: ["writer"] });
    expect(mode).toMatchObject({ solo: false, approvals: 0 });
    expect(codeOwnerReview(mode)).toBe(false);
    expect(mode.notes.at(-1)).toContain("won't need anyone's review");
  });

  it("falls back to the team default when the collaborators can't be read", () => {
    const mode = reviewMode("me", [], undefined, { others: [], error: "you need admin rights" });
    expect(mode).toMatchObject({ solo: false, blockAdminBypass: false, approvals: 1 });
    expect(mode.notes[0]).toMatch(/^Couldn't read who else can write to the repository \(you need admin rights\), so assuming a team/);
  });

  it("solo repository: 0 approvals, no code owner review, bypass on", () => {
    const mode = reviewMode("me", ["ME"], undefined, { others: [] });
    expect(mode).toEqual({ solo: true, blockAdminBypass: false, approvals: 0, notes: [], teammates: [] });
    expect(codeOwnerReview(mode)).toBe(false);
  });

  it("a teammate reviewer means team and no admin bypass, without extra notes", () => {
    expect(reviewMode("me", ["@teammate"], undefined, { others: [] })).toEqual({ solo: false, blockAdminBypass: true, approvals: 1, notes: [], teammates: ["teammate"] });
    expect(reviewMode("me", ["teammate"], 3, { others: [], error: "403" })).toMatchObject({ solo: false, approvals: 3, notes: [] });
    expect(reviewMode("me", ["teammate"], undefined, { others: ["teammate"], writers: new Set(["me", "teammate"]) })).toMatchObject({ solo: false, blockAdminBypass: true, notes: [] });
  });

  it("doesn't count a reviewer without write access, so a solo owner isn't locked out", () => {
    const mode = reviewMode("me", ["bob"], undefined, { others: [], writers: new Set(["me"]) });
    expect(mode).toMatchObject({ solo: true, blockAdminBypass: false, approvals: 0, teammates: [] });
    expect(codeOwnerReview(mode)).toBe(false);
    expect(mode.notes).toEqual([
      "bob has no write access, so GitHub won't count their approval and won't accept them as a required reviewer: add them as a collaborator with write access first.",
    ]);
    // One with access still counts; the other is named in a note.
    const mixed = reviewMode("me", ["Bob", "carol", "me"], undefined, { others: ["Carol"], writers: new Set(["me", "carol"]) });
    expect(mixed).toMatchObject({ solo: false, blockAdminBypass: true, approvals: 1, teammates: ["carol"] });
    expect(mixed.notes).toHaveLength(1);
    expect(mixed.notes[0]).toMatch(/^Bob has no write access/);
  });

  it("keeps counting a reviewer when the collaborators couldn't be read, or the list was cut short", () => {
    expect(reviewMode("me", ["bob"], undefined, { others: [], error: "403" })).toMatchObject({ blockAdminBypass: true, teammates: ["bob"], notes: [] });
    expect(reviewMode("me", ["bob"], undefined, { others: [] })).toMatchObject({ solo: false, blockAdminBypass: true, teammates: ["bob"] });
  });
});

describe("codeownersOnlyMe", () => {
  it("names the paths only I own", () => {
    expect(codeownersOnlyMe("# Changes to workflows need review from:\n/.github/ @Me\n", "me")).toEqual([".github/workflows/flagops-apply.yml", ".github/CODEOWNERS"]);
    expect(codeownersOnlyMe("/.github/ @me\r\n.github/workflows/ me # inline comment\r\n", "ME")).toEqual([".github/workflows/flagops-apply.yml", ".github/CODEOWNERS"]);
  });

  it("warns for * @me: nobody else can approve any file", () => {
    expect(codeownersOnlyMe("* @me\n", "me")).toEqual([".github/workflows/flagops-apply.yml", ".github/CODEOWNERS", "flags/x.yaml"]);
    expect(codeownersOnlyMe("* @me\n/src/ @me\n", "me")).toHaveLength(3);
  });

  it("uses the last matching line", () => {
    // The later workflows line takes the teammate off the workflow file.
    expect(codeownersOnlyMe("/.github/ @me @bob\n/.github/workflows/ @me\n", "me")).toEqual([".github/workflows/flagops-apply.yml"]);
    // A later line with no owners leaves .github unowned: no "only me" warning there.
    expect(codeownersOnlyMe("/.github/ @me\n/.github/\n", "me")).toEqual([]);
    // A teammate on a later line fixes an earlier "only me".
    expect(codeownersOnlyMe("* @me\n* @me @bob\n", "me")).toEqual([]);
    expect(codeownersOnlyMe("/.github/ @me\n/.github/workflows/ @org/team\n", "me")).toEqual([".github/CODEOWNERS"]);
  });

  it("is empty when a teammate is listed, or no line covers the paths", () => {
    expect(codeownersOnlyMe("/.github/ @me @teammate\n", "me")).toEqual([]);
    expect(codeownersOnlyMe("# /.github/ @org/<your-team>\n", "me")).toEqual([]);
    expect(codeownersOnlyMe("", "me")).toEqual([]);
    expect(codeownersOnlyMe("/.githubx/ @me\n", "me")).toEqual([]);
    expect(codeownersOnlyMe("/src/ @me\n*.md @me\n", "me")).toEqual([]);
  });
});

describe("codeowners patterns", () => {
  const m = (pattern: string, file: string) => codeownersPattern(pattern).test(file);
  it("matches the common forms", () => {
    expect(m("*", "a/b/c.txt")).toBe(true);
    expect(m("/.github/", ".github/workflows/x.yml")).toBe(true);
    expect(m("/.github/", "sub/.github/x.yml")).toBe(false);
    expect(m(".github/", "sub/.github/x.yml")).toBe(true);
    expect(m("/.github/**", ".github/workflows/x.yml")).toBe(true);
    expect(m("*.yml", ".github/workflows/x.yml")).toBe(true);
    expect(m("*.yml", "flags/x.yaml")).toBe(false);
    expect(m("/.github/CODEOWNERS", ".github/CODEOWNERS")).toBe(true);
    expect(m(".github/CODEOWNERS", ".github/CODEOWNERS")).toBe(true);
    expect(m("CODEOWNERS", ".github/CODEOWNERS")).toBe(true);
    expect(m("/.github/workflows", ".github/workflows/x.yml")).toBe(true);
    expect(m("/.github/*", ".github/CODEOWNERS")).toBe(true);
    expect(m("/.github/*", ".github/workflows/x.yml")).toBe(false);
    expect(m("**/workflows/", ".github/workflows/x.yml")).toBe(true);
    expect(m(".git", ".github/x")).toBe(false);
  });

  it("reads owners, with an empty list for a line with no owners", () => {
    expect(codeownersFor("* @A @org/Team\n", "x")).toEqual(["a", "org/team"]);
    expect(codeownersFor("* @a\n/x\n", "x")).toEqual([]);
    expect(codeownersFor("/y @a\n", "x")).toEqual([]);
  });
});

describe("findCodeowners", () => {
  it("looks where GitHub does, in GitHub's order", () => {
    expect(findCodeowners((p) => ["CODEOWNERS", "docs/CODEOWNERS", ".github/CODEOWNERS"].includes(p))).toBe(".github/CODEOWNERS");
    expect(findCodeowners((p) => ["docs/CODEOWNERS", "CODEOWNERS"].includes(p))).toBe("CODEOWNERS");
    expect(findCodeowners((p) => p === "docs/CODEOWNERS")).toBe("docs/CODEOWNERS");
    expect(findCodeowners(() => false)).toBeUndefined();
  });
});

describe("stalePolicies", () => {
  it("has none for a new environment (404), and says when it couldn't check", () => {
    const notFound: Gh = () => ({ status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    expect(stalePolicies(notFound, "o/r", "production", "main")).toEqual({ stale: [] });
    const denied: Gh = () => ({ status: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" });
    const r = stalePolicies(denied, "o/r", "production", "main");
    expect(r.stale).toEqual([]);
    expect(r.error).toContain("admin rights");
    const garbled: Gh = () => ({ status: 0, stdout: "<html>", stderr: "" });
    expect(stalePolicies(garbled, "o/r", "production", "main").error).toContain("wasn't JSON");
  });

  it("puts the failure in the plan step and removes nothing", () => {
    const base = fakeGh({ policies: ["main", "master"] });
    const gh: Gh = (args, input) =>
      args[2] === "GET" && args[5]?.includes("environments/production/deployment-branch-policies") && !base.calls.some((c) => c.args[2] === "PUT")
        ? { status: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" }
        : base.gh(args, input);
    const steps = planSetup(gh, options);
    expect(steps[3].title).toContain("; couldn't check for old deployment branch policies (gh: Server Error (HTTP 500)), so none are removed");
    expect(steps[2].title).toContain(`remove old deployment branch policy "master"`);
    runSetup(steps, () => {});
    expect(base.calls.filter((c) => c.args[2] === "DELETE").map((c) => c.args[5])).toEqual(["repos/o/r/environments/non-production/deployment-branch-policies/2"]);
  });
});

// A fake Flagsmith client: keys per environment, records what it creates.
function fakeKeys(keys: Record<string, ServerKey[] | Error>) {
  const created: string[] = [];
  const client: KeyClient = {
    listServerKeys: async (env) => {
      const k = keys[env] ?? [];
      if (k instanceof Error) throw k;
      return k;
    },
    createServerKey: async (env, name) => {
      created.push(`${env}:${name}`);
      return `ser.new-${env}`;
    },
  };
  return { client, created };
}

const envs = [
  { name: "Development", api_key: "dev" },
  { name: "Production", api_key: "prod" },
];

describe("--create-keys", () => {
  it("reuses an existing flagops-ci key", async () => {
    const { client, created } = fakeKeys({
      dev: [{ name: "other", key: "ser.other" }, { name: "flagops-ci", key: "ser.dev", active: true }],
      prod: [{ name: "flagops-ci", key: "ser.prod" }],
    });
    expect(await ensureServerKeys(client, envs, "flagops-ci")).toEqual({ keys: ["ser.dev", "ser.prod"], reused: 2, created: 0, notes: [] });
    expect(created).toEqual([]);
  });

  it("creates a key when none exists", async () => {
    const { client, created } = fakeKeys({ dev: [{ name: "flagops-ci", key: "ser.dev" }], prod: [{ name: "other", key: "ser.other" }] });
    expect(await ensureServerKeys(client, envs, "flagops-ci")).toEqual({ keys: ["ser.dev", "ser.new-prod"], reused: 1, created: 1, notes: [] });
    expect(created).toEqual(["prod:flagops-ci"]);
  });

  it("creates a key, and says why, when the list leaves out the value or can't be read", async () => {
    const { client, created } = fakeKeys({ dev: [{ name: "flagops-ci" }], prod: new Error("404") });
    const result = await ensureServerKeys(client, envs, "flagops-ci");
    expect(result.keys).toEqual(["ser.new-dev", "ser.new-prod"]);
    expect(result.created).toBe(2);
    expect(result.notes[0]).toContain("not its value");
    expect(result.notes[1]).toContain("Couldn't list the keys");
    expect(created).toEqual(["dev:flagops-ci", "prod:flagops-ci"]);
  });

  it("skips inactive and expired keys", async () => {
    const { client } = fakeKeys({
      dev: [{ name: "flagops-ci", key: "ser.off", active: false }],
      prod: [{ name: "flagops-ci", key: "ser.old", expires_at: "2020-01-01T00:00:00Z" }],
    });
    const result = await ensureServerKeys(client, envs, "flagops-ci", Date.parse("2026-01-01"));
    expect(result).toMatchObject({ keys: ["ser.new-dev", "ser.new-prod"], reused: 0, created: 2 });
  });
});

describe("FlagsmithClient.listServerKeys", () => {
  afterEach(() => vi.unstubAllGlobals());
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });

  it("reads a plain list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([{ name: "flagops-ci", key: "ser.a" }])));
    expect(await new FlagsmithClient("https://f.example/api/v1", "x").listServerKeys("env")).toEqual([{ name: "flagops-ci", key: "ser.a" }]);
  });

  it("reads pages", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.includes("page=2")
        ? json({ next: null, results: [{ name: "b" }] })
        : json({ next: "https://f.example/api/v1/environments/env/api-keys/?page=2", results: [{ name: "a" }] }),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await new FlagsmithClient("https://f.example/api/v1", "x").listServerKeys("env")).toEqual([{ name: "a" }, { name: "b" }]);
    expect(fetch.mock.calls[0][0]).toBe("https://f.example/api/v1/environments/env/api-keys/");
  });
});

describe("Actions workflow permissions", () => {
  const workflowPuts = (calls: { args: string[]; input?: string }[]) =>
    calls.filter((c) => c.args[2] === "PUT" && c.args[5] === "repos/o/r/actions/permissions/workflow").map(body);

  it("turns off workflow approval of pull requests, keeping the token default", () => {
    const { gh, calls } = fakeGh({ workflow: { default_workflow_permissions: "read", can_approve_pull_request_reviews: true } });
    const notes: string[] = [];
    const steps = planSetup(gh, options, notes);
    expect(steps).toHaveLength(6);
    expect(steps[5].title).toContain('turn off "Allow GitHub Actions to create and approve pull requests"');
    expect(notes).toEqual([]);
    expect(runSetup(steps, () => {})).toEqual({ done: 6 });
    expect(workflowPuts(calls)).toEqual([{ default_workflow_permissions: "read", can_approve_pull_request_reviews: false }]);
  });

  it("adds no step when approval is off and the default is read, so a re-run changes nothing", () => {
    const { gh, calls } = fakeGh({ workflow: { default_workflow_permissions: "read", can_approve_pull_request_reviews: false } });
    const notes: string[] = [];
    const steps = planSetup(gh, options, notes);
    expect(steps).toHaveLength(5);
    expect(steps.some((st) => st.title.startsWith("Actions:"))).toBe(false);
    expect(notes).toEqual([]);
    runSetup(steps, () => {});
    expect(workflowPuts(calls)).toEqual([]);
  });

  it("sets a write default to read", () => {
    const { gh, calls } = fakeGh({ workflow: { default_workflow_permissions: "write", can_approve_pull_request_reviews: false } });
    const steps = planSetup(gh, options);
    expect(steps).toHaveLength(6);
    expect(steps[5].title).toContain("read access by default");
    runSetup(steps, () => {});
    expect(workflowPuts(calls)).toEqual([{ default_workflow_permissions: "read", can_approve_pull_request_reviews: false }]);
  });

  it("fixes both when approval is on and the default is write, ending at read and off", () => {
    const { gh, calls } = fakeGh({ workflow: { default_workflow_permissions: "write", can_approve_pull_request_reviews: true } });
    const steps = planSetup(gh, options);
    expect(steps).toHaveLength(7);
    runSetup(steps, () => {});
    expect(workflowPuts(calls)).toEqual([
      { default_workflow_permissions: "write", can_approve_pull_request_reviews: false },
      { default_workflow_permissions: "read", can_approve_pull_request_reviews: false },
    ]);
  });

  it("only adds a note when the permissions can't be read (404, 403, odd answer)", () => {
    const answers = [
      { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" },
      { status: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" },
      { status: 0, stdout: JSON.stringify({ enabled: true }), stderr: "" },
      { status: 0, stdout: "not json", stderr: "" },
    ];
    for (const answer of answers) {
      const fake = fakeGh();
      const gh: Gh = (args, input) => (args[5] === "repos/o/r/actions/permissions/workflow" ? (fake.calls.push({ args, input }), answer) : fake.gh(args, input));
      const notes: string[] = [];
      const steps = planSetup(gh, options, notes);
      expect(steps).toHaveLength(5);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("Couldn't read the repository's Actions workflow permissions");
      expect(notes[0]).toContain("Allow GitHub Actions to create and approve pull requests");
      expect(runSetup(steps, () => {}).failed).toBeUndefined();
      expect(workflowPuts(fake.calls)).toEqual([]);
    }
  });

  it("explains a refused change when an organization policy sets the permissions", () => {
    const fake = fakeGh({ workflow: { default_workflow_permissions: "read", can_approve_pull_request_reviews: true } });
    const gh: Gh = (args, input) =>
      args[2] === "PUT" && args[5] === "repos/o/r/actions/permissions/workflow" ? { status: 1, stdout: "", stderr: "gh: Conflict (HTTP 409)" } : fake.gh(args, input);
    const result = runSetup(planSetup(gh, options), () => {});
    expect(result.done).toBe(5);
    expect(result.failed).toContain("organization or enterprise policy");
  });

  it("reads the two fields", () => {
    const { gh } = fakeGh({ workflow: { default_workflow_permissions: "write", can_approve_pull_request_reviews: true, extra: 1 } });
    expect(workflowPermissions(gh, "o/r")).toEqual({ current: { default_workflow_permissions: "write", can_approve_pull_request_reviews: true } });
  });
});
