import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dispatchTarget } from "../scripts/factory/dispatch.mjs";
import { checkWorkflow } from "../scripts/factory/check-workflows.mjs";
import { CONSUMER_EVENTS, CONSUMER_POLICY_NAME, CONSUMER_WORKFLOW, consumerPolicy, validate } from "../scripts/factory/actions-policy.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";
import { SLUG } from "./fixtures/slug.ts";

// The workflows a generated consumer workflow calls (implementation contract §2).
const CALLABLE = [
  "factory-reviewer.yml", "factory-daily.yml", "factory-issue.yml", "factory-fix-loop.yml",
  "factory-janitor.yml", "factory-decisions.yml", "factory-merge.yml", "factory-automerge.yml",
  "factory-sweep.yml", "factory-operations.yml",
];
// Inputs only a caller can set. None of them may be a workflow_dispatch input.
const RUNTIME_INPUTS = ["runtime-ref", "runtime-repository"];
const DISPATCHERS = ["factory-fix-loop.yml", "factory-janitor.yml", "factory-decisions.yml"];
const CALL_ONLY: Record<string, string[]> = Object.fromEntries(CALLABLE.map((name) => [name, [
  ...RUNTIME_INPUTS,
  ...(DISPATCHERS.includes(name) ? ["caller-workflow"] : []),
  ...(name === "factory-daily.yml" ? ["module-enabled"] : []),
]]));

const read = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
const indentOf = (line: string) => line.length - line.trimStart().length;
const meaningful = (line: string) => line.trim() !== "" && !line.trim().startsWith("#");

