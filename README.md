# FlagOps

[![CI](https://github.com/Akash-016/flagops/actions/workflows/ci.yml/badge.svg)](https://github.com/Akash-016/flagops/actions/workflows/ci.yml)

**Review every Flagsmith flag change in a pull request, and know when someone changes production by hand.**

Built for the WeMakeDevs × Flagsmith hackathon, **Track 3: Build on Open Source Flagsmith**.

![FlagOps posts the plan for a flag change on the pull request](docs/pr-comment.png)

## The problem

On self-hosted Flagsmith, anyone with dashboard access can flip a production flag. There is no review step between a wrong click and your users, and no record in Git of what changed or why. Over time, flags pile up that nobody dares to delete.

## What FlagOps does

Your flags live in YAML files in a Git repo, one file per environment. FlagOps keeps Flagsmith and those files in step:

| | |
|---|---|
| **Plan on every pull request** | A bot comments with a table of what will change, in which environment, and where in your code each changed flag is used. |
| **Apply on merge** | Development and Staging update first. Production waits until a named reviewer approves. |
| **Segment overrides** | Per-segment on/off and value, in priority order, reviewed like any other change: "beta users get the new search in Production" is a pull request. |
| **Catch drift** | A scheduled check opens an issue when a flag's on/off, value, variant weights or segment overrides in Flagsmith no longer match Git (someone used the dashboard), or an environment has no flag file, and closes it once fixed. |
| **Find stale flags** | Lists flags with the same setting in every environment for 30+ days, with the code to clean up. |
| **Validate offline** | Checks the files without an API key, so it runs safely on every pull request, forks included. |
| **Never deletes flags** | Flags missing from YAML are reported, not removed. |

It ships as a CLI, a GitHub Action, and a one-command Docker setup.

## See it working

The [demo repo](https://github.com/Akash-016/flagops-demo) runs FlagOps against a real self-hosted Flagsmith:

- [Pull request turning on a flag in production](https://github.com/Akash-016/flagops-demo/pull/3), with the plan comment.
- [The apply run](https://github.com/Akash-016/flagops-demo/actions/runs/45822896350) for that merge. Development and Staging updated at once, and Production waited in its own job until the maintainer approved it (self-review was still allowed then; see the demo README).
- [A drift issue](https://github.com/Akash-016/flagops-demo/issues/2) FlagOps opened after a dashboard edit, and closed by itself once Git and Flagsmith matched again.
- Segment overrides: [a pull request giving beta testers the new search in Production](https://github.com/Akash-016/flagops-demo/pull/8), [its apply run](https://github.com/Akash-016/flagops-demo/actions/runs/46086054326), where Production waited in its own job (the demo has one maintainer, so the owner released it as admin; see the demo README), and [the drift issue](https://github.com/Akash-016/flagops-demo/issues/9) opened when the override was turned off outside Git, closed by itself after `flagops apply` put it back.
- [CI](https://github.com/Akash-016/flagops/actions/workflows/ci.yml) runs a full round trip against Flagsmith in Docker on every push.

## Quick start

**1. Start self-hosted Flagsmith**

```bash
git clone https://github.com/Akash-016/flagops.git
cd flagops
docker compose up -d
```

Open http://localhost:8000, sign up, and create an organisation and a project.

**2. Create an Admin API key**

Organisation Settings → API Keys → Create. Put it in a `.env` file at the top of your own repository, the one that will hold your `flags/` folder. Run steps 4 and 5 there: FlagOps reads `.env` from the current folder only, and never inside GitHub Actions. Never commit it (`init` adds it to `.gitignore`). For step 3, put a copy in the `flagops` folder too.

```bash
FLAGSMITH_API_URL=http://localhost:8000/api/v1
FLAGSMITH_ADMIN_KEY=your-key
```

**3. Optional: load demo data** (3 environments, 7 sample flags, 2 segments and a segment override), in the `flagops` folder

```bash
npm install
npm run seed
```

**4. Export your flags to YAML**, in your own repository

```bash
npx github:Akash-016/flagops#v1 pull
```

This writes `flags/development.yaml`, `flags/staging.yaml` and `flags/production.yaml`. If you later rename or delete an environment in Flagsmith, `pull` names the old file it left behind (`apply` stops while it is there); `pull --prune` deletes it. Edit one, then:

```bash
npx github:Akash-016/flagops#v1 plan     # what would change
npx github:Akash-016/flagops#v1 apply    # make the change (asks first)
```

**5. Set up the GitHub Action for your team** (a few minutes with `setup-github`; 45–90 minutes by hand), in the same repository as step 4, with the `.env` there. `init` and `setup-github` find the GitHub repository from `origin`; if `origin` isn't on GitHub, pass `--repo owner/name` to `setup-github`.

```bash
npx github:Akash-016/flagops#v1 init --reviewer your-teammate                 # teammate (leave out if you work alone)
npx github:Akash-016/flagops#v1 init --non-production "Development, Staging, QA"  # your own list (or --dir for another folder)
```

`init` writes the four [example workflows](examples/workflows) into `.github/workflows/`, adjusted to your folder and non-production environments. Without `--non-production`, it takes the list from the flag files `pull` wrote in step 4: every environment that doesn't look like production, development first. With no flag files (or only production-like ones) it uses `Development, Staging`. It prints the list and where it came from. `validate` and `plan` fail if a listed name has no flag file, so run `pull` first, or fix the list. `init` also writes `.github/CODEOWNERS`, only if none exists and `origin` is a GitHub repository, naming the repository owner and each `--reviewer` for `/.github/` (for an organization, a placeholder to fill in with `@org/team`, because GitHub ignores a bare `@org`). It adds `.env` to `.gitignore`, and prints the steps below with links to your repository's settings pages. The listed non-production environments apply without approval; every other environment, including ones you add later, waits for a reviewer.

**Before `setup-github`:** in a team, add each teammate to the repository with write access first, since GitHub only accepts collaborators as required reviewers. Then commit and push the files `init` wrote: after `setup-github` adds the ruleset, changes go through pull requests. Push `flags/` later, in a pull request, since a push to `flags/` on the default branch starts the apply workflow.

**Or let FlagOps do the GitHub settings** with the [GitHub CLI](https://cli.github.com) (`gh auth login` first, with admin rights on the repo):

```bash
npx github:Akash-016/flagops#v1 setup-github --create-keys --reviewer your-teammate
```

It shows its plan and asks before changing anything. With `--create-keys` it reuses the read-only "flagops-ci" keys in Flagsmith when it can see them, and creates the rest. Then it sets the variable, both secrets, both environments limited to the repository's default branch, the production reviewers with self-review blocked, and a ruleset on the default branch. If you name a teammate with `--reviewer` (a login with write access; a reviewer without it gets a note and doesn't count, since GitHub ignores their approval), or anyone else has write access to the repository, the ruleset needs 1 approval and code owner review (`--approvals` changes the number; `--approvals 0` turns review off, with a note). If it can't read the repository's collaborators, it assumes a team: 1 approval and code owner review. Only when nobody else can write does it ask for no approval and no code owner review, so you can still merge. Admin bypass on Production stays on unless a `--reviewer` other than you can approve, so you are never locked out of it. When code owner review is on, it reads CODEOWNERS where GitHub does (`.github/CODEOWNERS`, then `CODEOWNERS`, then `docs/CODEOWNERS`, from the top of the repository) and warns if, by GitHub's rule that the last matching line wins, you are the only owner of the apply workflow, of CODEOWNERS itself, or of other files (`* @you`), because then nobody else can approve changes to them. It also removes deployment branch policies other than the default branch from both environments, and names them in the plan; if it can't read them, the plan says so and it removes none. Running it again updates the same settings instead of adding copies. Left for you: run `init` first if you haven't (for `CODEOWNERS`), then open a pull request that adds `flags/`.

**Working alone.** Without `--reviewer`, production applies without a pause. With `--reviewer <your own login>`, production pauses and you release it as admin: admin bypass stays on, so you are never locked out. When a teammate joins, add them to the repository and run `setup-github` again with `--reviewer <teammate>` to require their approval.

Or do it by hand:

- [ ] **Read-only keys.** In Flagsmith, create a server-side key for each environment (Environment settings → SDK Keys → Server-side). These can read flags but not change them.
- [ ] **Variable and secret.** Settings → Secrets and variables → Actions: add the variable `FLAGSMITH_API_URL` and the secret `FLAGSMITH_ENVIRONMENT_KEYS` (the server-side keys, separated by spaces). `plan` and `drift` use these.
- [ ] **Environments.** Settings → Environments: create `non-production` and `production`. For both, set Deployment branches to your default branch only and add the environment secret `FLAGSMITH_ADMIN_KEY`. For `production`, also add Required reviewers, turn on Prevent self-review, and turn off Allow administrators to bypass (on by default). Only `apply` uses the admin key. **Check your GitHub plan:** in private repositories, environments (with their secrets and branch limits) need GitHub Pro, Team or Enterprise, and required reviewers need Enterprise. On GitHub Free, use a public repository.
- [ ] **Ruleset.** Protect the default branch with a ruleset: require a pull request with at least one approval, require review from code owners, and make `validate` a required status check. `flagops init` writes a `CODEOWNERS` line for `/.github/`, so workflow changes (and `CODEOWNERS` itself) need review; in an organization, name a team (`@org/team`). A one-person repository can't approve its own pull requests, so use 0 approvals and no code owner review there (`setup-github` does this).
- [ ] **Flags in Git.** Run `flagops pull`, commit `flags/`, and open a pull request with one small change to see the plan comment.
- [ ] Read the [security model](#security-model).

The examples use GitHub's `ubuntu-latest` runners, which need Flagsmith on an address they can reach. If Flagsmith runs on a private network, use a [self-hosted runner](https://docs.github.com/en/actions/hosting-your-own-runners), preferably in a private repo on a plan that has environments and required reviewers (see **Environments** in step 5). On a public repo, follow the runner advice in the [security model](#security-model). The [demo repo](https://github.com/Akash-016/flagops-demo) is public and runs Flagsmith on the maintainer's machine.

## How FlagOps uses Flagsmith

FlagOps talks to the **Flagsmith Admin API** of a self-hosted instance, authenticated with an organisation API key (`Authorization: Api-Key ...`). In CI, `plan` and `drift` instead read each environment with a read-only server-side key (`X-Environment-Key: ser...`).

| Endpoint | Used by | For |
|---|---|---|
| `GET /environment-document/` | plan, drift (read-only keys) | One environment's name and every flag's on/off, value and variant weights |
| `GET /projects/` | all | Find the project |
| `GET /environments/?project=<id>` | all | List environments and their keys |
| `GET /projects/<id>/features/` | all | Flag names, tags, archived state, multivariate options |
| `GET /environments/<key>/featurestates/` | pull, plan, drift, stale | Each flag's on/off, value, variant weights and last change, per environment |
| `PATCH /environments/<key>/featurestates/<id>/` | apply | Change a flag's on/off and value |
| `POST /projects/<id>/features/` | apply | Create a flag that's new in YAML |
| `GET /projects/<id>/segments/` | pull, plan, drift, apply | Find segments by name |
| `GET /features/featurestates/?environment=<id>` | pull, plan, drift, apply | Segment override settings |
| `GET /features/feature-segments/?environment=<id>&feature=<id>` | pull, plan, drift, apply | Which segment each override is for, and its priority |
| `POST /environments/<key>/features/<id>/create-segment-override/` | apply | Add a segment override |
| `PATCH /features/featurestates/<id>/` | apply | Change a segment override, or a flag's variant weights |
| `DELETE /features/feature-segments/<id>/` | apply | Remove a segment override |
| `POST /features/feature-segments/update-priorities/` | apply | Put overrides in the order YAML lists them |
| `GET /projects/<id>/tags/` | stale | Skip flags tagged `permanent` |

With read-only keys, segment overrides and their priorities come from the environment document too. Segment rules and per-user (identity) overrides are left alone.

## Commands

| Command | What it does |
|---|---|
| `flagops setup-github` | Set the GitHub side through the `gh` CLI: variable, secrets, environments, reviewers, ruleset (`--create-keys`, `--reviewer`, `--approvals`, `--repo`, `--project`, `--yes`) |
| `flagops init` | Write the four GitHub workflows, `.github/CODEOWNERS` and a `.gitignore` line for `.env`, and list the setup steps left (`--non-production`, `--branch`, `--reviewer`, `--dir`, `--force`) |
| `flagops validate` | Check the flag files without connecting to Flagsmith: schema, one file per environment, same flags in every file. `--non-production <names>` also checks the apply workflow's list (below) |
| `flagops check` | Test the connection and list projects |
| `flagops pull` | Write each environment's flags to `flags/<environment>.yaml`. `--prune` deletes flag files whose environment Flagsmith no longer has; without it, `pull` lists them |
| `flagops plan` | Show what `apply` would change and where the changed flags are used in code. `--non-production <names>` checks the list and marks every other changed environment as waiting for approval |
| `flagops apply` | Make Flagsmith match the YAML. Asks first; `--yes` skips the question (CI) |
| `flagops drift` | Report differences between Flagsmith and YAML, including Flagsmith environments with no flag file. Exit code 2 means drift |
| `flagops stale` | List flags with the same setting everywhere, unchanged for `--days` (default 30) |

`plan` and `drift` use read-only keys when `FLAGSMITH_ENVIRONMENT_KEYS` is set (server-side keys separated by spaces), and the admin key otherwise.

`plan` and `stale` search your code for each flag they list, `.env` files included. It prints only file and line number (`src/app.ts:12`), never the line itself, so values in those files stay out of the output.

`pull --prune` only deletes `.yaml`/`.yml` files that are valid flag files naming an environment Flagsmith doesn't have. It never touches other files and skips symbolic links. It refuses, deleting and writing nothing, when Flagsmith lists no environments for the project or when none of the flag files match one of its environments, since that usually means the wrong `--project`. Without `--prune`, `pull` says so instead of listing every file as stale.

`drift` reports a Flagsmith environment with no flag file as drift (exit code 2, and the drift issue), so a new or renamed environment doesn't go unmanaged. It doesn't check this with `--env`. To leave an environment unmanaged on purpose (a sandbox, say), name it with `--skip-env` (Action input `skip-environments`): for drift that may be a Flagsmith environment with no flag file, and the other environments are still checked. With read-only keys it only knows the environments it has keys for, so an environment without a key isn't reported.

Common options:

| Option | Meaning |
|---|---|
| `-p, --project <id or name>` | Pick the project if there are several |
| `-d, --dir <dir>` | Folder with the flag files (default `flags`) |
| `-e, --env <name>` | Only this environment; repeat for more |
| `--skip-env <name>` | Leave this environment out; repeat for more |
| `-f, --format markdown` | Markdown output (used for PR comments and issues) |
| `--code <dir>` / `--no-code` | Where to search for flag usage, or don't search |

## YAML format

```yaml
environment: Production
flags:
  checkout_v2:
    enabled: false
    value: null
  max_cart_items:
    enabled: true
    value: 25
```

Every flag needs both `enabled` and `value`. `value` can be text, a whole number, `true`/`false`, or `null`. Flag names can be anything Flagsmith stores unchanged: up to 2000 characters, no control characters, no leading or trailing spaces. FlagOps escapes names and values wherever they appear in Markdown, so they can't add formatting, links or mentions. Anything else stops every command with the exact place, including values Flagsmith would store differently (decimals, numbers above 2147483647, text with leading or trailing spaces as Python's `strip()` sees them) and misspelt keys:

```
production.yaml is not a valid flag file:
  flags.max_cart_items: Unrecognized key: "vaule"
```

**Archived flags** are marked `archived: true` and keep their settings, because Flagsmith still serves archived flags to SDKs. `flagops pull` writes this for you. `apply` and `drift` treat its settings like any other flag's, so a change to an archived flag is reviewed in a pull request, and a dashboard edit to one opens a drift issue. Archiving and unarchiving stay in the dashboard; `apply` never does either, and can't create a flag that is marked archived:

```yaml
  old_banner:
    archived: true
    enabled: false
    value: null
```

If a flag is archived on one side only (archived or unarchived in the dashboard, or deleted and recreated), `drift` with the admin key reports it, and `apply` stops without changing anything until you update the YAML or the dashboard.

**Segment overrides** give a flag a different setting for users in a segment. List them under `segments`, highest priority first (the first segment a user matches wins). The segments themselves, with their rules, live in Flagsmith; YAML names them, and each name must match exactly one segment:

```yaml
  new_search:
    enabled: false
    value: null
    segments:
      - segment: beta_testers
        enabled: true
        value: null
      - segment: staff
        enabled: true
        value: "v2"
```

With a `segments` list, Git is the record: `apply` adds, changes, removes and reorders that flag's overrides to match, and `drift` reports any dashboard change to them, including a segment renamed or deleted in the dashboard. If a segment name in YAML matches no segment, or several, `plan` and `drift` show it, and `apply` leaves that flag's overrides alone (applying everything else) and then fails with the reason. `segments: []` means no overrides. A flag with no `segments` key keeps whatever overrides it has in Flagsmith, so files written before FlagOps managed overrides change nothing; `flagops pull` writes the list for every flag. Overrides can differ between environments.

If Flagsmith holds a flag whose name or value FlagOps can't write back unchanged (a name with a tab, say), `pull` leaves that flag out of every file, says why, and writes the rest. `plan` and `drift` leave such flags out too, since no flag file can hold them; rename them in Flagsmith to manage them. If only a flag's overrides can't be written (one uses a segment name that several segments share), `pull` writes the flag without `segments`, so its overrides stay unmanaged, and says so.

**Variant weights** of a multivariate flag are listed under `variants`: each option's value and the percentage of users who get it. The rest get the control value (`value`). `flagops pull` writes every option, 0% included:

```yaml
  checkout_button:
    enabled: true
    value: blue        # control value
    variants:
      green: 30
      red: 20
```

Percentages run from 0 to 100, decimals allowed, and add up to 100 at most. An option is named by its value as text, so an option with the number 5 is `"5"`. With a `variants` list, Git is the record for that flag's weights in that environment: `apply` sets every option's weight in one call, an option left out of the list gets 0%, and `drift` reports a weight changed in the dashboard. The options themselves belong to the whole project and stay in Flagsmith: FlagOps never creates or deletes one. If `variants` names an option the flag doesn't have, `plan`, `drift` and `apply` stop and say which. A flag with no `variants` key keeps its weights as set in Flagsmith, as before. If two options of a flag read as the same text (`5` and `"5"`) or one has no value, `pull` writes the flag without `variants` and says why. Segment overrides of a multivariate flag can carry weights of their own; FlagOps leaves those alone.

**Every file must list the same flags.** A Flagsmith flag always exists in every environment, so a new flag goes into each file (with `enabled: false` where it should stay off). If it's missing from one, every command stops and says which file to fix.

## GitHub Action

```yaml
- uses: Akash-016/flagops@v1
  with:
    command: plan            # validate, plan, apply or drift
    api-url: ${{ vars.FLAGSMITH_API_URL }}
    environment-keys: ${{ secrets.FLAGSMITH_ENVIRONMENT_KEYS }}   # plan, drift
    # admin-key: ${{ secrets.FLAGSMITH_ADMIN_KEY }}               # apply, from a GitHub Environment
    # environments: Production      # optional, comma-separated
```

| Command | Key | Result |
|---|---|---|
| `validate` | none | Checks the files offline |
| `plan` | `environment-keys` | Posts (and keeps updating) one plan comment on the pull request |
| `apply` | `admin-key` | Applies the YAML. Use two jobs (below) so production waits for approval |
| `drift` | `environment-keys` | Opens an issue on drift and closes it when Flagsmith matches Git again |

**Apply in two jobs**, as in the [example](examples/workflows/flagops-apply.yml). The first has `environment: non-production`, `environments: Development, Staging` and `allow-production: "false"`, so it refuses anything that looks like production. The second has `environment: production` and `skip-environments: Development, Staging`, so every other environment, including ones you add later, waits for a reviewer. Keep both lists the same (`flagops init --non-production` sets both, and the `non-production` input of the checks below): an environment skipped by the production job but missing from the non-production list is applied by neither job, and only drift would report it. All inputs, with defaults, are described in [`action.yml`](action.yml).

**Check the list on pull requests.** The example plan and validate workflows pass the same list as `non-production: Development, Staging` (CLI: `--non-production`). Both then fail if a listed name has no flag file (renamed or removed, say `Staging` became `Stage`), since both apply jobs would fail after merge, or if a listed name looks like production. The plan comment then warns on every changed environment outside the list, since those wait for a reviewer, whatever their names. Without the input, the warning goes on production-like names.

`plan` and `drift` also accept `admin-key` if you don't set `environment-keys`, but then a pull request workflow holds the admin key.

`@v1` moves to each compatible release. In jobs that hold the admin key, you can pin a commit instead (`Akash-016/flagops@<sha>`) and update it on purpose, like any other dependency.

The Action is a prebuilt bundle (`dist/`), so it installs no packages; it only sets up Node. CI runs `validate`, `plan`, `drift` and `apply` through the Action on Linux against Flagsmith in Docker; the demo runs it on a Windows self-hosted runner.

## Security model

FlagOps makes Git the record of every flag change, and makes production changes wait for a reviewer. Here is what holds that in place, and where it ends.

**Pull requests never see the admin key.** A pull request runs its workflow files from its own branch, so anyone with write access can edit a workflow in a pull request and it runs before review. CODEOWNERS and branch protection only block the merge, not that run. So with the recommended setup, pull request workflows hold nothing that can change flags:

- `plan` and `drift` read flags with server-side environment keys. Flagsmith's Admin API rejects these keys (CI checks this), so they can't change flag settings. They can still do what a server-side SDK does, such as create identities and set traits, which can move users into segments. Treat them as secrets.
- The admin key is only an environment secret of the `non-production` and `production` GitHub Environments. Both accept deployments from `main` only, so a job started from a pull request or another branch can't get it. Don't also store it as a repository secret.
- To change flags, a change must reach `main`, through a pull request if branch protection requires one. Production also waits for a required reviewer.

**The production gate is only as strong as the review of workflow changes.** Flagsmith organisation API keys can change every environment, so the `non-production` job holds a key that could change Production too; only its workflow file limits it to Development and Staging. Open-source Flagsmith can't scope an API key to some environments: [role-based access and scoped API keys](https://docs.flagsmith.com/system-administration/rbac) are paid features. With them, you can give the `non-production` job a key that has no Production permissions, so even a changed workflow couldn't touch Production through it. Someone who can merge a workflow change without review can remove that limit. Require approvals and code owner review for `.github/`, as in the [quick start](#quick-start). A one-person repository, like the demo, can't require a second reviewer, so there the gate stops mistakes, not its owner.

**What a writer can still do:** read what the read-only keys can see: flag settings, segment rules and identity overrides (check whether yours hold user identifiers such as emails), and push to `main` if branch protection allows it. Use branch protection or a ruleset on `main`, and limit who can bypass it.

**Other points:**

- **Fork pull requests get no secrets.** The examples run only `validate` for forks and skip `plan`.
- **Drift is a backstop for what FlagOps manages.** A change to a flag's default on/off or value outside a reviewed merge, from the dashboard or from a misused key, shows up in the next drift check as an issue, archived flags included. Drift sees segment overrides on flags with a `segments` list and variant weights on flags with a `variants` list; it does not see identity overrides or segment rules. It reports environments with no flag file, but with read-only keys only those it has a key for. With read-only keys it also can't see whether a flag is archived; run drift with the admin key from a scheduled job on `main` to catch that.
- **Self-hosted runners belong on private repos.** On a public repo, a fork pull request can add a workflow that runs on the runner's machine. If you must (the [demo](https://github.com/Akash-016/flagops-demo) does, to reach a laptop), require approval for workflows from all outside contributors, and keep no other secrets on that machine: any job that reaches the runner can read them. If the runner's machine also hosts Flagsmith, as in the demo, a job on it can likely reach Flagsmith's database directly and skip every control above, so do this only for a demo.
- **`stale` needs the admin key**, because only the Admin API reports when each flag last changed. Run it locally, not from pull requests.

## Limits

- Segment rules and identity overrides are not managed.
- Multivariate options are made, changed and deleted in Flagsmith; YAML only sets their weights per environment. A flag without `variants` keeps the weights set in Flagsmith, and the plan comment says so when its control value changes. Weights inside segment overrides are left alone.
- With read-only keys, an option with no weight record in an environment (Flagsmith deletes the record when an API call leaves the option out) can't be told apart from no option at all. `plan` and `drift` count it as 0%; `apply`, with the admin key, stops if the option doesn't exist.
- Environments that use feature versioning (v2) can be planned and checked for drift, but if a run would change one, `apply` stops before changing anything in any environment.
- An override and its order are separate calls, so if `apply` stops halfway, a new override can briefly sit at the end of the list. Run `apply` again.
- `apply` never deletes flags. Flags removed from YAML are reported as "left alone".
- `apply` stops at the first failed change and lists what it did; there is no rollback. Run it again after fixing the cause.
- `apply` makes each environment match its whole flag file, not only the flags a merge changed. A dashboard change made since the last drift check is undone by the next apply. The example apply workflow writes the Production plan to the run summary before the approval, so the reviewer sees such a change first.
- The Production plan in the run summary is made before the approval. A dashboard change in Production between that plan and the approval is applied over too; the production job's log lists what it changed, and the next drift check would have reported it.
- `apply` refuses to run if the flag files on the branch have changed since the run's commit, so re-running an old workflow run can't put old flag files back (`latest-only: false` turns this off). Other newer commits don't block it.
- Rejecting the production deployment leaves Development and Staging applied and Git ahead of Production. Revert the pull request; otherwise the next drift check reports the difference and the next approved apply makes the rejected change.
- Creating a flag creates it in every environment, even with `--env`.
- Environment documents don't say whether a flag is archived, so with read-only keys, `plan` and `drift` compare archived flags' settings but can't see a flag archived or unarchived in the dashboard. The plan comment says so. Commands with the admin key notice, and `apply` stops with a message saying what to do.
- Flagsmith calls time out after 30 seconds (set `FLAGSMITH_TIMEOUT`, or the Action's `timeout` input, to 1-3600 seconds to change it). Reads are retried twice after a timeout or server error. A call that gets 429 (rate limited), read or write, waits for the `Retry-After` time (at most 30 seconds; 2, then 4 seconds if there is none) and tries again, twice at most. Other writes are not retried.
- A new flag must be listed in every environment file, because Flagsmith creates each flag in every environment.
- Free Flagsmith organisations get one project; FlagOps works with one project per flags folder.
- `stale` uses Flagsmith's last-update time for each environment's flag state.

## FAQ

**Why not Flagsmith's own change requests?**
Change requests and audit logs aren't in the open-source build; they come with Flagsmith's paid plans ([pricing](https://www.flagsmith.com/pricing)). If you have them, use them. FlagOps gives self-hosted open-source users a review step, and it also puts flag changes in Git next to the code that uses them.

**Why not Terraform?**
Flagsmith has an official Terraform provider, and it's a good choice if you already run Terraform. FlagOps aims at teams that don't: `flagops pull` writes YAML from the flags you already have, with no import step and no state file to store and lock. The plan appears as a pull request comment and shows where each flag is used in your code. Drift and stale-flag reports are built in.

**How is this different from Flagsmith's Code References?**
[Code References](https://docs.flagsmith.com/managing-flags/code-references) shows, in the Flagsmith dashboard, where each flag is used. FlagOps uses the same idea for a different moment: in the pull request that changes a flag, before anything changes, next to the plan and the reviewer who approves it.

**What about segments and per-user overrides?**
Segment overrides are managed (see [YAML format](#yaml-format)), and so are multivariate weights. Segment rules, per-user overrides and multivariate options are left to Flagsmith. See [Limits](#limits).

**Can someone bypass the review?**
Not to change flags in Flagsmith from a pull request: pull request workflows only get read-only keys, and the admin key is only available to `apply` jobs on `main`. Read-only keys can still do what a server-side SDK does, such as setting identity traits, which can move a user into a segment (see the [security model](#security-model)). Someone who can merge workflow changes without review can, so require reviews for `.github/`. Someone with dashboard access can still change flags, and the drift check reports changes to the flags FlagOps manages. See the [security model](#security-model).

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
