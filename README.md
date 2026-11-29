# FlagOps

[![CI](https://github.com/Akash-016/flagops/actions/workflows/ci.yml/badge.svg)](https://github.com/Akash-016/flagops/actions/workflows/ci.yml)

**Review every Flagsmith flag change in a pull request, and know when someone changes production by hand.**

Built for the WeMakeDevs × Flagsmith hackathon, **Track 3: Build on Open Source Flagsmith**.

On self-hosted Flagsmith, anyone with dashboard access can flip a production flag. There is no review step between a wrong click and your users, and no record in Git of what changed or why. Change requests and audit logs aren't in the open-source build; they come with Flagsmith's paid plans. FlagOps keeps your flags in YAML files in Git, one file per environment. Every pull request gets a comment with the plan, a merge applies it with Production waiting for a named reviewer, and a scheduled check opens an issue when Flagsmith drifts from Git. It ships as a CLI, a GitHub Action, and a one-command Docker setup.

![FlagOps posts the plan for a flag change on the pull request](docs/pr-comment.png)

## How it works

```mermaid
flowchart LR
  PR["Pull request edits flags/*.yaml"] --> Plan["validate + plan: comment on the PR"]
  Plan --> Merge["Review and merge"]
  Merge --> NonProd["apply: Development, Staging"]
  NonProd --> Wait["Production waits for a reviewer"] --> Prod["apply: Production"]
  Dash["Edit in the dashboard"] --> Drift["Scheduled drift check: opens an issue"]
```

| | |
|---|---|
| **Plan on every pull request** | A bot comments with a table of what will change, in which environment, and where in your code each changed flag is used. |
| **Apply on merge** | Development and Staging update first. Production waits until a named reviewer approves. |
| **Segment overrides** | Per-segment on/off and value, in priority order, reviewed like any other change: "beta users get the new search in Production" is a pull request. |
| **Catch drift** | A scheduled check opens an issue when a flag's on/off, value, variant weights or segment overrides in Flagsmith no longer match Git (someone used the dashboard), or an environment has no flag file, and closes it once fixed. |
| **Find stale flags** | Lists flags with the same setting in every environment for 30+ days, with the code to clean up. |
| **Validate offline** | Checks the files without an API key, so it runs safely on every pull request, forks included. |
| **Never deletes flags** | Flags missing from YAML are reported, not removed. |

## See it working

The [demo repo](https://github.com/Akash-016/flagops-demo) runs FlagOps against a real self-hosted Flagsmith:

- On v1.6.0: [a pull request changing Staging and Production](https://github.com/Akash-016/flagops-demo/pull/19), whose plan comment marks Production as waiting for approval, and [its apply run](https://github.com/Akash-016/flagops-demo/actions/runs/46209856182): Staging updated at once, and Production waited in its own job until the owner released it (the demo has one maintainer, so as admin: GitHub records "skipped"; see the demo README).
- Variant weights (v1.6.0): [a pull request A/B testing the seat map theme](https://github.com/Akash-016/flagops-demo/pull/20) with different weights per environment, [its apply run](https://github.com/Akash-016/flagops-demo/actions/runs/46236641319) (Production released the same way), and [the drift issue](https://github.com/Akash-016/flagops-demo/issues/21) opened when a weight was changed in the dashboard, closed by itself after `flagops apply` put it back.
- [Pull request turning on a flag in production](https://github.com/Akash-016/flagops-demo/pull/3), with the plan comment.
- [The apply run](https://github.com/Akash-016/flagops-demo/actions/runs/45822896350) for that merge. Development and Staging updated at once, and Production waited in its own job until the maintainer approved it (self-review was still allowed then; see the demo README).
- [A drift issue](https://github.com/Akash-016/flagops-demo/issues/2) FlagOps opened after a dashboard edit, and closed by itself once Git and Flagsmith matched again.
- Segment overrides: [a pull request giving beta testers the new search in Production](https://github.com/Akash-016/flagops-demo/pull/8), [its apply run](https://github.com/Akash-016/flagops-demo/actions/runs/46086054326), where Production waited in its own job (the demo has one maintainer, so the owner released it as admin; see the demo README), and [the drift issue](https://github.com/Akash-016/flagops-demo/issues/9) opened when the override was turned off outside Git, closed by itself after `flagops apply` put it back.
- [CI](https://github.com/Akash-016/flagops/actions/workflows/ci.yml) runs a full round trip against Flagsmith 2.200.0 and 2.295.2 in Docker on every push, multivariate weights included.

## Before you start

- **Self-hosted Flagsmith and an Admin API key** (Organisation Settings → API Keys → Create). No Flagsmith yet? `docker compose up -d` in a clone of this repo starts one on http://localhost:8000 ([details](docs/setup-github.md#start-self-hosted-flagsmith)).
- **Node 20 or later.** For `setup-github`, also the [GitHub CLI](https://cli.github.com), logged in (`gh auth login`) with admin rights on your repo.
- **Flagsmith reachable from the runners.** The example workflows use `ubuntu-latest`. On a private network, use a self-hosted runner ([runners](docs/setup-github.md#runners-and-network)).
- **A GitHub plan with environments.** In private repositories, environments need GitHub Pro, Team or Enterprise, and required reviewers need Enterprise. On GitHub Free, use a public repository.
- **Teammates added first.** In a team, give each teammate write access before `setup-github`, since GitHub only accepts collaborators as required reviewers.

## Quick start

Run steps 2 to 5 at the top of the repository that will hold your `flags/` folder.

1. Install the CLI once (Node 20 or later; see [Install](docs/setup-github.md#install)):
   ```bash
   npm install -g https://github.com/Akash-016/flagops/archive/refs/tags/v1.tar.gz
   ```
2. Create `.env` (FlagOps reads it from the current folder only, never in GitHub Actions; `init` adds it to `.gitignore`):
   ```bash
   FLAGSMITH_API_URL=http://localhost:8000/api/v1
   FLAGSMITH_ADMIN_KEY=your-key
   ```
   `localhost` is fine for the commands on your machine, but GitHub's runners can't reach it: for the workflows, Flagsmith needs a public address or a self-hosted runner. `setup-github` warns if the address is local or private.
3. Export your flags, one file per environment, and try a change locally:
   ```bash
   flagops pull                # flags/development.yaml, flags/production.yaml, ...
   flagops plan                # after editing a file: what would change
   flagops apply               # make the change (asks first)
   ```
4. Write the workflows and CODEOWNERS, push them, then set up GitHub:
   ```bash
   flagops init --reviewer your-teammate      # leave out --reviewer if you work alone
   git add .github .gitignore && git commit -m "Add FlagOps" && git push
   flagops setup-github --create-keys --reviewer your-teammate
   ```
5. Open a pull request that adds `flags/`. Don't push `flags/` straight to the default branch: that starts the apply workflow.

[docs/setup-github.md](docs/setup-github.md) explains each step, what `init` and `setup-github` change, and how to do the GitHub side by hand.

## Solo or team

`setup-github` sets up a team repository if you name a teammate with write access with `--reviewer`, if anyone else can write to the repository, or if it can't read the collaborators. Only when nobody else can write does it set up a solo one.

| | Solo | Team |
|---|---|---|
| Approvals on the default branch | 0 by default | 1 (change with `--approvals`) |
| Code owner review | Off | On (off with `--approvals 0`) |
| Admin bypass on Production | On | On, unless a `--reviewer` other than you can approve |
| CODEOWNERS (from `init`) | Not checked | Warns if you are the only owner of the apply workflow, CODEOWNERS or other files |

Working alone: without `--reviewer`, production applies without a pause; with `--reviewer <your own login>`, it pauses and you release it as admin. Details: [Solo or team](docs/setup-github.md#solo-or-team).

## Security model

Pull request workflows never hold the admin key: `plan` and `drift` read flags with server-side keys that Flagsmith's Admin API rejects, and the admin key lives only in the `non-production` and `production` GitHub Environments, which accept deployments from `main` only. The production gate is only as strong as the review of workflow changes, so require approvals and code owner review for `.github/`. `setup-github` also stops workflows from approving pull requests in place of a person. Read the full [security model](docs/security.md), including what a writer can still do and the advice on self-hosted runners.

## Reference

[docs/reference.md](docs/reference.md) has:

- [Commands](docs/reference.md#commands) and their options.
- [YAML format](docs/reference.md#yaml-format), with [archived flags](docs/reference.md#archived-flags), [segment overrides](docs/reference.md#segment-overrides) and [variant weights](docs/reference.md#variant-weights).
- [GitHub Action](docs/reference.md#github-action) inputs and the two-job apply.
- [How FlagOps uses Flagsmith](docs/reference.md#how-flagops-uses-flagsmith): every API endpoint it calls.
- [Limits](docs/reference.md#limits).

## FAQ

**Why not Flagsmith's own change requests?**
Change requests and audit logs aren't in the open-source build; they come with Flagsmith's paid plans ([pricing](https://www.flagsmith.com/pricing)). If you have them, use them. FlagOps gives self-hosted open-source users a review step, and it also puts flag changes in Git next to the code that uses them.

**Why not Terraform?**
Flagsmith has an official Terraform provider, and it's a good choice if you already run Terraform. FlagOps aims at teams that don't: `flagops pull` writes YAML from the flags you already have, with no import step and no state file to store and lock. The plan appears as a pull request comment and shows where each flag is used in your code. Drift and stale-flag reports are built in.

**How is this different from Flagsmith's Code References?**
[Code References](https://docs.flagsmith.com/managing-flags/code-references) shows, in the Flagsmith dashboard, where each flag is used. FlagOps uses the same idea for a different moment: in the pull request that changes a flag, before anything changes, next to the plan and the reviewer who approves it.

**What about segments and per-user overrides?**
Segment overrides are managed (see [YAML format](docs/reference.md#segment-overrides)), and so are multivariate weights. Segment rules, per-user overrides and multivariate options are left to Flagsmith. See [Limits](docs/reference.md#limits).

**Can someone bypass the review?**
Not to change flags in Flagsmith from a pull request: pull request workflows only get read-only keys, and the admin key is only available to `apply` jobs on `main`. Read-only keys can still do what a server-side SDK does, such as setting identity traits, which can move a user into a segment. Someone who can merge workflow changes without review can, so require reviews for `.github/`. Someone with dashboard access can still change flags, and the drift check reports changes to the flags FlagOps manages. See the [security model](docs/security.md).

**Will it delete my flags?**
No. Flags missing from the YAML are reported, never removed.

## Development

```bash
npm install
npm test           # unit tests (vitest)
                   # CI also runs a full round trip against Flagsmith in Docker: .github/workflows/ci.yml
npm run build      # type check + bundle to dist/
npm run dev -- plan   # run the CLI from source
```

## License

[MIT](LICENSE) © 2026 Akash V
