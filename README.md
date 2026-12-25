# gh-actions-public

Public reusable GitHub Actions workflows for [byArcadia](https://github.com/byarcadia-app) projects.

This is the public counterpart to [`gh-actions`](https://github.com/byarcadia-app/gh-actions) (private). Workflows that need to be called from public repositories live here, since GitHub does not allow public repos to use reusable workflows from private repos.

## Reusable Workflows

| Workflow | Description |
|---|---|
| [quality-gate](#quality-gate) | One job that installs a pnpm repository and runs its gate, with an optional secret scan |
| [acknowledgements](#acknowledgements) | Write a Consumer App's licence list and skills on a Dependabot npm bump, and run its gate on the commit |
| [secrets-scan-on-pr](#secrets-scan-on-pr) | TruffleHog secret scan on pull requests |
| [secrets-scan-on-push](#secrets-scan-on-push) | TruffleHog secret scan on push to main |
| [sync-skill-to-hub](#sync-skill-to-hub) | Push a skill from source repo to hub via PR |

---

## quality-gate

One job: checkout, an optional [TruffleHog](https://github.com/trufflesecurity/trufflehog) scan of the branch's commits, pnpm and Node, `pnpm install --frozen-lockfile`, then the caller's commands. GitHub bills each job by the minute, rounded up, so a scan inside the gate's job costs no extra minute, where its own job costs at least one. A verified secret fails the job before any dependency is installed.

### Inputs

| Name | Description | Required | Default |
|------|-------------|----------|---------|
| `node-version` | Exact Node version for `actions/setup-node` | yes | — |
| `run` | The commands the gate runs after `pnpm install`, as one bash script | no | `pnpm check` |
| `fetch-depth` | Commits to fetch; `0` fetches the whole history | no | `1` |
| `timeout-minutes` | Minutes after which the job fails | no | `10` |
| `secrets-scan` | Scan the branch's commits before `pnpm install`, on `pull_request` and `workflow_dispatch`; needs `fetch-depth: 0` | no | `false` |
| `trufflehog-version` | TruffleHog container image tag | no | `3.88.28` |

pnpm's version comes from `packageManager` in the caller's `package.json`.

On `pull_request` the scan reads every commit between the pull request's base and head. A `workflow_dispatch` run names no pull request, so there the base is where the branch left the default branch.

TruffleHog reads commits newest first, by commit date, down to the branch's oldest one. After a merge of the default branch into the branch, commits of the default branch dated in between are read too, and a verified secret in one of them fails the scan. TruffleHog reads no diff of a merge commit, so it misses a secret that only a conflict resolution adds.

### Usage

The caller keeps `on:`, `concurrency`, `permissions` and the job's `if`, and pins a release tag's commit SHA, which Dependabot's `github-actions` ecosystem moves. A caller with `secrets-scan: true` needs no secrets-scan-on-pr workflow; secrets-scan-on-push still covers a direct push to `main`.

```yaml
name: Quality gate

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  check:
    name: Check
    # A draft runs nothing until it is ready. A squash merge lands on `main` with `(#NN)` in its
    # subject, and its pull request already ran the gate.
    if: ${{ !github.event.pull_request.draft && (github.event_name != 'push' || !contains(github.event.head_commit.message, '(#')) }}
    uses: byarcadia-app/gh-actions-public/.github/workflows/quality-gate.yaml@<sha> # v1.0.0
    with:
      node-version: "24.19.0"
      fetch-depth: 0
      secrets-scan: true
```

---

## acknowledgements

For a Consumer App, an app built on [`foundation`](https://github.com/byarcadia-app/foundation). A dependency bump changes files the app's gate holds to `node_modules`: the licence list, `skills-lock.json` and the skills a Package pins. On a Dependabot npm pull request this writes them, commits them to the branch and runs the app's gate on that commit. When they already match, it commits nothing.

Two jobs keep the write token away from the bumped packages. The first installs and runs them with a read-only token. The second installs nothing: it takes the files from the first, checks that they hold only what the bump may change, then commits, pushes and dispatches the gate. It pushes only while the branch stands at the commit the files were built from: when the branch has moved or was deleted, the job fails and the branch stays as it is.

### Inputs

| Name | Description | Required | Default |
|------|-------------|----------|---------|
| `node-version` | Exact Node version for `actions/setup-node` | yes | — |

pnpm's version comes from `packageManager` in the caller's `package.json`.

### Permissions

The calling job grants these, since a called workflow cannot raise what its caller gives it. Only the second job gets them.

| Permission | Used to |
|------------|---------|
| `contents: write` | push the commit to the pull request's branch |
| `actions: write` | dispatch the gate, which a push by `GITHUB_TOKEN` does not start |
| `statuses: write` | report the gate on the commit as pending, or as failed when the dispatch fails |

### What the app holds

- The scripts `acknowledgements`, which writes `assets/acknowledgements/licences.json`, and `skills:sync`, which writes `skills-lock.json`, `.agents/skills/` and `.claude/skills/`.
- A `quality-gate.yaml` workflow with a `workflow_dispatch` trigger, which reports its verdict on the commit as the `Quality gate / Check` status. To scan the commit for secrets, it calls [quality-gate](#quality-gate) at the same release as this workflow, with `secrets-scan: true` and `fetch-depth: 0`.
> **Note** for a repository whose push workflows must run after every merge: the commit this workflow writes carries `[skip ci]`. With the repository's `squash_merge_commit_message` set to `COMMIT_MESSAGES`, the squash merge takes it to `main`, where no push workflow starts, a secrets scan included. `PR_BODY` or `BLANK` prevents that.

### Usage

The caller keeps `on:`, `concurrency`, `permissions` and the job's `if`, and pins a release tag's commit SHA, which Dependabot's `github-actions` ecosystem moves. The workflow reads the pull request from the event, so `pull_request` is the only trigger it works with.

```yaml
name: Acknowledgements

on:
  pull_request:
    types: [opened, synchronize, reopened]

concurrency:
  group: ${{ github.workflow }}-${{ github.head_ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  bump:
    name: Bump
    # The actor, not the author: whoever pushes to the branch by hand writes the files by hand.
    if: ${{ github.actor == 'dependabot[bot]' && startsWith(github.head_ref, 'dependabot/npm_and_yarn/') }}
    permissions:
      contents: write
      actions: write
      statuses: write
    uses: byarcadia-app/gh-actions-public/.github/workflows/acknowledgements.yaml@<sha> # vX.Y.Z
    with:
      node-version: "24.22.1"
```

---

## secrets-scan-on-pr

Runs [TruffleHog](https://github.com/trufflesecurity/trufflehog) against PR commits to detect verified secrets. It reads every commit between the pull request's base and head, whatever its date (`--branch`, with a `--since-commit` it works out), and one commit more. It takes that range from the pull request, so it runs on `pull_request`, and it fails on a fork's pull request under `pull_request_target`. After a merge of the default branch, commits of the default branch dated in between are read too, and a verified secret in one of them fails the scan. TruffleHog reads no diff of a merge commit, so it misses a secret that only a conflict resolution adds. Two-pass approach: first generates GitHub annotations, then fails the check if any verified secrets are found, or if TruffleHog logs `encountered errors during scan`, as when it finds no repository to read. A missing or damaged git object is not logged that way, and the check passes on it. TruffleHog stays at the image's version: `--no-update` is always passed, so `extra-args` leaves it out. It also leaves out `--since-commit` and `--branch`, which the scan passes and TruffleHog refuses twice. With `--exclude-globs` there, a commit to stop at that touches only excluded files is not seen, and the scan reads the whole history.

### Inputs

| Name | Description | Required | Default |
|------|-------------|----------|---------|
| `trufflehog-version` | TruffleHog container image tag | no | `3.88.28` |
| `extra-args` | Additional TruffleHog CLI arguments | no | `""` |

### Usage

```yaml
name: Secrets scan

on:
  pull_request:

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  scan:
    uses: byarcadia-app/gh-actions-public/.github/workflows/secrets-scan-on-pr.yaml@main
```

---

## secrets-scan-on-push

Runs [TruffleHog](https://github.com/trufflesecurity/trufflehog) on push to scan only new commits (using `--since-commit`). A pushed commit can be dated before the previous tip, as after a merge of the default branch. The scan then reads back past it, along with older commits dated in between, and a verified secret in one of those fails it. TruffleHog reads no diff of a merge commit, so it misses a secret that only a conflict resolution adds. The first push of a branch or tag has no previous commit, so it scans the whole history of what was pushed (`--branch=HEAD`). Fails if any verified secrets are found, or if TruffleHog cannot read the pushed commits, as after a force push. TruffleHog stays at the image's version: `--no-update` is always passed, so `extra-args` leaves it out. It also leaves out `--branch`, which a first push passes and TruffleHog refuses twice. With `--exclude-globs` there, a commit to stop at that touches only excluded files is not seen, and the scan reads the whole history.

### Inputs

| Name | Description | Required | Default |
|------|-------------|----------|---------|
| `trufflehog-version` | TruffleHog container image tag | no | `3.88.28` |
| `extra-args` | Additional TruffleHog CLI arguments | no | `""` |

### Usage

```yaml
name: Secrets scan on push

on:
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  scan:
    uses: byarcadia-app/gh-actions-public/.github/workflows/secrets-scan-on-push.yaml@main
```

---

## sync-skill-to-hub

PUSH-based workflow that syncs a skill directory from a source repository to [hub](https://github.com/byarcadia-app/hub). Creates or updates a pull request in the target repository when changes are detected.

Source repos (e.g. `plutus`, `aether-ui`) maintain their own Claude Code skills in `skills/`. The `hub` repo aggregates all skills into one registry. This workflow automates the sync — on every push to `skills/**` it copies the skill to hub and opens a PR.

### Inputs

| Name | Description | Required | Default |
|------|-------------|----------|---------|
| `skill-name` | Skill name (kebab-case, e.g. `aether-setup`) | yes | — |
| `skill-path` | Path to skill directory in the source repo | yes | — |
| `source-ref` | Source repo ref to checkout (empty = default branch) | no | `""` |
| `target-repo` | Target hub repository (`owner/repo`) | no | `byarcadia-app/hub` |
| `target-branch` | Target hub base branch | no | `main` |
| `target-skills-path` | Directory in hub where skills live | no | `skills` |
| `format-command` | Format command to run on synced skill (empty to skip) | no | `deno fmt` |
| `pr-labels` | Comma-separated labels to add to the PR | no | `""` |

### Secrets

| Name | Description | Required |
|------|-------------|----------|
| `target-repo-token` | Token with write access to the target hub repo | yes |

### Outputs

| Name | Description |
|------|-------------|
| `changed` | Whether changes were detected (`true`/`false`) |
| `pr-number` | PR number (empty if no PR created) |
| `pr-url` | PR URL (empty if no PR created) |

### How it works

1. Validates inputs (kebab-case name, path traversal protection)
2. Checks out both source and target (hub) repos
3. Replaces the skill directory (`skills/<name>/`) with source contents
4. Runs format command (default: `deno fmt`) on synced files
5. If changes detected: commits, force-pushes to `sync/skill-<name>` branch
6. Creates a new PR or reuses existing one on that branch
7. Applies labels if configured

### Usage

#### Basic — single skill

```yaml
name: Sync skills to hub

on:
  push:
    branches: [main]
    paths:
      - "skills/**"
  workflow_dispatch:

jobs:
  my-skill:
    uses: byarcadia-app/gh-actions-public/.github/workflows/sync-skill-to-hub.yaml@main
    with:
      skill-name: my-skill
      skill-path: skills/my-skill
    secrets:
      target-repo-token: ${{ secrets.HUB_WRITE_TOKEN }}
```

#### Multiple skills from one repo

Add one job per skill:

```yaml
jobs:
  aether-setup:
    uses: byarcadia-app/gh-actions-public/.github/workflows/sync-skill-to-hub.yaml@main
    with:
      skill-name: aether-setup
      skill-path: skills/aether-setup
      pr-labels: "automated,sync"
    secrets:
      target-repo-token: ${{ secrets.HUB_WRITE_TOKEN }}

  aether-ui:
    uses: byarcadia-app/gh-actions-public/.github/workflows/sync-skill-to-hub.yaml@main
    with:
      skill-name: aether-ui
      skill-path: skills/aether-ui
      pr-labels: "automated,sync"
    secrets:
      target-repo-token: ${{ secrets.HUB_WRITE_TOKEN }}
```

#### Custom format command

```yaml
jobs:
  my-skill:
    uses: byarcadia-app/gh-actions-public/.github/workflows/sync-skill-to-hub.yaml@main
    with:
      skill-name: my-skill
      skill-path: skills/my-skill
      format-command: ""  # skip formatting
    secrets:
      target-repo-token: ${{ secrets.HUB_WRITE_TOKEN }}
```

See [`plutus`](https://github.com/byarcadia-app/plutus/blob/main/.github/workflows/sync-skills-to-hub.yaml) and [`aether-ui`](https://github.com/byarcadia-app/aether-ui/blob/main/.github/workflows/sync-skills-to-hub.yaml) for real examples.

---

## Setup

### 1. Create a Personal Access Token

The workflow needs a token with write access to the [`hub`](https://github.com/byarcadia-app/hub) repo to push branches and create PRs.

Create a **Fine-grained PAT** at [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new):

- **Resource owner**: `byarcadia-app`
- **Repository access**: select `hub` only
- **Permissions**: `Contents: Read and write`, `Pull requests: Read and write`

> If `byarcadia-app` is not available as resource owner, an org admin needs to enable fine-grained PATs at `https://github.com/organizations/byarcadia-app/settings/personal-access-tokens`. Alternatively, use a Classic token with `repo` scope.

### 2. Add the token as a repository secret

```bash
gh secret set HUB_WRITE_TOKEN --repo byarcadia-app/<your-repo>
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
