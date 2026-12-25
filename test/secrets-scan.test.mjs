import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readStep, runStep } from "./workflow-step.mjs";

const PUSH = readStep("secrets-scan-on-push.yaml", "Secret scanning");
const PR = ["Secret scanning (PR annotations)", "Secret scanning (fail on verified secrets)"].map((name) =>
  readStep("secrets-scan-on-pr.yaml", name),
);
const [, PR_GATE] = PR;
const PR_RANGE = readStep("secrets-scan-on-pr.yaml", "Find the commits to scan");
// The steps whose exit code decides the job; the PR annotations step is `continue-on-error`.
const GATES = [PUSH, PR_GATE];
const BEFORE = "1f5320e29ee1cf0ff1e3712e6b1298564edddca9";
const HEAD = "d46c6e07056539bb539159a7412d2f8a290a9a74";
const CLEAN = 'info-0\ttrufflehog\tfinished scanning\t{"chunks": 10, "verified_secrets": 0}';
const UNREADABLE = 'error\ttrufflehog\tencountered errors during scan\t{"errors": ["unable to resolve commit"]}';
/** The `before` of a push that creates a branch or a tag. */
const NO_COMMIT = "0".repeat(40);
const SECRET = "made-up-secret";
/**
 * A `trufflehog` that reads what TruffleHog 3.88.28 reads from the repository it runs in: `git log`
 * of `--branch`, or of every ref, newest commit date first, until `--since-commit`, or its merge base
 * with `--branch`, or `--max-depth` commits. Like the real one, it exits 0 on a commit it cannot
 * resolve, and names \`GIT_DIR\` for its own \`git\`.
 */
const GIT_TRUFFLEHOG = `#!/bin/sh
export GIT_DIR=.git
ref=--all since= depth=0
for arg in "$@"; do
  case $arg in
    --branch=*) ref=\${arg#--branch=} ;;
    --since-commit=*) since=\${arg#--since-commit=} ;;
    --max-depth=*) depth=\${arg#--max-depth=} ;;
  esac
done
filter=--diff-filter=AM stop=
if [ -n "$since" ]; then
  filter=
  if ! stop=$(git rev-parse --verify --quiet "$since^{commit}"); then
    echo 'encountered errors during scan' >&2
    exit 0
  fi
  [ "$ref" = --all ] || stop=$(git merge-base "$stop" "$ref")
fi
status=0 count=0
for commit in $(git log $filter --format=%H "$ref"); do
  [ "$commit" != "$stop" ] || break
  count=$((count + 1))
  [ "$depth" -eq 0 ] || [ "$count" -le "$depth" ] || break
  git log -1 --format=%s "$commit" >> "$READ"
  ! git log -1 --patch --format= "$commit" | grep -q '^+${SECRET}' || status=183
done
echo 'finished scanning' >&2
exit $status
`;