/** Lines nested under `key:` at `indent` inside `lines` (comments and blanks never end a block). */
function block(lines: string[], key: string, indent: number): string[] | undefined {
  const start = lines.findIndex((line) => indentOf(line) === indent && line.trim().replace(/\s+#.*$/, "") === `${key}:`);
  if (start < 0) return undefined;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (meaningful(line) && indentOf(line) <= indent) break;
    out.push(line);
  }
  return out;
}

type Input = { type?: string; default?: string; required?: string };
function inputsOf(trigger: string[] | undefined, indent: number): Record<string, Input> {
  const inputs = trigger && block(trigger, "inputs", indent + 2);
  const result: Record<string, Input> = {};
  let current: Input | undefined;
  for (const line of inputs ?? []) {
    if (!meaningful(line)) continue;
    const name = line.match(/^\s*([a-z][a-z0-9-]*):\s*$/);
    if (name && indentOf(line) === indent + 4) {
      current = result[name[1]] = {};
      continue;
    }
    const prop = line.match(/^\s*(type|default|required):\s*(\S+)/);
    if (prop && current && indentOf(line) === indent + 6) current[prop[1] as keyof Input] = prop[2];
  }
  return result;
}

function triggers(text: string) {
  const on = block(text.split("\n"), "on", 0) ?? [];
  return { on, dispatch: block(on, "workflow_dispatch", 2), call: block(on, "workflow_call", 2) };
}

/** Steps per job: `jobs.<id>.steps[]` as raw line groups. */
function jobSteps(text: string): Record<string, string[][]> {
  const jobs = block(text.split("\n"), "jobs", 0) ?? [];
  const result: Record<string, string[][]> = {};
  let job: string | undefined;
  let inSteps = false;
  for (const line of jobs) {
    const id = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (id) { job = id[1]; result[job] = []; inSteps = false; continue; }
    if (!job) continue;
    if (/^ {4}steps:\s*$/.test(line)) { inSteps = true; continue; }
    if (meaningful(line) && indentOf(line) === 4) inSteps = false;
    if (!inSteps) continue;
    if (/^ {6}- /.test(line)) result[job].push([line]);
    else result[job].at(-1)?.push(line);
  }
  return result;
}

test("every module workflow is callable and keeps its direct triggers", () => {
  for (const name of CALLABLE) {
    const { on, call } = triggers(read(name));
    assert.ok(call, `${name} needs on.workflow_call`);
    const direct = on.filter((line) => meaningful(line) && indentOf(line) === 2).map((line) => line.trim().replace(/:.*$/, ""));
    assert.ok(direct.length > 1, `${name} must keep its direct triggers beside workflow_call`);
  }
});

test("call inputs mirror the dispatch inputs by name, type and default", () => {
  // Pins the parser to the real files, so an empty parse cannot pass vacuously.
  const own: Record<string, string[]> = {
    "factory-reviewer.yml": ["pr"], "factory-daily.yml": ["module-enabled", "publish"], "factory-issue.yml": ["issue"],
    "factory-fix-loop.yml": ["caller-workflow", "kick", "pr"], "factory-decisions.yml": ["caller-workflow", "issue"],
    "factory-merge.yml": ["dry-run"], "factory-automerge.yml": ["dry-run"], "factory-janitor.yml": ["caller-workflow"],
    "factory-sweep.yml": [], "factory-operations.yml": [],
  };
  const expected = Object.fromEntries(Object.entries(own).map(([name, inputs]) => [name, [...inputs, ...RUNTIME_INPUTS].sort()]));
  for (const name of CALLABLE) {
    const { dispatch, call } = triggers(read(name));
    const dispatchInputs = inputsOf(dispatch, 2);
    const callInputs = inputsOf(call, 2);
    assert.deepEqual(Object.keys(callInputs).sort(), expected[name], `${name}: call inputs`);
    const extras = CALL_ONLY[name] ?? [];
    assert.deepEqual(
      Object.keys(callInputs).filter((input) => !extras.includes(input)).sort(),
      Object.keys(dispatchInputs).sort(), `${name}: call and dispatch inputs differ`);
    for (const [input, spec] of Object.entries(callInputs)) {
      // A caller also runs on events that carry no inputs: nothing is required.
      assert.equal(spec.required, "false", `${name}: call input ${input} must be optional`);
      assert.ok(spec.type, `${name}: call input ${input} needs a type`);
      if (extras.includes(input)) {
        assert.equal(dispatchInputs[input], undefined, `${name}: ${input} must not be settable by a direct dispatch`);
        continue;
      }
      const want = dispatchInputs[input];
      // workflow_call has no `choice`; a choice is a string there.
      assert.equal(spec.type, want.type === "choice" ? "string" : want.type, `${name}: ${input} type`);
      assert.equal(spec.default, want.default, `${name}: ${input} default`);
    }
  }
});

test("call secrets declare exactly what the workflow reads, all optional", () => {
  for (const name of CALLABLE) {
    const text = read(name);
    const { call } = triggers(text);
    const secrets = block(call ?? [], "secrets", 4) ?? [];
    const declared = secrets.filter((line) => indentOf(line) === 6 && meaningful(line)).map((line) => line.trim().replace(/:$/, ""));
    const used = [...new Set([...text.matchAll(/secrets\.([A-Z_][A-Z0-9_]*)/g)].map((match) => match[1]))];
    assert.ok(used.length > 0, `${name}: expected secrets in use`);
    assert.deepEqual(declared.sort(), used.sort(), `${name}: declared and used secrets differ`);
    assert.equal(secrets.filter((line) => /required: true/.test(line)).length, 0, `${name}: secrets must be optional`);
  }
});

test("nothing depends on the caller's workflow name", () => {
  for (const name of CALLABLE) {
    const text = read(name);
    // github.workflow (and GITHUB_WORKFLOW) is the caller's name under
    // workflow_call; workflow_sha is the caller's commit, used on purpose.
    assert.doesNotMatch(text, /github\.workflow(?![_a-z])/, `${name} uses github.workflow`);
    assert.doesNotMatch(text, /\bGITHUB_WORKFLOW\b/, `${name} uses GITHUB_WORKFLOW`);
  }
});

test("a local action runs only after the job checked out the runtime at its root", () => {
  let checked = 0;
  for (const name of CALLABLE) {
    for (const [job, steps] of Object.entries(jobSteps(read(name)))) {
      let runtimeAtRoot = false;
      for (const step of steps) {
        const text = step.join("\n");
        if (/uses:\s*\.\//.test(text)) {
          checked += 1;
          assert.ok(runtimeAtRoot, `${name} job ${job}: \`uses: ./\` before the runtime checkout resolves to the caller's workspace`);
        }
        // The runtime at the root: RUNTIME_SHA, from RUNTIME_REPOSITORY (or this
        // repository), with no `path:`.
        if (/uses: actions\/checkout@/.test(text) && /ref: \$\{\{ env\.RUNTIME_SHA \}\}/.test(text) &&
            !/^\s+path:/m.test(text) &&
            (!/^\s+repository:/m.test(text) || /^\s+repository: \$\{\{ env\.RUNTIME_REPOSITORY \}\}$/m.test(text))) {
          runtimeAtRoot = true;
        }
      }
    }
  }
  // factory-reviewer publish and factory-issue deliver.
  assert.equal(checked, 2);
});

test("the reviewer keeps its default-branch, fork and draft guards on every path", () => {
  const pick = read("factory-reviewer.yml").split(/^ {2}pick:\s*$/m)[1]?.split(/^ {2}reviewer:\s*$/m)[0] ?? "";
  assert.match(pick, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(pick, /github\.event_name != 'pull_request_target' \|\|\s*\n?\s*\(github\.event\.pull_request\.head\.repo\.full_name == github\.repository && !github\.event\.pull_request\.draft\)/);
});

test("daily preview publishes without an App token and direct runs keep both switches", () => {
  const daily = read("factory-daily.yml");
  const { dispatch } = triggers(daily);
  assert.equal(inputsOf(dispatch, 2)["module-enabled"], undefined);
  const steps = jobSteps(daily).publish.map((step) => step.join("\n"));
  // The mode is resolved once, from the flag or the configured mode, and validated.
  const resolve = steps.find((step) => /id: mode/.test(step)) ?? "";
  assert.match(resolve, /resolvePublishMode/);
  assert.match(resolve, /GITHUB_OUTPUT/);
  assert.match(resolve, /preview\|digest\|issue\) ;;/);
  const mint = steps.filter((step) => /factory-token@/.test(step));
  assert.equal(mint.length, 1);
  assert.match(mint[0], /if: steps\.mode\.outputs\.mode != 'preview'/);
  const preview = steps.find((step) => /if: steps\.mode\.outputs\.mode == 'preview'/.test(step)) ?? "";
  assert.match(preview, /file-issue\.mjs --publish preview/);
  assert.match(preview, /digest\.mjs --publish preview/);
  assert.doesNotMatch(preview, /GH_TOKEN/);
  const publish = steps.find((step) => /name: Validate and publish/.test(step)) ?? "";
  assert.match(publish, /if: steps\.mode\.outputs\.mode != 'preview'/);
  assert.match(publish, /PUBLISH: \$\{\{ steps\.mode\.outputs\.mode \}\}/);
  assert.match(publish, /file-issue\.mjs --publish "\$PUBLISH"/);
  assert.match(publish, /digest\.mjs --publish "\$PUBLISH"/);
  // The mode is resolved and checked before any credential is in reach.
  const order = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step));
  assert.ok(order(/id: mode/) >= 0 && order(/id: mode/) < order(/factory-token@/));
  // No hard-coded digest default: an empty flag defers to scheduledReview.publish.
  assert.doesNotMatch(daily, /inputs\.publish \|\| 'digest'/);
  assert.match(daily, /PUBLISH_FLAG: \$\{\{ inputs\.publish \}\}/);
});

