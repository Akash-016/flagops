# Security model

FlagOps makes Git the record of every flag change, and makes production changes wait for a reviewer. Here is what holds that in place, and where it ends.

## Pull requests never see the admin key

A pull request runs its workflow files from its own branch, so anyone with write access can edit a workflow in a pull request and it runs before review. CODEOWNERS and branch protection only block the merge, not that run. So with the recommended setup, pull request workflows hold nothing that can change flags:

- `plan` and `drift` read flags with server-side environment keys. Flagsmith's Admin API rejects these keys (CI checks this), so they can't change flag settings. They can still do what a server-side SDK does, such as create identities and set traits, which can move users into segments. Treat them as secrets.
- The admin key is only an environment secret of the `non-production` and `production` GitHub Environments. Both accept deployments from `main` only, so a job started from a pull request or another branch can't get it. Don't also store it as a repository secret.
- To change flags, a change must reach `main`, through a pull request if branch protection requires one. Production also waits for a required reviewer.

## The production gate is only as strong as the review of workflow changes

Flagsmith organisation API keys can change every environment, so the `non-production` job holds a key that could change Production too; only its workflow file limits it to Development and Staging. Open-source Flagsmith can't scope an API key to some environments: [role-based access and scoped API keys](https://docs.flagsmith.com/system-administration/rbac) are paid features. With them, you can give the `non-production` job a key that has no Production permissions, so even a changed workflow couldn't touch Production through it. Someone who can merge a workflow change without review can remove that limit. Require approvals and code owner review for `.github/`, as in the [setup guide](setup-github.md#solo-or-team). A one-person repository, like the demo, can't require a second reviewer, so there the gate stops mistakes, not its owner.

## What a writer can still do

Read what the read-only keys can see: flag settings, segment rules and identity overrides (check whether yours hold user identifiers such as emails), and push to `main` if branch protection allows it. Use branch protection or a ruleset on `main`, and limit who can bypass it.

## Other points

- **Fork pull requests get no secrets.** The examples run only `validate` for forks and skip `plan`.
- **Drift is a backstop for what FlagOps manages.** A change to a flag's default on/off or value outside a reviewed merge, from the dashboard or from a misused key, shows up in the next drift check as an issue, archived flags included. Drift sees segment overrides on flags with a `segments` list and variant weights on flags with a `variants` list; it does not see identity overrides or segment rules. It reports environments with no flag file, but with read-only keys only those it has a key for. With read-only keys it also can't see whether a flag is archived; run drift with the admin key from a scheduled job on `main` to catch that.
- **Self-hosted runners belong on private repos.** On a public repo, a fork pull request can add a workflow that runs on the runner's machine. If you must (the [demo](https://github.com/Akash-016/flagops-demo) does, to reach a laptop), require approval for workflows from all outside contributors, and keep no other secrets on that machine: any job that reaches the runner can read them. If the runner's machine also hosts Flagsmith, as in the demo, a job on it can likely reach Flagsmith's database directly and skip every control above, so do this only for a demo.
- **Workflows can't approve pull requests.** `setup-github` turns off "Allow GitHub Actions to create and approve pull requests" and sets the `GITHUB_TOKEN` default permissions to read, so no workflow can approve a flags pull request in place of a person. If it can't read these settings, it asks you to check them by hand; if an organization or enterprise policy blocks the change, it stops with an error saying to change them there.
- **Don't apply locally once CI applies.** Nothing stops a local `flagops apply` and a CI apply from running at the same time, and the later one wins.
- **`stale` needs the admin key**, because only the Admin API reports when each flag last changed. Run it locally, not from pull requests.
