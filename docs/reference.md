# FlagOps reference

- [Commands](#commands)
- [YAML format](#yaml-format): [archived flags](#archived-flags), [segment overrides](#segment-overrides), [variant weights](#variant-weights)
- [GitHub Action](#github-action)
- [How FlagOps uses Flagsmith](#how-flagops-uses-flagsmith)
- [Limits](#limits)

## Commands

| Command | What it does |
|---|---|
| `flagops setup-github` | Set the GitHub side through the `gh` CLI: variable, secrets, environments, reviewers, ruleset (`--create-keys`, `--reviewer`, `--approvals`, `--repo`, `--project`, `--yes`). See [setup-github.md](setup-github.md) |
| `flagops init` | Write the four GitHub workflows, `.github/CODEOWNERS` and a `.gitignore` line for `.env`, and list the setup steps left (`--non-production`, `--branch`, `--reviewer`, `--dir`, `--force`) |
| `flagops validate` | Check the flag files without connecting to Flagsmith: schema, one file per environment, same flags in every file. `--non-production <names>` also checks the apply workflow's list (see [GitHub Action](#github-action)) |
| `flagops check` | Test the connection and list projects |
| `flagops pull` | Write each environment's flags to `flags/<environment>.yaml`. `--prune` deletes flag files whose environment Flagsmith no longer has; without it, `pull` lists them |
| `flagops plan` | Show what `apply` would change and where the changed flags are used in code. `--non-production <names>` checks the list and marks every other changed environment as waiting for approval |
| `flagops apply` | Make Flagsmith match the YAML. Asks first; `--yes` skips the question (CI) |
| `flagops drift` | Report differences between Flagsmith and YAML, including Flagsmith environments with no flag file. Exit code 2 means drift |
| `flagops stale` | List flags with the same setting everywhere, unchanged for `--days` (default 30). Archived, multivariate and `permanent`-tagged flags are skipped; flags with overrides are listed as "keep" |

`plan` and `drift` use read-only keys when `FLAGSMITH_ENVIRONMENT_KEYS` is set (server-side keys separated by spaces), and the admin key otherwise.

`plan` and `stale` search your code for each flag they list, `.env` files included. It prints only file and line number (`src/app.ts:12`), never the line itself, so values in those files stay out of the output.

`pull --prune` only deletes `.yaml`/`.yml` files that are valid flag files naming an environment Flagsmith doesn't have. It never touches other files and skips symbolic links. It refuses, deleting and writing nothing, when Flagsmith lists no environments for the project or when none of the flag files match one of its environments, since that usually means the wrong `--project`. Without `--prune`, `pull` says so instead of listing every file as stale.

`drift` reports a Flagsmith environment with no flag file as drift (exit code 2, and the drift issue), so a new or renamed environment doesn't go unmanaged. It doesn't check this with `--env`. To leave an environment unmanaged on purpose (a sandbox, say), name it with `--skip-env` (Action input `skip-environments`): for drift that may be a Flagsmith environment with no flag file, and the other environments are still checked. With read-only keys it only knows the environments it has keys for, so an environment without a key isn't reported.

Common options:

| Option | Commands | Meaning |
|---|---|---|
| `-p, --project <id or name>` | all but validate and init | Pick the project if there are several |
| `-d, --dir <dir>` | all | Folder with the flag files (default `flags`) |
| `-e, --env <name>` | plan, drift, apply | Only this environment; repeat for more |
| `--skip-env <name>` | plan, drift, apply | Leave this environment out; repeat for more |
| `-f, --format markdown` | plan, drift, stale | Markdown output (used for PR comments and issues) |
| `-o, --out <file>` | plan, drift, stale | Also write the output to a file |
| `--code <dir>` / `--no-code` | plan, stale | Where to search for flag usage, or don't search |
| `--days <n>` | stale | Days without a change (default 30) |
| `-y, --yes` | apply | Don't ask before applying |
| `--no-production` | apply | Refuse, changing nothing, if any planned environment looks like production (Action input `allow-production: "false"`) |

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

Every flag needs both `enabled` and `value`. `value` can be text, a whole number, `true`/`false`, or `null`. Flag names can be anything Flagsmith stores unchanged: up to 2000 characters, not empty, no control, invisible (zero-width space, soft hyphen, BOM) or text-direction characters, no leading or trailing spaces, and not `__proto__`. Text values go up to 20000 characters. FlagOps escapes names and values wherever they appear in Markdown, so they can't add formatting, links or mentions. Anything else stops every command with the exact place, including values Flagsmith would store differently (decimals, numbers above 2147483647, text with leading or trailing spaces as Python's `strip()` sees them) and misspelt keys, for example:

```
production.yaml is not a valid flag file:
  flags.max_cart_items: Unrecognized key: "vaule"
  flags.max_cart_items.value: missing (write value: null if the flag has no value)
```

**Every file must list the same flags.** A Flagsmith flag always exists in every environment, so a new flag goes into each file (with `enabled: false` where it should stay off). If it's missing from one, every command stops and says which file to fix.

If Flagsmith holds a flag whose name or value FlagOps can't write back unchanged (a name with a tab, say), `pull` leaves that flag out of every file, says why, and writes the rest. `plan` and `drift` leave such flags out too, since no flag file can hold them; rename them in Flagsmith to manage them. If only a flag's overrides can't be written (one uses a segment name that several segments share), `pull` writes the flag without `segments`, so its overrides stay unmanaged, and says so.

### Archived flags

Archived flags are marked `archived: true` and keep their settings, because Flagsmith still serves archived flags to SDKs. `flagops pull` writes this for you. `apply` and `drift` treat its settings like any other flag's, so a change to an archived flag is reviewed in a pull request, and a dashboard edit to one opens a drift issue. Archiving and unarchiving stay in the dashboard; `apply` never does either, and can't create a flag that is marked archived:

```yaml
  old_banner:
    archived: true
    enabled: false
    value: null
```

If a flag is archived on one side only (archived or unarchived in the dashboard, or deleted and recreated), `drift` with the admin key reports it, and `apply` stops without changing anything until you update the YAML or the dashboard.

### Segment overrides

Segment overrides give a flag a different setting for users in a segment. List them under `segments`, highest priority first (the first segment a user matches wins). The segments themselves, with their rules, live in Flagsmith; YAML names them, and each name must match exactly one segment:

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

### Variant weights

Variant weights of a multivariate flag are listed under `variants`: each option's value and the percentage of users who get it. The rest get the control value (`value`). `flagops pull` writes every option, 0% included:

```yaml
  checkout_button:
    enabled: true
    value: blue        # control value
    variants:
      green: 30
      red: 20
```

Percentages run from 0 to 100, decimals allowed, and add up to 100 at most. An option is named by its value as text, so an option with the number 5 is `"5"`. With a `variants` list, Git is the record for that flag's weights in that environment: `apply` sets every option's weight in one call, an option left out of the list gets 0%, and `drift` reports a weight changed in the dashboard. The options themselves belong to the whole project and stay in Flagsmith: FlagOps never creates or deletes one. If `variants` names an option the flag doesn't have, `apply` stops and says which, and so does `plan` with the admin key. `drift` reports it as drift (an option renamed or deleted in the dashboard), next to everything else. With read-only keys, `plan` marks a name the environment doesn't list and says apply will check it (see Limits). A flag with no `variants` key keeps its weights as set in Flagsmith, as before. If two options of a flag read as the same text (`5` and `"5"`) or one has no value, `pull` writes the flag without `variants` and says why. Segment overrides of a multivariate flag can carry weights of their own; FlagOps leaves those alone.

## GitHub Action

```yaml
- uses: Akash-016/flagops@<sha> # v1.5.1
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

**Apply in two jobs**, as in the [example](../examples/workflows/flagops-apply.yml). The first has `environment: non-production`, `environments: Development, Staging` and `allow-production: "false"`, so it refuses anything that looks like production. The second has `environment: production` and `skip-environments: Development, Staging`, so every other environment, including ones you add later, waits for a reviewer. Keep both lists the same (`flagops init --non-production` sets both, and the `non-production` input of the checks below): an environment skipped by the production job but missing from the non-production list is applied by neither job, and only drift would report it. All inputs, with defaults, are described in [`action.yml`](../action.yml).

**Check the list on pull requests.** The example plan and validate workflows pass the same list as `non-production: Development, Staging` (CLI: `--non-production`). Both then fail if a listed name has no flag file (renamed or removed, say `Staging` became `Stage`), since both apply jobs would fail after merge, or if a listed name looks like production. The plan comment then warns on every changed environment outside the list, since those wait for a reviewer, whatever their names. Without the input, the warning goes on production-like names.

`plan` and `drift` also accept `admin-key` if you don't set `environment-keys`, but then a pull request workflow holds the admin key.

The example workflows pin a commit (`Akash-016/flagops@<sha> # v1.5.1`, and `actions/checkout@<sha> # v5`); update it on purpose, like any other dependency. `@v1` also works and moves to each compatible release.

The Action is a prebuilt bundle (`dist/`), so it installs no packages; it only sets up Node. CI runs `validate`, `plan`, `drift` and `apply` through the Action on Linux against Flagsmith in Docker; the demo runs it on a Windows self-hosted runner.

The FlagOps Action runs `actions/setup-node` with Node 22, so later steps in the same job see Node 22 as `node`; put FlagOps in its own job, or run your own `setup-node` after it, if a later step needs another version.

## How FlagOps uses Flagsmith

FlagOps talks to the **Flagsmith Admin API** of a self-hosted instance, authenticated with an organisation API key (`Authorization: Api-Key ...`). In CI, `plan` and `drift` instead read each environment with a read-only server-side key (`X-Environment-Key: ser...`).

| Endpoint | Used by | For |
|---|---|---|
| `GET /environment-document/` | plan, drift (read-only keys) | One environment's name and every flag's on/off, value and variant weights |
| `GET /projects/` | all with the admin key | Find the project |
| `GET /environments/?project=<id>` | all with the admin key | List environments and their keys |
| `GET /projects/<id>/features/` | all with the admin key | Flag names, tags, archived state, multivariate options |
| `GET /environments/<key>/featurestates/` | pull, plan, drift, apply, stale | Each flag's on/off, value, variant weights and last change, per environment |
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
| `GET`, `POST /environments/<key>/api-keys/` | setup-github --create-keys | List and create the read-only server-side keys |

With read-only keys, segment overrides and their priorities come from the environment document too. Segment rules and per-user (identity) overrides are left alone.

## Limits

- Tested in CI against self-hosted Flagsmith 2.200.0 and 2.295.2.
- Segment rules and identity overrides are not managed.
- Multivariate options are made, changed and deleted in Flagsmith; YAML only sets their weights per environment. A flag without `variants` keeps the weights set in Flagsmith, and the plan comment says so whenever such a flag changes. Weights inside segment overrides are left alone.
- With read-only keys, an option with no weight record in an environment (Flagsmith deletes the record when an API call leaves the option out) can't be told apart from no option at all. `plan` and `drift` count it as 0% and say Flagsmith doesn't list it, so check the spelling; `apply`, with the admin key, stops if the option doesn't exist.
- Environments that use feature versioning (v2) can be planned and checked for drift (segment overrides included, with the admin key or read-only keys; CI tests this), but if a run would change one, `apply` stops before changing anything in any environment.
- An override and its order are separate calls, so if `apply` stops halfway, a new override can briefly sit at the end of the list. Run `apply` again.
- Once CI applies your flags, don't run `flagops apply` from your own machine: nothing stops a local apply and a CI apply from running at the same time, and the later one wins.
- `apply` never deletes flags. Flags removed from YAML are reported as "left alone".
- `apply` stops at the first failed change and lists what it did; there is no rollback. Run it again after fixing the cause.
- `apply` makes each environment match its whole flag file, not only the flags a merge changed. A dashboard change made since the last drift check is undone by the next apply. The example apply workflow writes the Production plan to the run summary before the approval, so the reviewer sees such a change first.
- The Production plan in the run summary is made before the approval. A dashboard change in Production between that plan and the approval is applied over too; the production job's log lists what it changed, and the next drift check would have reported it.
- `apply` refuses to run if the flag files on the branch have changed since the run's commit, so re-running an old workflow run can't put old flag files back (`latest-only: false` turns this off). Other newer commits don't block it.
- Rejecting the production deployment leaves Development and Staging applied and Git ahead of Production. Revert the pull request; otherwise the next drift check reports the difference and the next approved apply makes the rejected change.
- Creating a flag creates it in every environment, even with `--env`.
- Environment documents don't say whether a flag is archived, so with read-only keys, `plan` and `drift` compare archived flags' settings but can't see a flag archived or unarchived in the dashboard. The plan comment says so. Commands with the admin key notice, and `apply` stops with a message saying what to do.
- Flagsmith calls time out after 30 seconds (set `FLAGSMITH_TIMEOUT`, or the Action's `timeout` input, to 1-3600 seconds to change it). Reads are retried twice after a timeout or server error. A call that gets 429 (rate limited), read or write, waits for the `Retry-After` time (at most 30 seconds; 2, then 4 seconds if there is none) and tries again, twice at most. A change (PATCH) whose connection Flagsmith dropped is tried once more, since setting the same state twice is safe. Other writes are not retried; the error says to run `plan` to see what is left, then apply again.
- A new flag must be listed in every environment file, because Flagsmith creates each flag in every environment.
- Free Flagsmith organisations get one project; FlagOps works with one project per flags folder.
- `stale` uses Flagsmith's last-update time for each environment's flag state.