/** Runs a scan step with a `trufflehog` stub that logs its arguments, prints `log` and exits `exit`. */
function scan(t, step, { log = CLEAN, exit = 0, extraArgs = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "secrets-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, "calls.log");
  execFileSync("git", ["init", "--quiet", root]);
  writeFileSync(
    join(root, "trufflehog"),
    `#!/bin/sh\necho "$*" >> "${calls}"\nprintf '%s\\n' "$LOG" >&2\nexit ${exit}\n`,
    { mode: 0o755 },
  );
  const result = runStep(step, {
    cwd: root,
    contexts: {
      github: { event: { before: BEFORE, pull_request: { head: { sha: HEAD } } } },
      inputs: { "extra-args": extraArgs },
      env: { SINCE_COMMIT: BEFORE },
    },
    env: { PATH: `${root}:${process.env.PATH}`, TMPDIR: root, LOG: log },
  });
  return { ...result, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

/**
 * A repository with `main` checked out. A commit is dated by the day given, so `git log` has one
 * order. Its scans run as in the container, where the repository belongs to another user, and name the
 * commits they read by subject, newest first.
 */
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "secrets-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "trufflehog"), GIT_TRUFFLEHOG, { mode: 0o755 });
  const cwd = join(root, "repo");
  const readLog = join(root, "read.log");
  const githubEnv = join(root, "github-env");
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: root,
    READ: readLog,
    GITHUB_ENV: githubEnv,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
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
  // Git's own test switch for a repository that another user owns.
  const runner = { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const scan = (step, contexts) => {
    const result = runStep(step, { cwd, env: runner, contexts: { inputs: { "extra-args": "" }, ...contexts } });
    const read = existsSync(readLog) ? readFileSync(readLog, "utf8").trim().split("\n") : [];
    return { ...result, read };
  };

  return {
    commit,
    git,
    sha: (ref) => git(["rev-parse", ref]),
    merge: (day, branch, subject) => git(["merge", "--quiet", "--no-ff", "--message", subject, branch], day),
    /** Runs the push scan on a push that moved `before` to `HEAD`. */
    push: (before) => scan(PUSH, { github: { event: { before } } }),
    /** Runs the PR scan on a pull request of `HEAD` into `main`, as far as the step that decides the job. */
    pullRequest() {
      const pullRequest = { base: { sha: git(["rev-parse", "main"]) }, head: { sha: git(["rev-parse", "HEAD"]) } };
      const github = { event: { pull_request: pullRequest } };
      const found = runStep(PR_RANGE, { cwd, env: runner, contexts: { github } });
      assert.equal(found.status, 0, found.output);
      const [, since] = readFileSync(githubEnv, "utf8").match(/^SINCE_COMMIT=(.*)$/m);
      return scan(PR_GATE, { github, env: { SINCE_COMMIT: since } });
    },
  };
}

/** `feature` adds a secret and removes it, then `main` moves `mainMoves` commits and is merged into it. */
function mergedMain(t, { mainMoves = 1 } = {}) {
  const repo = repository(t);
  repo.commit(1, "root");
  repo.commit(2, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(3, "plant", SECRET);
  repo.git(["rm", "--quiet", "plant.txt"]);
  repo.git(["commit", "--quiet", "--message", "remove"], 4);
  repo.git(["switch", "--quiet", "main"]);
  for (let move = 1; move <= mainMoves; move++) {
    repo.commit(4 + move, `main-moves-${move}`);
  }
  repo.git(["switch", "--quiet", "feature"]);
  repo.merge(5 + mainMoves, "main", "merge-main");
  return repo;
}

/**
 * Runs the push scan in a repository whose checked-out branch has a commit for each of `history`, and
 * another branch one for `elsewhere`.
 */
function pushScan(t, { before, history, elsewhere = "other" }) {
  const repo = repository(t);
  repo.commit(1, "first");
  repo.git(["switch", "--quiet", "--create", "other"]);
  repo.commit(2, "elsewhere", elsewhere);
  repo.git(["switch", "--quiet", "--create", "pushed", "main"]);
  history.forEach((content, index) => repo.commit(3 + index, `pushed-${index}`, content));
  return repo.push(before);
}

test("the first push of a clean branch passes", (t) => {
  const { status, output } = pushScan(t, { before: NO_COMMIT, history: ["second"] });

  assert.equal(status, 0, output);
  assert.match(output, /finished scanning/);
});

test("the first push of a branch fails on a secret in an older commit", (t) => {
  const { status, output } = pushScan(t, { before: NO_COMMIT, history: [SECRET, "removed"] });

  assert.equal(status, 183, output);
});

test("the first push of a branch leaves the other branches out", (t) => {
  const { status, output } = pushScan(t, { before: NO_COMMIT, history: ["second"], elsewhere: SECRET });

  assert.equal(status, 0, output);
});

test("the push scan fails on a previous commit that is gone", (t) => {
  const { status, output } = pushScan(t, { before: BEFORE, history: ["second"] });

  assert.equal(status, 1, output);
  assert.match(output, /::error::/);
});

test("a push to main fails on a secret in a commit dated before the previous tip", (t) => {
  const repo = mergedMain(t);
  repo.git(["switch", "--quiet", "main"]);
  const before = repo.sha("main");
  repo.merge(7, "feature", "merge-pull-request");

  const { status, output, read } = repo.push(before);

  assert.equal(status, 183, output);
  assert.deepEqual(read, ["merge-pull-request", "merge-main", "main-moves-1", "remove", "plant"]);
});

test("a push of local commits pulled over a merge of main fails on a secret in them", (t) => {
  const repo = repository(t);
  repo.commit(1, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.git(["switch", "--quiet", "--create", "local"]);
  repo.commit(2, "plant", SECRET);
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(3, "main-moves");
  repo.git(["switch", "--quiet", "feature"]);
  repo.merge(4, "main", "merge-main");
  const before = repo.sha("feature");
  repo.merge(5, "local", "pull");

  const { status, output } = repo.push(before);

  assert.equal(status, 183, output);
});

test("a push fails on a secret in a commit dated before all of the history", (t) => {
  const repo = repository(t);
  repo.commit(2, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(1, "plant", SECRET);
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(3, "tip");
  const before = repo.sha("main");
  repo.merge(4, "feature", "merge-feature");

  const { status, output } = repo.push(before);

  assert.equal(status, 183, output);
});

test("a push with no commit dated before the previous tip stops at it", (t) => {
  const repo = repository(t);
  repo.commit(1, "old", SECRET);
  repo.commit(2, "tip");
  const before = repo.sha("main");
  repo.commit(3, "first");
  repo.commit(4, "second");
  repo.git(["switch", "--quiet", "--create", "other"]);
  repo.commit(5, "elsewhere");
  repo.git(["switch", "--quiet", "main"]);

  const { status, output, read } = repo.push(before);

  assert.equal(status, 0, output);
  assert.deepEqual(read, ["elsewhere", "second", "first"]);
});

test("the PR scan fails on a secret in a commit older than a long merge of main", (t) => {
  const repo = mergedMain(t, { mainMoves: 10 });

  const { status, output, read } = repo.pullRequest();

  assert.equal(status, 183, output);
  assert.deepEqual(read.slice(-3), ["remove", "plant", "base"]);
});

test("the PR scan reads the pull request's commits after main moves", (t) => {
  const repo = repository(t);
  repo.commit(1, "root");
  repo.commit(2, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(3, "plant", SECRET);
  repo.git(["switch", "--quiet", "main"]);
  repo.commit(4, "main-moves-1");
  repo.commit(5, "main-moves-2");
  repo.git(["switch", "--quiet", "feature"]);

  const { status, output, read } = repo.pullRequest();

  assert.equal(status, 183, output);
  assert.deepEqual(read, ["plant", "base"]);
});

test("the PR scan reads the pull request's commits and the one before them", (t) => {
  const repo = repository(t);
  repo.commit(1, "old", SECRET);
  repo.commit(2, "base");
  repo.git(["switch", "--quiet", "--create", "feature"]);
  repo.commit(3, "first");
  repo.commit(4, "second");

  const { status, output, read } = repo.pullRequest();

  assert.equal(status, 0, output);
  assert.deepEqual(read, ["second", "first", "base"]);
});

test("every scan keeps TruffleHog at the version of its image", (t) => {
  for (const step of [PUSH, ...PR]) {
    const { status, calls } = scan(t, step);

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].split(" ").includes("--no-update"), calls[0]);
  }
});

test("the push scan reads the commits since the previous tip", (t) => {
  const { calls } = scan(t, PUSH, { extraArgs: "--concurrency=1" });

  assert.equal(
    calls[0],
    `git file://. --only-verified --since-commit=${BEFORE} --fail --no-update --concurrency=1`,
  );
});

test("both PR scan steps read the range that was found, on the pull request's head", (t) => {
  const range = `git file://. --only-verified --since-commit=${BEFORE} --branch=${HEAD} --fail --no-update`;
  const flags = ["--github-actions --concurrency=1", "--concurrency=1"];

  PR.forEach((step, index) => {
    const { calls } = scan(t, step, { extraArgs: "--concurrency=1" });

    assert.equal(calls[0], `${range} ${flags[index]}`);
  });
});

test("the push and PR scans pass a clean log", (t) => {
  for (const step of GATES) {
    const { status, output } = scan(t, step);

    assert.equal(status, 0);
    assert.match(output, /finished scanning/);
  }
});

test("the push and PR scans fail when TruffleHog cannot read the repository", (t) => {
  for (const step of GATES) {
    const { status, output } = scan(t, step, { log: UNREADABLE });

    assert.equal(status, 1);
    assert.match(output, /::error::/);
  }
});

test("an unreadable repository fails the scans when extra-args ends with a newline", (t) => {
  for (const step of GATES) {
    const { status } = scan(t, step, { log: UNREADABLE, extraArgs: "--concurrency=1\n" });

    assert.equal(status, 1);
  }
});

test("a found secret fails every scan with TruffleHog's exit code", (t) => {
  for (const step of [PUSH, ...PR]) {
    // 183 is TruffleHog's exit code for a verified secret under `--fail`.
    assert.equal(scan(t, step, { exit: 183 }).status, 183);
  }
});
