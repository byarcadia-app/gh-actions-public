import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readStep, runStep } from "./workflow-step.mjs";

const SCAN = readStep("quality-gate.yaml", "Secrets scan");
const SECRET = "made-up-secret";
const EVENTS = ["pull_request", "workflow_dispatch"];

/**
 * Stands in for the TruffleHog container and reads what TruffleHog 3.88.28 reads: `git log` from
 * `--branch`, newest commit date first, until the merge base of it and `--since-commit`. A secret in
 * a commit it reads ends it with 183.
 */
const DOCKER = `#!/bin/sh
while [ $# -gt 0 ]; do
  case $1 in
    --since-commit) since=$2 ;;
    --branch) head=$2 ;;
  esac
  shift
done
[ -z "$LOG" ] || echo "$LOG"
stop=\${since:+$(git merge-base "$since" "$head")}
status=0
for commit in $(git log --format=%H "$head"); do
  [ "$commit" != "$stop" ] || break
  git log -1 --format=%s "$commit" >> "$READ"
  ! git log -1 --patch --format= "$commit" | grep -q '^+${SECRET}' || status=183
done
exit $status
`;

/** A repository with `main` checked out. Each commit is dated by the day given, so \`git log\` has one order. */
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "quality-gate-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "docker"), DOCKER, { mode: 0o755 });
  const read = join(root, "read.log");
  const cwd = join(root, "repo");
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    HOME: root,
    RUNNER_TEMP: root,
    READ: read,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", cwd], { env });
  const git = (args, day) => {
    const date = day && `2026-01-${String(day).padStart(2, "0")}T12:00:00Z`;
    const dated = date ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : env;
    return execFileSync("git", args, { cwd, env: dated, encoding: "utf8", stdio: "pipe" }).trim();
  };
  const commit = (day, subject, content = subject) => {
    writeFileSync(join(cwd, `${subject}.txt`), `${content}\n`);
    git(["add", "--all"]);
    git(["commit", "--quiet", "--message", subject], day);
  };

  return {
    commit,
    git,
    /** Runs the step on `HEAD` as `event` starts it, with `main` as the pushed default branch. */
    scan(event, extra = {}) {
      rmSync(read, { force: true });
      git(["update-ref", "refs/remotes/origin/main", "main"]);
      const head = git(["rev-parse", "HEAD"]);
      const pullRequest = { base: { sha: git(["rev-parse", "main"]) }, head: { sha: head } };
      const github = {
        sha: head,
        event: {
          repository: { default_branch: "main" },
          pull_request: event === "pull_request" ? pullRequest : undefined,
        },
      };
      const result = runStep(SCAN, {
        cwd,
        env: { ...env, ...extra },
        contexts: { github, inputs: { "trufflehog-version": "3.88.28" } },
      });
      return { ...result, read: existsSync(read) ? readFileSync(read, "utf8").trim().split("\n") : [] };
    },
  };
}

test("the Gate finds a secret in a commit older than a later merge of main", (t) => {
  const repo = repository(t);
  repo.commit(1, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(2, "plant", SECRET);
  repo.git(["rm", "--quiet", "plant.txt"]);
  repo.git(["commit", "--quiet", "--message", "remove"], 3);
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(4, "main-moves");
  repo.git(["switch", "--quiet", "feature"]);
  repo.git(["merge", "--quiet", "--no-ff", "--message", "merge-main", "main"], 5);

  for (const event of EVENTS) {
    const { status, output, read } = repo.scan(event);

    assert.equal(status, 183, `${event}: ${output}`);
    assert.deepEqual(read, ["merge-main", "main-moves", "remove", "plant"]);
  }
});

test("the Gate reads only the branch's commits while main is not merged into it", (t) => {
  const repo = repository(t);
  repo.commit(1, "base");
  repo.commit(2, "before-the-fork");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(3, "first");
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(4, "main-moves");
  repo.git(["switch", "--quiet", "feature"]);
  repo.commit(5, "second");

  for (const event of EVENTS) {
    const { status, output, read } = repo.scan(event);

    assert.equal(status, 0, `${event}: ${output}`);
    assert.deepEqual(read, ["second", "first"]);
  }
});

test("the Gate reads the whole history when a branch commit is dated before all of it", (t) => {
  const repo = repository(t);
  repo.commit(2, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(1, "plant", SECRET);
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(3, "main-moves");
  repo.git(["switch", "--quiet", "feature"]);
  repo.git(["merge", "--quiet", "--no-ff", "--message", "merge-main", "main"], 4);

  for (const event of EVENTS) {
    const { status, output } = repo.scan(event);

    assert.equal(status, 183, `${event}: ${output}`);
  }
});

test("the Gate reads no commit when the head adds none", (t) => {
  const repo = repository(t);
  repo.commit(1, "base");
  repo.commit(2, "tip");

  const { status, output, read } = repo.scan("workflow_dispatch");

  assert.equal(status, 0, output);
  assert.deepEqual(read, []);
});

test("the Gate fails when TruffleHog cannot read the repository", (t) => {
  const repo = repository(t);
  repo.commit(1, "base");

  const { status, output } = repo.scan("workflow_dispatch", { LOG: "error\ttrufflehog\tencountered errors during scan" });

  assert.equal(status, 1);
  assert.match(output, /::error::/);
});
