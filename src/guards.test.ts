import { describe, expect, it } from "vitest";
import { checkLatestOnly, productionRefusal, type GitResult } from "./guards.js";
import type { EnvironmentPlan } from "./diff.js";

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const REF = "refs/heads/main";

// A fake git: answers by subcommand and records every call.
function fakeGit(answers: Partial<Record<"ls-remote" | "fetch" | "diff", GitResult>>) {
  const calls: string[][] = [];
  const git = (args: string[]): GitResult => {
    calls.push(args);
    const answer = answers[args[0] as "ls-remote" | "fetch" | "diff"];
    if (!answer) throw new Error(`unexpected git ${args.join(" ")}`);
    return answer;
  };
  return { git, calls };
}

describe("latest-only", () => {
  it("goes ahead without fetching when the run is for the branch tip", () => {
    const { git, calls } = fakeGit({ "ls-remote": { status: 0, stdout: `${SHA}\t${REF}\n` } });
    expect(checkLatestOnly(REF, SHA, "flags", git)).toEqual({ ok: true });
    expect(calls).toEqual([["ls-remote", "origin", REF]]);
  });

  it("goes ahead when the branch moved on but the flag files are the same", () => {
    const { git, calls } = fakeGit({
      "ls-remote": { status: 0, stdout: `${TIP}\t${REF}\n` },
      fetch: { status: 0 },
      diff: { status: 0 },
    });
    const d = checkLatestOnly(REF, SHA, "flags", git);
    expect(d.ok).toBe(true);
    expect(d.message).toMatch(/moved on to bbbbbbb, but its flag files are the same as in aaaaaaa/);
    expect(calls[1]).toEqual(["fetch", "--no-tags", "--depth=1", "origin", TIP]);
    expect(calls[2]).toEqual(["diff", "--quiet", SHA, "FETCH_HEAD", "--", "flags"]);
  });

  it("uses the exact ref, not another branch whose name ends in it", () => {
    // ls-remote sorts "a/refs/heads/main" first and would hand back its (old) commit.
    const { git, calls } = fakeGit({
      "ls-remote": { status: 0, stdout: `${SHA}	refs/heads/a/refs/heads/main
${TIP}	${REF}
` },
      fetch: { status: 0 },
      diff: { status: 1 },
    });
    expect(checkLatestOnly(REF, SHA, "flags", git).ok).toBe(false);
    expect(calls[1]).toContain(TIP);
    const only = fakeGit({ "ls-remote": { status: 0, stdout: `${SHA}	refs/heads/a/refs/heads/main
` } });
    expect(checkLatestOnly(REF, SHA, "flags", only.git).ok).toBe(false); // the branch itself is gone
  });

  it("refuses when the flag files changed on the branch since, and points to Run workflow", () => {
    const { git } = fakeGit({
      "ls-remote": { status: 0, stdout: `${TIP}\t${REF}\n` },
      fetch: { status: 0 },
      diff: { status: 1 },
    });
    const d = checkLatestOnly(REF, SHA, "flags", git);
    expect(d.ok).toBe(false);
    expect(d.message).toMatch(/This run is for aaaaaaa, but the flag files on main have changed since \(now bbbbbbb\)/);
    expect(d.message).toMatch(/Run workflow/);
  });

  it("refuses when ls-remote fails", () => {
    const { git } = fakeGit({ "ls-remote": { status: 128, stdout: "", stderr: "fatal: not a git repository" } });
    const d = checkLatestOnly(REF, SHA, "flags", git);
    expect(d.ok).toBe(false);
    expect(d.message).toMatch(/Couldn't check main for newer flag files.*latest-only: false/);
  });

  it("refuses when git can't run at all", () => {
    const { git } = fakeGit({ "ls-remote": { status: null, stdout: null } });
    expect(checkLatestOnly(REF, SHA, "flags", git).ok).toBe(false);
  });

  it("refuses when the branch no longer exists (ls-remote succeeds with no output)", () => {
    const { git } = fakeGit({ "ls-remote": { status: 0, stdout: "" } });
    const d = checkLatestOnly(REF, SHA, "flags", git);
    expect(d.ok).toBe(false);
    expect(d.message).toMatch(/does the branch still exist/);
  });

  it("refuses when the fetch fails, without running diff", () => {
    const { git, calls } = fakeGit({
      "ls-remote": { status: 0, stdout: `${TIP}\t${REF}\n` },
      fetch: { status: 128, stderr: "fatal: couldn't find remote ref\nmore" },
    });
    const d = checkLatestOnly(REF, SHA, "flags", git);
    expect(d.ok).toBe(false);
    expect(d.message).toBe("Couldn't compare the flag files with main (fatal: couldn't find remote ref). Set latest-only: false to skip this check.");
    expect(calls.map((c) => c[0])).toEqual(["ls-remote", "fetch"]);
  });

  it("refuses when diff fails for another reason (an unknown commit, say)", () => {
    const { git } = fakeGit({
      "ls-remote": { status: 0, stdout: `${TIP}\t${REF}\n` },
      fetch: { status: 0 },
      diff: { status: 128, stderr: "fatal: bad object" },
    });
    expect(checkLatestOnly(REF, SHA, "flags", git)).toEqual({
      ok: false,
      message: "Couldn't compare the flag files with main (fatal: bad object). Set latest-only: false to skip this check.",
    });
  });

  it("skips the check for refs that aren't branches, or without a commit", () => {
    const { git, calls } = fakeGit({});
    expect(checkLatestOnly("refs/tags/v1", SHA, "flags", git)).toEqual({ ok: true });
    expect(checkLatestOnly("refs/pull/3/merge", SHA, "flags", git)).toEqual({ ok: true });
    expect(checkLatestOnly(REF, "", "flags", git)).toEqual({ ok: true });
    expect(calls).toEqual([]);
  });

  it("keeps a branch name with slashes", () => {
    const { git } = fakeGit({ "ls-remote": { status: 0, stdout: "" } });
    expect(checkLatestOnly("refs/heads/release/v2", SHA, "flags", git).message).toMatch(/check release\/v2 /);
  });
});

describe("--no-production", () => {
  const change = { flag: "x", action: "update" } as unknown as EnvironmentPlan["changes"][number];
  const plan = (environment: string, changes: EnvironmentPlan["changes"] = [change]): EnvironmentPlan => ({ environment, changes });

  it("refuses when a planned environment looks like production, naming it", () => {
    const d = productionRefusal([plan("Development"), plan("Production EU"), plan("Staging")]);
    expect(d.ok).toBe(false);
    expect(d.message).toMatch(/^Production EU looks like production.*--no-production.*Nothing changed/);
  });

  it("names every production-like environment", () => {
    expect(productionRefusal([plan("prod"), plan("Production")]).message).toMatch(/^prod, Production looks like production/);
  });

  it("goes ahead when no planned environment looks like production", () => {
    expect(productionRefusal([plan("Development"), plan("Staging")])).toEqual({ ok: true });
    expect(productionRefusal([])).toEqual({ ok: true });
  });

  it("refuses a production-like environment even with no changes, so the result never depends on what changed", () => {
    const d = productionRefusal([plan("Development"), plan("Production", [])]);
    expect(d.ok).toBe(false);
    expect(d.message).toMatch(/^Production looks like production/);
  });
});