test("the publication mode step fails, showing why, when the configuration cannot be loaded", (context) => {
  const daily = read("factory-daily.yml");
  const step = jobSteps(daily).publish.find((lines) => lines.some((line) => /id: mode/.test(line)))!;
  const start = step.findIndex((line) => /^\s+run: \|$/.test(line));
  const script = step.slice(start + 1).map((line) => line.slice(10)).join("\n");
  assert.doesNotMatch(script, /tryLoadConfig/, "a config that cannot be read must not fall back to digest");

  const dir = mkdtempSync(join(tmpdir(), "mordecai-mode-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("..", import.meta.url));
  mkdirSync(join(dir, ".factory-runtime"));
  cpSync(join(root, "scripts"), join(dir, ".factory-runtime/scripts"), { recursive: true });
  cpSync(join(root, "package.json"), join(dir, ".factory-runtime/package.json"));
  const configs = {
    good: join(dir, "good.yaml"), bad: join(dir, "bad.yaml"), missing: join(dir, "missing.yaml"),
  };
  writeFileSync(configs.good, "version: 1\nmodules:\n  scheduledReview:\n    publish: summary\n");
  writeFileSync(configs.bad, "version: 9\n");
  const run = (config: string, flag = "") => {
    const output = join(dir, "output");
    writeFileSync(output, "");
    // GitHub runs a step's script as `bash -e`.
    const result = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: config, PUBLISH_FLAG: flag, GITHUB_OUTPUT: output }),
    });
    return { ...result, output: readFileSync(output, "utf8") };
  };

  const good = run(configs.good);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.output, "mode=preview\n", "the configured mode, in the workflow's words (summary is preview)");
  assert.equal(run(configs.good, "issue").output, "mode=issue\n", "the flag wins");

  const preview = jobSteps(daily).publish.find((lines) => lines.some((line) => /name: Preview the report/.test(line)))!;
  const previewStart = preview.findIndex((line) => /^\s+run: \|$/.test(line));
  const previewScript = preview.slice(previewStart + 1).map((line) => line.slice(10)).join("\n");
  mkdirSync(join(dir, ".factory-daily"));
  writeFileSync(join(dir, ".factory-daily/findings.json"), '{"results":[]}');
  writeFileSync(join(dir, ".factory-daily/digest.md"), "Daily report from the consumer.");
  const summary = join(dir, "summary");
  const published = spawnSync("bash", ["-e", "-c", previewScript], {
    cwd: dir, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: configs.good, GITHUB_STEP_SUMMARY: summary }),
  });
  assert.equal(published.status, 0, published.stderr);
  assert.match(readFileSync(summary, "utf8"), /Daily report from the consumer\./);

  for (const [name, config] of [["unsupported", configs.bad], ["missing", configs.missing]] as const) {
    for (const flag of ["", "issue"]) {
      const failed = run(config, flag);
      assert.notEqual(failed.status, 0, `${name} config, flag ${JSON.stringify(flag)}`);
      assert.equal(failed.output, "", "no mode was published");
      assert.match(failed.stdout, /::error title=Daily publish::the factory configuration could not be loaded/);
      assert.match(failed.stderr, name === "unsupported" ? /Unsupported factory config version: 9/ : /ENOENT/);
    }
  }
});

const caller = (ref: string) => [
  "# Generated by `mordecai sync` from factory.yaml. Do not edit; run `mordecai sync`.",
  "name: mordecai",
  "on:",
  "  pull_request_target:",
  "    types: [opened, synchronize, reopened, ready_for_review]",
  "permissions: {}",
  "jobs:",
  "  pull-request-review:",
  "    permissions:",
  "      contents: read",
  `    uses: ${SLUG}/.github/workflows/factory-reviewer.yml@${ref} # v1.9.0`,
  "    secrets: inherit",
  "",
].join("\n");

