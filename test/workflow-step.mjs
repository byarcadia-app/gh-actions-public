import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WORKFLOWS = new URL("../.github/workflows/", import.meta.url);

/**
 * Reads one named step of a workflow: its `if`, `shell`, `env` and `run`. It knows the layout this
 * repository writes, one key a line and `run: |` or `run: >`, and no other YAML.
 */
export function readStep(workflow, name) {
  const lines = readFileSync(new URL(workflow, WORKFLOWS), "utf8").split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `${workflow} has no step "${name}"`);
  const indent = lines[start].indexOf("-");
  const length = lines.slice(start + 1).findIndex((line) => line.trim() !== "" && line.search(/\S/) <= indent);
  const body = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);

  const step = { env: {} };
  let block;
  let folded = false;
  for (const line of body) {
    const depth = line.search(/\S/) - indent;
    if (depth === 2 && !line.trim().startsWith("#")) {
      const [, key, value] = line.trim().match(/^([\w-]+):\s*(.*)$/);
      block = key;
      folded ||= key === "run" && value === ">";
      step[key] = key === "env" ? {} : value === "|" || value === ">" ? "" : value;
    } else if (block === "env" && depth === 4 && !line.trim().startsWith("#")) {
      const [, key, value] = line.trim().match(/^(\w+):\s*(.*)$/);
      step.env[key] = value;
    } else if (block === "run") {
      step.run += `${line.slice(indent + 4)}\n`;
    }
  }
  if (folded) {
    step.run = step.run.trim().replaceAll("\n", " ");
  }
  assert.ok(step.run, `step "${name}" of ${workflow} has no \`run\` script`);
  return step;
}

/** Evaluates a GitHub expression made of contexts, string literals, `==`, `!=`, `&&`, `||` and `!`. */
function evaluate(expression, contexts) {
  const source = expression.replace(/'[^']*'|\b[a-z]\w*(?:\.[\w-]+)+/g, (token) => {
    if (token.startsWith("'")) {
      return token;
    }
    const value = token.split(".").reduce((node, key) => node?.[key], contexts);
    return JSON.stringify(value ?? null);
  });
  return new Function(`return (${source});`)();
}

/** Whether GitHub runs the step in these contexts. */
export function runsIn(step, contexts) {
  return Boolean(evaluate((step.if ?? "true").replace(/^\$\{\{|\}\}$/g, ""), contexts));
}

/** Runs the step's script in `cwd` with the shell GitHub picks for it. */
export function runStep(step, { cwd, contexts, env }) {
  const expand = (text) => text.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => evaluate(expression, contexts) ?? "");
  const values = Object.entries(step.env).map(([key, value]) => [key, expand(value)]);
  // GitHub adds `pipefail` only when the step asks for `shell: bash`.
  const flags = step.shell === "bash" ? ["--noprofile", "--norc", "-eo", "pipefail"] : ["-e"];
  const result = spawnSync("bash", [...flags, "-c", expand(step.run)], {
    cwd,
    encoding: "utf8",
    env: { ...env, ...Object.fromEntries(values) },
  });
  assert.equal(result.error, undefined);
  return { status: result.status, output: result.stdout + result.stderr };
}
