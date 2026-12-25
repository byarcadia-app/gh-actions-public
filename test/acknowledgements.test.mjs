import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { readStep, runsIn, runStep } from "./workflow-step.mjs";

const COMMIT = readStep("acknowledgements.yaml", "Commit, push and run the Gate");
const SCAN = readStep("quality-gate.yaml", "Secrets scan");
const BRANCH = "dependabot/npm_and_yarn/stack-1.2.3";
const DISPATCH = `gh workflow run quality-gate.yaml --ref ${BRANCH}`;

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/**
 * A Consumer App with an open bump: a bare `origin` with `main` and the bump's branch, and the
 * checkout of the `commit` job. `gh`, `docker` and `sleep` are stubs that log their arguments.
 */
function openBump(t) {
  const root = mkdtempSync(join(tmpdir(), "acknowledgements-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const log = join(root, "calls.log");
  mkdirSync(bin);
  for (const [name, exit] of Object.entries({
    gh: '[ "$1" != workflow ] || exit "${DISPATCH_EXIT:-0}"',
    docker: 'exit "${SCAN_EXIT:-0}"',
    sleep: "exit 0",
  })) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${exit}\n`, { mode: 0o755 });
  }
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    RUNNER_TEMP: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_REPOSITORY: "byarcadia-app/an-app",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();

  const origin = join(root, "origin.git");
  const app = join(root, "app");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "clone", "--quiet", origin, app);
  git(app, "config", "user.name", "dependabot[bot]");
  git(app, "config", "user.email", "dependabot@example.com");
  git(app, "switch", "--quiet", "--create", "main");
  const push = (branch, files) => {
    write(app, files);
    git(app, "add", "--all");
    git(app, "commit", "--quiet", "--message", `change ${Object.keys(files)[0]}`);
    git(app, "push", "--quiet", "origin", branch);
    return git(app, "rev-parse", "HEAD");
  };
  push("main", {
    "package.json": "1.2.2",
    "skills-lock.json": "1.2.2",
    "assets/acknowledgements/licences.json": "1.2.2",
    ".agents/skills/stack/SKILL.md": "1.2.2",
    ".claude/skills/README.md": "links",
  });
  git(app, "switch", "--quiet", "--create", BRANCH);
  const head = push(BRANCH, { "package.json": "1.2.3" });
  // GitHub keeps this ref past the branch. Without it git refuses the shallow checkout's push itself.
  git(app, "push", "--quiet", "origin", "HEAD:refs/pull/1/head");
  const base = git(app, "rev-parse", "main");

  const checkout = join(root, "checkout");
  git(root, "clone", "--quiet", "--depth=1", "--branch", BRANCH, `file://${origin}`, checkout);
  git(checkout, "checkout", "--quiet", "--detach");

  return {
    app,
    base,
    checkout,
    env,
    git,
    head,
    push,
    root,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    remoteHead: () => git(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${BRANCH}`),
    /** What the step before the commit leaves in the checkout. */
    takeBumpFiles: (skill = {}) => {
      write(checkout, {
        "skills-lock.json": "1.2.3",
        "assets/acknowledgements/licences.json": "1.2.3",
        ".agents/skills/stack/SKILL.md": "1.2.3",
        ...skill,
      });
      symlinkSync("../../.agents/skills/stack", join(checkout, ".claude/skills/stack"));
    },
    commit: (extra = {}) =>
      runStep(COMMIT, {
        cwd: checkout,
        env: { ...env, ...extra },
        contexts: {
          github: {
            head_ref: BRANCH,
            token: "token",
            server_url: "https://github.com",
            repository: env.GITHUB_REPOSITORY,
            run_id: 1,
          },
        },
      }),
  };
}

function gateContexts(github) {
  return {
    inputs: { "secrets-scan": true, "trufflehog-version": "3.88.28" },
    github: { ...github, event: { repository: { default_branch: "main" }, ...github.event } },
  };
}

/** The commits the stubbed TruffleHog was told to scan, newest first. */
function scannedCommits(bump, cwd) {
  const scan = bump.calls().find((call) => call.startsWith("docker "));
  const [, base, head] = scan.match(/--since-commit (\S+) --branch (\S+)/);
  return bump.git(cwd, "rev-list", `${base}..${head}`).split("\n");
}

test("the commit step pushes the bump's files and dispatches the Gate on the branch", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles();

  const { status, output } = bump.commit();

  assert.equal(status, 0, output);
  const sha = bump.git(bump.checkout, "rev-parse", "HEAD");
  assert.equal(bump.remoteHead(), sha);
  assert.equal(bump.git(bump.checkout, "rev-parse", "HEAD^"), bump.head);
  assert.deepEqual(bump.git(bump.checkout, "show", "--name-only", "--format=", "HEAD").split("\n"), [
    ".agents/skills/stack/SKILL.md",
    ".claude/skills/stack",
    "assets/acknowledgements/licences.json",
    "skills-lock.json",
  ]);
  const [pending, dispatch, ...rest] = bump.calls();
  assert.match(pending, new RegExp(`^gh api repos/byarcadia-app/an-app/statuses/${sha} -f state=pending `));
  assert.equal(dispatch, DISPATCH);
  assert.deepEqual(rest, []);
});

test("the commit step commits nothing when the files match", (t) => {
  const bump = openBump(t);

  const { status, output } = bump.commit();

  assert.equal(status, 0, output);
  assert.equal(bump.remoteHead(), bump.head);
  assert.deepEqual(bump.calls(), []);
});

test("the commit step leaves a branch deleted meanwhile deleted", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles();
  bump.git(bump.app, "push", "--quiet", "origin", "--delete", BRANCH);

  const { status, output } = bump.commit();

  assert.equal(bump.remoteHead(), "", "the push created the branch again");
  assert.notEqual(status, 0, output);
  assert.deepEqual(bump.calls(), []);
});

test("the commit step leaves a branch that moved meanwhile as it is", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles();
  const moved = bump.push(BRANCH, { "package.json": "1.2.4" });

  const { status, output } = bump.commit();

  assert.equal(bump.remoteHead(), moved);
  assert.notEqual(status, 0, output);
  assert.deepEqual(bump.calls(), []);
});

test("the commit step commits the files a stack skill's own .gitignore names", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles({
    ".agents/skills/stack/.gitignore": "dist/\n*.map\n",
    ".agents/skills/stack/dist/run.js": "1.2.3",
    ".agents/skills/stack/run.map": "1.2.3",
  });

  const { status, output } = bump.commit();

  assert.equal(status, 0, output);
  assert.deepEqual(bump.git(bump.checkout, "ls-tree", "-r", "--name-only", "HEAD", ".agents/skills/stack/").split("\n"), [
    ".agents/skills/stack/.gitignore",
    ".agents/skills/stack/SKILL.md",
    ".agents/skills/stack/dist/run.js",
    ".agents/skills/stack/run.map",
  ]);
});

test("the commit step reports the Gate as failed when no dispatch succeeds", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles();

  const { status, output } = bump.commit({ DISPATCH_EXIT: "1" });

  assert.equal(status, 1, output);
  assert.equal(bump.calls().filter((call) => call === DISPATCH).length, 3);
  assert.match(bump.calls().at(-1), / -f state=failure /);
});

test("the Gate the commit step dispatches scans the commit for secrets", (t) => {
  const bump = openBump(t);
  bump.takeBumpFiles();
  assert.equal(bump.commit().status, 0);
  const sha = bump.remoteHead();
  bump.git(bump.app, "switch", "--quiet", "main");
  bump.push("main", { "package.json": "1.3.0" });
  const gate = join(bump.root, "gate");
  bump.git(bump.root, "clone", "--quiet", "--branch", BRANCH, `file://${bump.root}/origin.git`, gate);
  const contexts = gateContexts({ event_name: "workflow_dispatch", sha });

  assert.ok(runsIn(SCAN, contexts), "the scan does not run on workflow_dispatch");
  const { status, output } = runStep(SCAN, { cwd: gate, contexts, env: bump.env });

  assert.equal(status, 0, output);
  assert.deepEqual(scannedCommits(bump, gate), [sha, bump.head]);
});

test("the Gate scans a pull request's commits for secrets", (t) => {
  const bump = openBump(t);
  const contexts = gateContexts({
    event_name: "pull_request",
    sha: "the merge commit",
    event: { pull_request: { base: { sha: bump.base }, head: { sha: bump.head } } },
  });

  assert.ok(runsIn(SCAN, contexts));
  const { status, output } = runStep(SCAN, { cwd: bump.app, contexts, env: bump.env });

  assert.equal(status, 0, output);
  assert.deepEqual(scannedCommits(bump, bump.app), [bump.head]);
});

test("the Gate fails when the scan finds a secret", (t) => {
  const bump = openBump(t);
  const contexts = gateContexts({ event_name: "workflow_dispatch", sha: bump.head });

  // 183 is TruffleHog's exit code for a verified secret under `--fail`.
  const { status } = runStep(SCAN, { cwd: bump.app, contexts, env: { ...bump.env, SCAN_EXIT: "183" } });

  assert.equal(status, 183);
});

test("the Gate scans nothing on a push or without secrets-scan", () => {
  const push = gateContexts({ event_name: "push" });
  const dispatch = gateContexts({ event_name: "workflow_dispatch" });
  dispatch.inputs["secrets-scan"] = false;

  assert.equal(runsIn(SCAN, push), false);
  assert.equal(runsIn(SCAN, dispatch), false);
});
