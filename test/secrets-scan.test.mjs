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
// The steps whose exit code decides the job; the PR annotations step is `continue-on-error`.
const GATES = [PUSH, PR_GATE];
const BEFORE = "1f5320e29ee1cf0ff1e3712e6b1298564edddca9";
const CLEAN = 'info-0\ttrufflehog\tfinished scanning\t{"chunks": 10, "verified_secrets": 0}';
const UNREADABLE = 'error\ttrufflehog\tencountered errors during scan\t{"errors": ["unable to resolve commit"]}';
/** The `before` of a push that creates a branch or a tag. */
const NO_COMMIT = "0".repeat(40);
const SECRET = "made-up-secret";
/**
 * A `trufflehog` that reads the range it is given from the repository it runs in. Like the real one,
 * it reads every ref without a range, and exits 0 on a range it cannot resolve.
 */
const GIT_TRUFFLEHOG = `#!/bin/sh
range=--all
for arg in "$@"; do
  case $arg in
    --branch=*) range=\${arg#--branch=} ;;
    --since-commit=*) range=\${arg#--since-commit=}..HEAD ;;
  esac
done
if ! patch=$(git log -p "$range" -- 2>/dev/null); then
  echo 'encountered errors during scan' >&2
  exit 0
fi
echo 'finished scanning' >&2
case $patch in *${SECRET}*) exit 183 ;; esac
`;

/** Runs a scan step with a `trufflehog` stub that logs its arguments, prints `log` and exits `exit`. */
function scan(t, step, { log = CLEAN, exit = 0, extraArgs = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "secrets-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = join(root, "calls.log");
  writeFileSync(
    join(root, "trufflehog"),
    `#!/bin/sh\necho "$*" >> "${calls}"\nprintf '%s\\n' "$LOG" >&2\nexit ${exit}\n`,
    { mode: 0o755 },
  );
  const result = runStep(step, {
    cwd: root,
    contexts: { github: { event: { before: BEFORE } }, inputs: { "extra-args": extraArgs }, env: { PR_FETCH_DEPTH: 2 } },
    env: { PATH: `${root}:${process.env.PATH}`, TMPDIR: root, LOG: log },
  });
  return { ...result, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

/**
 * Runs the push scan in a repository whose checked-out branch has a commit for each of `history`, and
 * another branch one for `elsewhere`.
 */
function pushScan(t, { before, history, elsewhere = "other" }) {
  const root = mkdtempSync(join(tmpdir(), "secrets-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", repo, ...args]);
  const commit = (content) => {
    writeFileSync(join(repo, "file"), `${content}\n`);
    git("add", "file");
    git("commit", "--quiet", "--no-gpg-sign", "-m", "commit");
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo]);
  commit("first");
  git("switch", "--quiet", "-c", "other");
  commit(elsewhere);
  git("switch", "--quiet", "-c", "pushed", "main");
  history.forEach(commit);
  writeFileSync(join(root, "trufflehog"), GIT_TRUFFLEHOG, { mode: 0o755 });
  return runStep(PUSH, {
    cwd: repo,
    contexts: { github: { event: { before } }, inputs: { "extra-args": "" } },
    env: { PATH: `${root}:${process.env.PATH}`, TMPDIR: root },
  });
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

test("the PR scan reads the commits of the pull request", (t) => {
  const { calls } = scan(t, PR_GATE, { extraArgs: "--concurrency=1" });

  assert.equal(calls[0], "git file://. --only-verified --max-depth=2 --fail --no-update --concurrency=1");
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
