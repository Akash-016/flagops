# Setting up FlagOps

The long version of the [quick start](../README.md#quick-start). Setting up GitHub takes a few minutes with `setup-github`, or 45–90 minutes by hand.

- [Install](#install)
- [Start self-hosted Flagsmith](#start-self-hosted-flagsmith)
- [Create an Admin API key](#create-an-admin-api-key)
- [Optional: load demo data](#optional-load-demo-data)
- [Export your flags to YAML](#export-your-flags-to-yaml)
- [Write the workflows with `init`](#write-the-workflows-with-init)
- [Before `setup-github`](#before-setup-github)
- [Configure GitHub with `setup-github`](#configure-github-with-setup-github)
- [Solo or team](#solo-or-team)
- [Configure GitHub by hand](#configure-github-by-hand)
- [Runners and network](#runners-and-network)

## Install

Install the CLI once (Node 20 or later):

```bash
npm install -g https://github.com/Akash-016/flagops/archive/refs/tags/v1.tar.gz
flagops --version
```

This installs the latest v1 release from GitHub's release archive, with no git needed. To pin one release, use its tag, for example `.../archive/refs/tags/v1.6.1.tar.gz`. Don't use `npm install -g github:Akash-016/flagops#v1`: npm 10 installs a global git package as a link to a temporary clone, deletes the clone, and `flagops` then fails with "Cannot find module ... dist/cli.cjs".

You can also run each command as `npx https://github.com/Akash-016/flagops/archive/refs/tags/v1.tar.gz <command>` without installing, but npx downloads it again on every run.

## Start self-hosted Flagsmith

```bash
git clone https://github.com/Akash-016/flagops.git
cd flagops
docker compose up -d
```

Open http://localhost:8000, sign up, and create an organisation and a project.

## Create an Admin API key

Organisation Settings → API Keys → Create. Put it in a `.env` file at the top of your own repository, the one that will hold your `flags/` folder. Run `pull`, `init` and `setup-github` there: FlagOps reads `.env` from the current folder only, and never inside GitHub Actions. Never commit it (`init` adds it to `.gitignore`). For the demo data, put a copy in the `flagops` folder too.

```bash
FLAGSMITH_API_URL=http://localhost:8000/api/v1
FLAGSMITH_ADMIN_KEY=your-key
```

## Optional: load demo data

This adds 3 environments, 7 sample flags, 2 segments and a segment override. Run it in the `flagops` folder:

```bash
npm install
npm run seed
```

## Export your flags to YAML

In your own repository:

```bash
flagops pull
```

This writes one file per environment. A project created in the dashboard has Development and Production, so you get `flags/development.yaml` and `flags/production.yaml`; after the demo data, also `flags/staging.yaml`. If you later rename or delete an environment in Flagsmith, `pull` names the old file it left behind (`apply` stops while it is there); `pull --prune` deletes it. Edit one, then:

```bash
flagops plan     # what would change
flagops apply    # make the change (asks first)
```

## Write the workflows with `init`

Run this in the same repository, with the `.env` there. `init` and `setup-github` find the GitHub repository from `origin`; if `origin` isn't on GitHub, pass `--repo owner/name` to `setup-github`.

```bash
flagops init --reviewer your-teammate                 # teammate (leave out if you work alone)
flagops init --non-production "Development, Staging, QA"  # your own list (or --dir for another folder)
```

`init` writes the four [example workflows](../examples/workflows) into `.github/workflows/`, adjusted to your folder and non-production environments. Without `--non-production`, it takes the list from the flag files `pull` wrote: every environment whose name clearly says non-production (a word starting with dev, local, sandbox, test, qa, uat, stag, int, demo, preview, nonprod or preprod), development first. Any other name ("EUProd", "Main", "Customer") is left to the job that waits for approval, so an unusual production name is never guessed into the job without it. With no such flag files it uses `Development, Staging`. It prints the list, where it came from and what it left out. `validate` and `plan` fail if a listed name has no flag file, so run `pull` first, or fix the list.

`init` also writes `.github/CODEOWNERS`, only if none exists and `origin` is a GitHub repository, naming the repository owner and each `--reviewer` for `/.github/` (for an organization, a placeholder to fill in with `@org/team`, because GitHub ignores a bare `@org`). It adds `.env` to `.gitignore`, and prints the remaining steps with links to your repository's settings pages.

The listed non-production environments apply without approval; every other environment, including ones you add later, waits for a reviewer.

## Before `setup-github`

In a team, add each teammate to the repository with write access first, since GitHub only accepts collaborators as required reviewers. Then commit and push the files `init` wrote: after `setup-github` adds the ruleset, changes go through pull requests. Push `flags/` later, in a pull request, since a push to `flags/` on the default branch starts the apply workflow.

## Configure GitHub with `setup-github`

This uses the [GitHub CLI](https://cli.github.com) (`gh auth login` first, with admin rights on the repo):

```bash
flagops setup-github --create-keys --reviewer your-teammate
```

It shows its plan and asks before it changes anything on GitHub. With `--create-keys` it first reuses the read-only "flagops-ci" keys in Flagsmith when it can see them, and creates the rest, before it asks. Then it sets:

- the variable and both secrets;
- both environments, limited to the repository's default branch;
- the production reviewers, with self-review blocked;
- a ruleset on the default branch (see [Solo or team](#solo-or-team) for what it requires), with `validate` as a required check that only GitHub Actions can pass, so a commit status someone posts by hand doesn't count.

It also removes deployment branch policies other than the default branch from both environments, and names them in the plan; if it can't read them, the plan says so and it removes none.

When code owner review is on, it reads CODEOWNERS where GitHub does (`.github/CODEOWNERS`, then `CODEOWNERS`, then `docs/CODEOWNERS`, from the top of the repository) and warns if, by GitHub's rule that the last matching line wins, you are the only owner of the apply workflow, of CODEOWNERS itself, or of other files (`* @you`), because then nobody else can approve changes to them.

It also turns off "Allow GitHub Actions to create and approve pull requests" and sets the `GITHUB_TOKEN` default permissions to read, so no workflow can approve a flags pull request in place of a person. If it can't read these settings, it asks you to check them by hand; if an organization or enterprise policy blocks the change, it stops with an error saying to change them there.

Running it again updates the same settings instead of adding copies.

Left for you: run `init` first if you haven't (for `CODEOWNERS`), then open a pull request that adds `flags/`. In a team repository, list your reviewers in `CODEOWNERS` too, or nobody can approve your workflow changes. If admin bypass stays on, turn off "Allow administrators to bypass" on `production` once a teammate can approve.

## Solo or team

`setup-github` decides between two modes:

- **Team** if you name a teammate with `--reviewer` (a login with write access; a reviewer without it gets a note and doesn't count, since GitHub ignores their approval), or anyone else has write access to the repository. If it can't read the repository's collaborators, it also assumes a team.
- **Solo** only when nobody else can write. Then it asks for no approval and no code owner review, so you can still merge.

| | Solo | Team |
|---|---|---|
| Approvals on the default branch | 0 by default | 1 (`--approvals` changes the number; `--approvals 0` turns review off, with a note) |
| Code owner review | Off | On (off with `--approvals 0`) |
| Approval of the last push by someone else | Off | On (off with `--approvals 0`) |
| Admin bypass on Production | On | On, unless a `--reviewer` other than you can approve; then off |
| CODEOWNERS check | Skipped (no code owner review) | Warns if you are the only owner of the apply workflow, of CODEOWNERS, or of other files |

Admin bypass on Production stays on unless a `--reviewer` other than you can approve, so you are never locked out of it.

**Working alone.** Without `--reviewer`, production applies without a pause. With `--reviewer <your own login>`, production pauses and you release it as admin: admin bypass stays on, so you are never locked out. When a teammate joins, add them to the repository and run `setup-github` again with `--reviewer <teammate>` to require their approval.

## Configure GitHub by hand

- [ ] **Read-only keys.** In Flagsmith, create a server-side key for each environment (Environment settings → SDK Keys → Server-side). These can read flags but not change them.
- [ ] **Variable and secret.** Settings → Secrets and variables → Actions: add the variable `FLAGSMITH_API_URL` and the secret `FLAGSMITH_ENVIRONMENT_KEYS` (the server-side keys, separated by spaces). `plan` and `drift` use these.
- [ ] **Environments.** Settings → Environments: create `non-production` and `production`. For both, set Deployment branches to your default branch only and add the environment secret `FLAGSMITH_ADMIN_KEY`. For `production`, also add Required reviewers, turn on Prevent self-review, and turn off Allow administrators to bypass (on by default). Only `apply` uses the admin key. **Check your GitHub plan:** in private repositories, environments (with their secrets and branch limits) need GitHub Pro, Team or Enterprise, and required reviewers need Enterprise. On GitHub Free, use a public repository.
- [ ] **Ruleset.** Protect the default branch with a ruleset: require a pull request with at least one approval, require review from code owners, and make `validate` a required status check. `flagops init` writes a `CODEOWNERS` line for `/.github/`, so workflow changes (and `CODEOWNERS` itself) need review; in an organization, name a team (`@org/team`). A one-person repository can't approve its own pull requests, so use 0 approvals and no code owner review there (`setup-github` does this).
- [ ] **Flags in Git.** Run `flagops pull`, commit `flags/`, and open a pull request with one small change to see the plan comment.
- [ ] Read the [security model](security.md).

## Runners and network

The examples use GitHub's `ubuntu-latest` runners, which need Flagsmith on an address they can reach. If Flagsmith runs on a private network, use a [self-hosted runner](https://docs.github.com/en/actions/hosting-your-own-runners), preferably in a private repo on a plan that has environments and required reviewers (see **Environments** in [Configure GitHub by hand](#configure-github-by-hand)). On a public repo, follow the runner advice in the [security model](security.md#other-points). The [demo repo](https://github.com/Akash-016/flagops-demo) is public and runs Flagsmith on the maintainer's machine.
