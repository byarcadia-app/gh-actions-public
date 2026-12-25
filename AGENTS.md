# gh-actions-public

Public reusable GitHub Actions workflows for byArcadia (`byarcadia-app` org).

## Commands

```bash
actionlint                      # Lint all workflows — must pass before merge
node --test 'test/*.test.mjs'   # Run the tested steps' scripts — must pass before merge
```

## Overview

Public counterpart to `gh-actions` (private). Workflows that need to be callable from public repositories live here, since GitHub does not allow public repos to use reusable workflows from private repos. Callers of `quality-gate` and `acknowledgements` pin a release tag's commit SHA; the other workflows are referenced as `uses: byarcadia-app/gh-actions-public/.github/workflows/<name>@main`.

## Structure

```
gh-actions-public/
├── .github/
│   ├── actionlint.yaml              # actionlint config (no self-hosted runners)
│   ├── dependabot.yml               # weekly bumps of the pinned actions
│   └── workflows/
│       ├── acknowledgements.yaml     # Reusable: a Consumer App's licence list and skills on a bump
│       ├── ci-actionlint.yaml        # CI: lints workflows on PR and push to main
│       ├── ci-secrets-scan.yaml      # CI: runs both secrets scans on PR and push to main
│       ├── ci-test.yaml              # CI: runs test/ on PR and push to main
│       ├── quality-gate.yaml         # Reusable: one-job pnpm gate, optional secrets scan
│       ├── secrets-scan-on-pr.yaml   # Reusable: TruffleHog scan for PRs
│       ├── secrets-scan-on-push.yaml # Reusable: TruffleHog scan for push to main
│       └── sync-skill-to-hub.yaml    # Reusable: push skill from source repo → hub PR
├── test/
│   ├── acknowledgements.test.mjs    # The commit step and the scan of the Gate it dispatches
│   ├── quality-gate-scan.test.mjs   # The commits the Gate's scan reads
│   ├── secrets-scan.test.mjs        # The scan steps of the PR and push scans
│   └── workflow-step.mjs            # Reads a step out of a workflow and runs its script
├── .gitignore
├── CLAUDE.md
├── CONTRIBUTING.md
└── README.md
```

## Workflows

### Gate

- **quality-gate** — One job, so a pull request bills one: checkout, an optional TruffleHog scan of the branch's commits ahead of `pnpm install`, on `pull_request` and `workflow_dispatch` (needs `fetch-depth: 0`; the tree is mounted read-only, and a scan that cannot read the repository fails the step; `--since-commit` is the commit after the branch's oldest in `git log` order, not the merge base, so a commit older than a merge of `main` is read, along with commits of `main` in between), pnpm from `packageManager`, Node, `pnpm install --frozen-lockfile`, then the caller's `run`. Inputs: `node-version`, `run`, `fetch-depth`, `timeout-minutes`, `secrets-scan`, `trufflehog-version`. Caller sets `on:`, concurrency, permissions and the job `if`. Released by a `vX.Y.Z` tag on `main`; a change that breaks a caller is a new major.

### Acknowledgements

- **acknowledgements** — On a Dependabot npm pull request of a Consumer App, writes the licence list, `skills-lock.json` and the stack's skills, commits them to the branch and dispatches the app's `quality-gate.yaml` on that commit. Two jobs: `build` runs the bumped packages with a read-only token; `commit` holds the write token, runs no dependency and takes from the artifact only what the sync and the list own, and pushes only while the branch stands at the commit the files were built from. Input: `node-version`. Caller sets `on: pull_request`, concurrency, the job `if`, and grants the job `contents`, `actions` and `statuses` write. Released like `quality-gate`.

### Security

- **secrets-scan-on-pr** — Runs TruffleHog container against PR commits. A step after checkout picks `--since-commit` so that `--branch=<head>` reads every commit between base and head, whatever its date, and one more; the merge base or a commit count skips one dated before a merge of the default branch. Two-pass: first generates GitHub annotations, second fails on verified secrets and on `encountered errors during scan` in the log, an error that leaves TruffleHog's exit code at 0. Both run the image's TruffleHog (`--no-update`). Inputs: `trufflehog-version`, `extra-args`. Caller sets concurrency.
- **secrets-scan-on-push** — Runs TruffleHog on push using `--since-commit` of the previous tip, moved further back when a pushed commit is dated before it, or `--branch=HEAD` over the whole history on the first push of a branch or tag. Single-pass, with `--no-update`. A verified secret fails it, and so do commits TruffleHog cannot read, which it reports only in its log. Same inputs as PR variant.

### Skill sync

- **sync-skill-to-hub** (push-based) — Source repo pushes a skill to the hub. Checks out both source and hub repos, copies skill directory, optionally formats (default: `deno fmt`), creates/updates PR in hub. Requires `target-repo-token` secret with write access to hub. Inputs: `skill-name`, `skill-path`, `source-ref`, `target-repo`, `target-branch`, `target-skills-path`, `format-command`, `pr-labels`. Outputs: `changed`, `pr-number`, `pr-url`.

### CI

- **ci-actionlint** — Internal CI for this repo. Runs `actionlint` via Docker on PRs and pushes to main. Ignores SC2086 and SC2129 shellcheck warnings.
- **ci-secrets-scan** — Internal CI for this repo. Calls `secrets-scan-on-pr` on PRs and `secrets-scan-on-push` on pushes to main, so a change to a scan, or an action bump inside its TruffleHog container, runs here before the callers at `@main` pick it up.
- **ci-test** — Internal CI for this repo. Runs `test/`, which reads a step's `if`, `env` and script out of the workflow file and runs it against a local git remote, with `gh`, `docker`, `sleep` and `trufflehog` stubbed. No dependency: Node's own test runner.

## Conventions

- All workflows use `ubuntu-latest` runners (no self-hosted).
- Every action is pinned to a commit SHA with a `# vX.Y.Z` comment; `.github/dependabot.yml` bumps them weekly. A `docker://` image is pinned to a version tag and bumped by hand.
- Reusable workflows do NOT set concurrency — the caller controls that.
- Skill names must be kebab-case (`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`).
- Input validation includes path traversal prevention for skill paths.
- PR branches follow `sync/skill-{name}` naming.
- Existing PRs are reused via force-push to the sync branch.
- Committer identity: `github-actions[bot]`.
- Workflow files use `.yaml` extension (not `.yml`).
- Hub CI requires `deno fmt` — synced files are auto-formatted before commit.