test("check-workflows --consumer accepts a SHA-pinned generated caller and refuses a tag", () => {
  assert.deepEqual(checkWorkflow("mordecai.yml", caller("a".repeat(40)), true), []);
  assert.deepEqual(checkWorkflow("mordecai.yml", caller("a".repeat(40)), false), []);
  assert.equal(checkWorkflow("mordecai.yml", caller("v1"), true).length, 1);
  assert.equal(checkWorkflow("mordecai.yml", caller("main"), true).length, 1);
  assert.equal(checkWorkflow("mordecai.yml", caller("A".repeat(40)), true).length, 1);
  // Actions keep accepting a version tag.
  const action = `jobs:\n  a:\n    steps:\n      - uses: ${SLUG}/.github/actions/factory-token@v1\n`;
  assert.deepEqual(checkWorkflow("x.yml", action, true), []);
  assert.equal(checkWorkflow("x.yml", "jobs:\n  a:\n    uses: ./.github/workflows/factory-reviewer.yml\n", true).length, 1);
});

test("the consumer event policy is separate from Mordecai's trusted review policy", () => {
  const own = JSON.parse(readFileSync(new URL("../.github/factory-actions-policy.json", import.meta.url), "utf8"));
  validate(own);
  assert.deepEqual(own.conditions.workflow_path.include, [".github/workflows/factory-reviewer.yml"]);
  assert.deepEqual([...own.rules[0].parameters.allowed_events].sort(), ["pull_request_target", "schedule", "workflow_dispatch"]);

  const consumer = consumerPolicy();
  assert.notEqual(consumer.name, own.name);
  assert.equal(consumer.name, CONSUMER_POLICY_NAME);
  assert.deepEqual(consumer.conditions.workflow_path.include, [CONSUMER_WORKFLOW]);
  assert.deepEqual(consumer.rules[0].parameters.allowed_events, [...CONSUMER_EVENTS].sort());
  assert.deepEqual(consumerPolicy(["schedule", "pull_request_target"]).rules[0].parameters.allowed_events,
    ["pull_request_target", "schedule"]);
  assert.throws(() => consumerPolicy(["pull_request_target", "push"]), /cannot allow push/);
  assert.throws(() => consumerPolicy(["schedule"]), /pull_request_target/);
});

// ---------------------------------------------------------------- split runtime (thin consumer)

/**
 * The subset of GitHub's expression language these workflows use: literals,
 * context paths, `!`, `==`, `!=`, `&&`, `||` and parentheses, with GitHub's
 * loose equality (mismatched types compare as numbers; strings ignore case)
 * and value-returning `&&`/`||`.
 */
type Value = string | number | boolean | null;
function evaluate(expression: string, context: Record<string, Record<string, Value | undefined>>): Value {
  const tokens = expression.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][A-Za-z0-9_.-]*|\d+/g) ?? [];
  assert.equal(tokens.join(""), expression.replace(/\s+/g, ""), `unsupported expression: ${expression}`);
  let i = 0;
  const truthy = (v: Value) => !(v === false || v === null || v === "" || v === 0 || Number.isNaN(v));
  const toNumber = (v: Value) => v === null ? 0 : typeof v === "boolean" ? Number(v) : typeof v === "number" ? v
    : v.trim() === "" ? 0 : Number(v);
  const equal = (a: Value, b: Value) => {
    if (typeof a === typeof b && a !== null && b !== null) return typeof a === "string" ? a.toLowerCase() === (b as string).toLowerCase() : a === b;
    if (a === null && b === null) return true;
    return toNumber(a) === toNumber(b);
  };
  const primary = (): Value => {
    const token = tokens[i++];
    if (token === "(") { const value = or(); assert.equal(tokens[i++], ")"); return value; }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (/^\d+$/.test(token)) return Number(token);
    const [scope, ...path] = token.split(".");
    assert.ok(scope in context, `unknown context ${scope}`);
    return context[scope][path.join(".")] ?? null;
  };
  const comparison = (): Value => {
    let left = primary();
    while (tokens[i] === "==" || tokens[i] === "!=") {
      const op = tokens[i++];
      const right = primary();
      left = op === "==" ? equal(left, right) : !equal(left, right);
    }
    return left;
  };
  const and = (): Value => { let left = comparison(); while (tokens[i] === "&&") { i++; const right = comparison(); left = truthy(left) ? right : left; } return left; };
  const or = (): Value => { let left = and(); while (tokens[i] === "||") { i++; const right = and(); left = truthy(left) ? left : right; } return left; };
  const value = or();
  assert.equal(i, tokens.length, `trailing tokens in ${expression}`);
  return value;
}
/** How GitHub renders an expression result into a string (env, with:, run). */
const render = (value: Value) => value === null ? "" : String(value);
const exprOf = (line: string) => line.match(/\$\{\{ (.*) \}\}/)?.[1] ?? assert.fail(`no expression in ${line}`);

/** One step by name: its raw lines, env (raw values) and run script (dedented). */
function step(text: string, name: string) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `no step named ${name}`);
  const indent = indentOf(lines[start]);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (meaningful(line) && indentOf(line) <= indent) break;
    body.push(line);
  }
  const env: Record<string, string> = {};
  const envBlock = block(body, "env", indent + 2) ?? [];
  for (const line of envBlock) {
    const m = line.match(/^\s+([A-Z_][A-Z0-9_]*): (.*)$/);
    if (m && indentOf(line) === indent + 4) env[m[1]] = m[2];
  }
  const runAt = body.findIndex((line) => /^\s+run: /.test(line) && indentOf(line) === indent + 2);
  let run = "";
  if (runAt >= 0) {
    const inline = body[runAt].trim().slice("run: ".length);
    if (inline === "|") {
      const script: string[] = [];
      for (const line of body.slice(runAt + 1)) {
        if (line.trim() !== "" && indentOf(line) <= indent + 2) break;
        script.push(line.slice(indent + 4));
      }
      run = script.join("\n");
    } else {
      run = inline.replace(/^'(.*)'$/, "$1");
    }
  }
  return { lines: [lines[start], ...body], env, run };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "89abcdef0123456789abcdef0123456789abcdef";

function workflowEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of block(text.split("\n"), "env", 0) ?? []) {
    const m = line.match(/^ {2}([A-Z_][A-Z0-9_]*): (.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

test("the reviewer and issue runtimes default to this repository at the variable and take a caller's pin", () => {
  for (const name of ["factory-reviewer.yml", "factory-issue.yml"]) {
    const env = workflowEnv(read(name));
    const sha = (inputs: Record<string, Value>) => render(evaluate(exprOf(env.RUNTIME_SHA), { inputs, vars: { FACTORY_RUNTIME_SHA: SHA } }));
    const repo = (inputs: Record<string, Value>) => render(evaluate(exprOf(env.RUNTIME_REPOSITORY), { inputs, github: { repository: "acme/app" } }));
    // Direct triggers carry no such inputs: exactly the previous values.
    assert.equal(sha({}), SHA, name);
    assert.equal(repo({}), "acme/app", name);
    assert.equal(sha({ "runtime-ref": "", "runtime-repository": "" }), SHA, name);
    assert.equal(sha({ "runtime-ref": OTHER }), OTHER, name);
    assert.equal(repo({ "runtime-repository": SLUG }), SLUG, name);
  }
});

test("the runtime guard refuses half a caller pin, a bad repository and a mutable ref", () => {
  const text = read("factory-reviewer.yml");
  const env = workflowEnv(text);
  for (const name of ["factory-reviewer.yml", "factory-issue.yml"]) {
    // One guard, word for word, in the first job of both workflows.
    assert.equal(step(read(name), "Require an immutable runtime revision").run, step(text, "Require an immutable runtime revision").run);
  }
  const guard = step(text, "Require an immutable runtime revision");
  const run = (inputs: Record<string, Value>, variable = SHA) => {
    const context = { inputs, vars: { FACTORY_RUNTIME_SHA: variable }, github: { repository: "acme/app" } };
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", guard.run], {
      encoding: "utf8",
      env: cleanEnv({
        RUNTIME_SHA: render(evaluate(exprOf(env.RUNTIME_SHA), context)),
        RUNTIME_REPOSITORY: render(evaluate(exprOf(env.RUNTIME_REPOSITORY), context)),
        CALLED_REPOSITORY: render(evaluate(exprOf(guard.env.CALLED_REPOSITORY), context)),
        CALLED_REF: render(evaluate(exprOf(guard.env.CALLED_REF), context)),
      }),
    });
    return result.status;
  };
  assert.equal(run({}), 0, "direct run at a full SHA");
  assert.notEqual(run({}, "v1.9.0"), 0, "direct run at a tag");
  assert.notEqual(run({}, ""), 0, "direct run without the variable");
  assert.equal(run({ "runtime-repository": SLUG, "runtime-ref": OTHER }), 0, "caller pin");
  assert.equal(run({ "runtime-repository": SLUG, "runtime-ref": OTHER }, ""), 0, "caller pin needs no variable");
  assert.notEqual(run({ "runtime-repository": SLUG }), 0, "repository without ref");
  assert.notEqual(run({ "runtime-ref": OTHER }), 0, "ref without repository");
  assert.notEqual(run({ "runtime-repository": SLUG, "runtime-ref": "v1.9.0" }), 0, "caller tag");
  assert.notEqual(run({ "runtime-repository": "../evil", "runtime-ref": OTHER }), 0, "bad repository");
  assert.notEqual(run({ "runtime-repository": "a/b;c", "runtime-ref": OTHER }), 0, "shell metacharacters");
});

test("every runtime checkout in the reviewer and issue workflows is the pinned runtime, without credentials", () => {
  for (const name of ["factory-reviewer.yml", "factory-issue.yml"]) {
    const text = read(name);
    const checkouts = Object.values(jobSteps(text)).flat().map((s) => s.join("\n")).filter((s) => /uses: actions\/checkout@/.test(s));
    const runtime = checkouts.filter((s) => /ref: \$\{\{ env\.RUNTIME_SHA \}\}/.test(s));
    assert.equal(runtime.length, name === "factory-reviewer.yml" ? 3 : 5, name);
    for (const s of runtime) assert.match(s, /repository: \$\{\{ env\.RUNTIME_REPOSITORY \}\}/, name);
    for (const s of checkouts) assert.match(s, /persist-credentials: false/, `${name}: a checkout persists credentials`);
    // Only the runtime may come from another repository.
    for (const s of checkouts.filter((s) => /repository:/.test(s))) assert.match(s, /repository: \$\{\{ env\.RUNTIME_REPOSITORY \}\}/);
  }
});

test("with a separate runtime, every job reads factory.yaml from the default branch, never a head", () => {
  for (const [name, policyRef] of [["factory-reviewer.yml", "${{ github.event.repository.default_branch }}"], ["factory-issue.yml", "${{ env.BASE_SHA }}"]]) {
    const text = read(name);
    for (const [job, steps] of Object.entries(jobSteps(text))) {
      const texts = steps.map((s) => s.join("\n"));
      const runtimeAt = texts.findIndex((s) => /ref: \$\{\{ env\.RUNTIME_SHA \}\}/.test(s));
      if (runtimeAt < 0) continue;
      const policyAt = texts.findIndex((s) => /path: \.factory-policy/.test(s));
      const configAt = texts.findIndex((s) => /FACTORY_CONFIG=\$GITHUB_WORKSPACE\/\.factory-policy" >> "\$GITHUB_ENV"/.test(s));
      assert.ok(policyAt > runtimeAt, `${name} ${job}: the policy checkout must follow the runtime checkout`);
      assert.ok(configAt > policyAt, `${name} ${job}: FACTORY_CONFIG must point at the policy`);
      // Before anything that runs a script or mints a token.
      const firstUse = texts.findIndex((s, index) => index > runtimeAt && /(\brun: (?!echo "FACTORY_CONFIG)|uses: \.\/)/.test(s) && !/Require an immutable/.test(s));
      assert.ok(firstUse < 0 || firstUse > configAt, `${name} ${job}: a script runs before FACTORY_CONFIG is set`);
      for (const index of [policyAt, configAt]) assert.match(texts[index], /if: inputs\.runtime-repository != ''/);
      assert.ok(texts[policyAt].includes(`ref: ${policyRef}`), `${name} ${job}: policy ref`);
      assert.doesNotMatch(texts[policyAt], /pull_request|head/);
    }
    // The agent container reads the same policy, read-only; direct runs keep /runtime/factory.yaml.
    assert.match(text, /policy=\(-e FACTORY_CONFIG=\/runtime\/factory\.yaml\)/);
    assert.match(text, /policy=\(-e FACTORY_CONFIG=\/policy -v "\$PWD\/\.factory-policy:\/policy:ro"\)/);
    assert.doesNotMatch(text, /-e FACTORY_CONFIG=\/runtime\/factory\.yaml \\/);
  }
});

test("the container boundaries are unchanged by the separate runtime", () => {
  for (const [name, count] of [["factory-reviewer.yml", 3], ["factory-issue.yml", 3]] as const) {
    const text = read(name);
    assert.equal(text.match(/docker run --rm --init (--network none )?--cap-drop=ALL --security-opt=no-new-privileges/g)?.length, count, name);
    assert.equal(text.match(/-v "\$PWD\/runtime:\/runtime:ro"/g)?.length, count, name);
  }
  const reviewer = read("factory-reviewer.yml");
  // The git target is the runtime only in a direct run; the review clone is of the target.
  assert.doesNotMatch(reviewer, /git -C runtime\b/);
  assert.match(reviewer, /TARGET: \$\{\{ inputs\.runtime-repository != '' && 'target' \|\| 'runtime' \}\}/);
  assert.match(reviewer, /git clone --quiet --no-hardlinks "\$TARGET" review/);
  assert.equal(reviewer.match(/"\$\{policy\[@\]\}"/g)?.length, 3);
  const issue = read("factory-issue.yml");
  assert.match(issue, /classify "\$PWD\/handoff" "\$TARGET" "\$ISSUE" "\$BASE_SHA"/);
  assert.match(issue, /working-directory: \$\{\{ inputs\.runtime-repository != '' && '\.factory-target' \|\| '\.' \}\}/);
  assert.match(issue, /MORDECAI_RUNTIME_REPOSITORY: \$\{\{ env\.RUNTIME_REPOSITORY \}\}/);
  // The trusted instructions in the prompt are this repository's, never the candidate's.
  assert.match(issue, /\$\(cat "\$instructions\/AGENTS\.md"\)/);
  assert.doesNotMatch(issue, /cat candidate\//);
  for (const [expr, expected] of [
    ["inputs.runtime-repository != '' && 'target' || 'runtime'", { direct: "runtime", called: "target" }],
    ["inputs.runtime-repository != '' && '.factory-target' || '.'", { direct: ".", called: ".factory-target" }],
  ] as const) {
    assert.equal(render(evaluate(expr, { inputs: {} })), expected.direct);
    assert.equal(render(evaluate(expr, { inputs: { "runtime-repository": SLUG } })), expected.called);
  }
});

test("factory-runtime workflows materialize the caller's pin, or the variable, and never half of each", () => {
  const refs = new Set<string>();
  const repositories = new Set<string>();
  let uses = 0;
  for (const name of CALLABLE) {
    for (const s of Object.values(jobSteps(read(name))).flat()) {
      const text = s.join("\n");
      if (!/uses: [\w.-]+\/mordecai\/\.github\/actions\/factory-runtime@/.test(text)) continue;
      uses += 1;
      refs.add(text.match(/^\s+ref: (.*)$/m)?.[1] ?? "");
      repositories.add(text.match(/^\s+repository: (.*)$/m)?.[1] ?? "");
    }
  }
  assert.equal(uses, 17);
  assert.equal(refs.size, 1);
  assert.equal(repositories.size, 1);
  const ref = (inputs: Record<string, Value>, variable: Value = SHA) => render(evaluate(exprOf([...refs][0]), { inputs, vars: { FACTORY_RUNTIME_SHA: variable } }));
  const repository = (inputs: Record<string, Value>) => render(evaluate(exprOf([...repositories][0]), { inputs }));
  assert.equal(ref({}), SHA);
  assert.equal(ref({}, null), "", "an unset variable stays empty, which the action refuses");
  assert.equal(repository({}), "", "a direct run passes no repository: the action falls back to the repository that publishes it");
  assert.equal(ref({ "runtime-repository": SLUG, "runtime-ref": OTHER }), OTHER);
  assert.equal(repository({ "runtime-repository": "acme/mordecai-fork" }), "acme/mordecai-fork");
  assert.equal(ref({ "runtime-repository": "acme/mordecai-fork" }), "", "repository alone");
  assert.equal(ref({ "runtime-ref": OTHER }), "", "ref alone");
  // The action refuses an empty ref before checkout.
  const action = readFileSync(new URL("../.github/actions/factory-runtime/action.yml", import.meta.url), "utf8");
  assert.match(action, /run: test -n "\$\{\{ inputs\.ref \}\}"/);
});

test("automerge reports on a dry-run dispatch or call and arms only when dry-run is off or absent", () => {
  const text = read("factory-automerge.yml");
  const dryRun = step(text, "Arm auto-merge on eligible dependency bumps").env.DRY_RUN;
  const value = (inputs: Record<string, Value>) => render(evaluate(exprOf(dryRun), { inputs }));
  assert.equal(value({ "dry-run": true }), "true", "dispatch or call with dry-run");
  assert.equal(value({ "dry-run": false }), "false", "dispatch or call without dry-run");
  assert.equal(value({}), "false", "schedule: no inputs, live as before");
  assert.equal(value({ "dry-run": "true" }), "true", "a string true is still a dry run");
  assert.equal(value({ "dry-run": "false" }), "false");
  // The bug this replaces: a boolean compared with a string is always false.
  assert.equal(render(evaluate("inputs.dry-run == 'true'", { inputs: { "dry-run": true } })), "false");
  // The call default stays the safe one.
  assert.equal(inputsOf(triggers(text).call, 2)["dry-run"].default, "true");
});

/** Runs a dispatching step's script with a recording `gh`; returns its argv or null. */
function dispatchArgs(script: string, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-dispatch-"));
  try {
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dir}/argv"\n`, { mode: 0o755 });
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      encoding: "utf8", env: cleanEnv({ PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "acme/app", ...env }),
    });
    if (result.status !== 0) return null;
    return readFileSync(join(dir, "argv"), "utf8").trimEnd().split("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("fix-loop's checkout-less dispatches route exactly as scripts/factory/dispatch.mjs does", () => {
  const text = read("factory-fix-loop.yml");
  const cases = [
    { name: "Start the round for this Change", file: "factory-fix-loop.yml", tail: ["-f", "pr=12", "-f", "kick=true"] },
    { name: "Start a review of the unchanged head", file: "factory-reviewer.yml", tail: ["-f", "pr=12"] },
  ];
  for (const { name, file, tail } of cases) {
    const s = step(text, name);
    assert.equal(s.env.FACTORY_CALLER_WORKFLOW, "${{ inputs.caller-workflow }}", name);
    assert.doesNotMatch(s.run, /\$\{\{/, `${name}: no expression inside the script`);
    for (const caller of ["", "mordecai.yml", "x.yaml"]) {
      const target = dispatchTarget(file, caller ? { FACTORY_CALLER_WORKFLOW: caller } : {});
      assert.deepEqual(dispatchArgs(s.run, { PR: "12", REF: "main", FACTORY_CALLER_WORKFLOW: caller }),
        ["workflow", "run", target.workflow, "--repo", "acme/app", "--ref", "main", ...target.args, ...tail], `${name} caller=${caller}`);
    }
    for (const caller of ["../x.yml", "a b.yml", "Mordecai.yml", "x.yml;id"]) {
      assert.throws(() => dispatchTarget(file, { FACTORY_CALLER_WORKFLOW: caller }));
      assert.equal(dispatchArgs(s.run, { PR: "12", REF: "main", FACTORY_CALLER_WORKFLOW: caller }), null, `${name} must refuse ${caller}`);
    }
  }
});

test("the scripts that dispatch are told the caller's file", () => {
  for (const [name, stepName] of [
    ["factory-janitor.yml", "Dispatch the roles that have work"],
    ["factory-decisions.yml", "Wake work after clearing the hold"],
  ]) {
    const s = step(read(name), stepName);
    assert.match(s.run, /bash scripts\/factory\/wake\.sh/);
    assert.equal(s.env.FACTORY_CALLER_WORKFLOW, "${{ inputs.caller-workflow }}", name);
  }
  // Every wake.sh call site is one of them.
  for (const name of CALLABLE) {
    const text = read(name);
    const calls = text.match(/bash scripts\/factory\/wake\.sh/g)?.length ?? 0;
    assert.equal(calls, ["factory-janitor.yml", "factory-decisions.yml"].includes(name) ? 1 : 0, name);
  }
});

test("a role factory.yaml leaves disabled is skipped, not failed, in setup, merge and auto-merge", () => {
  const setup = readFileSync(new URL("../.github/workflows/factory-setup.yml", import.meta.url), "utf8");
  // Onboarding counts nine successful doctor jobs: the matrix stays whole.
  assert.match(setup, /role: \[orchestrator, implementer, repairer, integrator, reviewer, merger, janitor, operator, sweeper\]/);
  for (const [name, text, role] of [
    ["factory-setup.yml", setup, '"$ROLE"'],
    ["factory-merge.yml", read("factory-merge.yml"), "merger"],
    ["factory-automerge.yml", read("factory-automerge.yml"), "merger"],
  ]) {
    const steps = Object.values(jobSteps(text)).flat().map((s) => s.join("\n"));
    const check = steps.findIndex((s) => s.includes(`node scripts/factory/role-permissions.mjs enabled ${role}`));
    assert.ok(check >= 0, name);
    assert.match(steps[check], /id: role/);
    const later = steps.slice(check + 1).filter((s) => /factory-token|GH_TOKEN|doctor\.mjs/.test(s));
    assert.ok(later.length >= 2, name);
    for (const s of later) assert.match(s, /if: .*steps\.role\.outputs\.enabled != 'false'/, `${name}: ${s.split("\n")[0]}`);
  }
  assert.match(setup, /disabled by factory\.yaml modules/);
});

// ---- a failed [[ ... =~ ... ]] guard must fail the step on bash 3.2 too ----

/**
 * Every guard in the workflows that is a bare `[[ ... =~ ... ]]` statement (not the test of an `if`): the statement as the
 * shell reads it, continuation lines joined. GitHub's Ubuntu runners have bash 5, where a failed `[[ ]]` stops a `-e` script;
 * bash 3.2 (macOS, and `/bin/bash` there) does not stop, so each guard must say how it fails itself.
 */
function bareRegexGuards(): { file: string; statement: string }[] {
  const found: { file: string; statement: string }[] = [];
  const directory = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
  for (const file of readdirSync(directory).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const lines = readFileSync(join(directory, file), "utf8").split("\n");
    lines.forEach((raw, index) => {
      const line = raw.trim().replace(/^run: '(.*)'$/, "$1");
      if (!line.startsWith("[[") || !line.includes("=~")) return;
      let statement = line;
      for (let next = index + 1; /(\|\||\\)$/.test(statement) && next < lines.length; next += 1) statement += ` ${lines[next].trim()}`;
      found.push({ file, statement });
    });
  }
  return found;
}

test("every bare [[ =~ ]] guard in the workflows names its failure and exits 1, and does so under /bin/bash -eo pipefail", () => {
  const guards = bareRegexGuards();
  // The runtime pin of the first job of reviewer, issue, fix-loop and setup, the called-runtime check of reviewer and issue,
  // and the reviewer's head and base: a new one must come with its own explicit failure.
  assert.deepEqual(guards.map(({ file }) => file), [
    "factory-fix-loop.yml", "factory-issue.yml", "factory-issue.yml", "factory-reviewer.yml", "factory-reviewer.yml", "factory-reviewer.yml", "factory-setup.yml",
  ]);
  const good = { RUNTIME_SHA: "a".repeat(40), RUNTIME_REPOSITORY: "acme/app", CALLED_REF: "a".repeat(40), CALLED_REPOSITORY: "acme/app", sha: "b".repeat(40), base: "c".repeat(40) };
  const bash = (statement: string, values: Record<string, string>) => spawnSync("/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `${statement}\necho survived`], {
    encoding: "utf8", env: cleanEnv(values),
  });
  for (const { file, statement } of guards) {
    assert.match(statement, /\|\| \{ echo "::error title=Runtime::[^"]+"; exit 1; \}$/, `${file}: ${statement}`);
    const ok = bash(statement, good);
    assert.equal(ok.status, 0, `${file}: ${statement}: ${ok.stderr}`);
    assert.equal(ok.stdout, "survived\n");
    // Each variable the guard reads, replaced by a tag (or, for a repository, something that is not owner/name), stops the script.
    const read = [...new Set([...statement.matchAll(/\$\{?([A-Za-z_]+)\}?/g)].map((match) => match[1]))];
    assert.ok(read.length > 0, `${file} reads a variable`);
    for (const name of read) {
      const bad = bash(statement, { ...good, [name]: "v1.9.0" });
      assert.notEqual(bad.status, 0, `${file}: ${name}=v1.9.0 must fail: ${statement}`);
      assert.match(bad.stdout, /^::error title=Runtime::.+\n$/, `${file}: ${name}`);
      assert.doesNotMatch(bad.stdout, /survived/);
    }
  }
});
