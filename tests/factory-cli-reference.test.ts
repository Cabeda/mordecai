import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "./fixtures/clean-env.ts";

// docs/reference/cli.md quotes each command's usage. The quotation is the command's own `--help`, so the page cannot
// promise a flag the command does not have, or leave one out.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "bin/mordecai.mjs");
const REFERENCE = join(ROOT, "docs/reference/cli.md");

/** Every command the reference has a usage block for. */
const COMMANDS = ["init", "try", "sync", "explain", "doctor", "setup", "activate", "enroll", "register-url", "register", "existing", "publish-bundle"];

const FLAG_LINE = /^\s+-/;

function help(...command: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...command, "--help"], { cwd: ROOT, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: undefined }) });
  assert.equal(result.status, 0, `${command.join(" ")} --help: ${result.stderr}`);
  assert.equal(result.stderr, "", `${command.join(" ")} --help writes nothing to stderr`);
  return result.stdout;
}

/** The fenced blocks of the reference that start with `Usage: mordecai <command>`, by command. */
function usageBlocks(): Map<string, { lines: string[]; line: number }> {
  const lines = readFileSync(REFERENCE, "utf8").split("\n");
  const blocks = new Map<string, { lines: string[]; line: number }>();
  for (let index = 0; index < lines.length; index++) {
    if (lines[index] !== "```text") continue;
    const end = lines.indexOf("```", index + 1);
    const body = lines.slice(index + 1, end);
    const command = /^Usage: mordecai (\S+)/.exec(body[0] ?? "")?.[1];
    if (command) {
      assert.ok(!blocks.has(command), `cli.md has two usage blocks for ${command}`);
      blocks.set(command, { lines: body, line: index + 2 });
    }
    index = end;
  }
  return blocks;
}

test("cli.md has a usage block for every command", () => {
  assert.deepEqual([...usageBlocks().keys()].sort(), [...COMMANDS].sort());
});

for (const command of COMMANDS) {
  test(`cli.md quotes \`mordecai ${command} --help\`: every flag line appears verbatim, both ways, and the block is the whole output`, () => {
    const block = usageBlocks().get(command);
    assert.ok(block, `no usage block for ${command}`);
    const output = help(command).split("\n");
    const documented = block.lines.filter((line) => FLAG_LINE.test(line));
    const actual = output.filter((line) => FLAG_LINE.test(line));
    assert.ok(actual.length > 0 || ["doctor", "setup", "activate", "existing"].includes(command), `${command} --help lists flags`);
    for (const line of documented) assert.ok(output.includes(line), `cli.md:${block.line} has a flag line that \`mordecai ${command} --help\` does not print: ${JSON.stringify(line)}`);
    for (const line of actual) assert.ok(block.lines.includes(line), `\`mordecai ${command} --help\` prints a flag line cli.md leaves out: ${JSON.stringify(line)}`);
    // Every other line (usage line, prose, blank lines) is compared one by one, so a drifted sentence is named, not just "differs".
    const documentedProse = block.lines.filter((line) => !FLAG_LINE.test(line));
    const actualProse = output.join("\n").replace(/\n+$/, "").split("\n").filter((line) => !FLAG_LINE.test(line));
    assert.equal(documentedProse.length, actualProse.length, `${command}: cli.md:${block.line} has ${documentedProse.length} non-flag lines, \`--help\` prints ${actualProse.length}`);
    actualProse.forEach((line, index) => assert.equal(documentedProse[index], line, `${command}: non-flag line ${index + 1} of the block differs from \`mordecai ${command} --help\``));
    assert.equal(block.lines.join("\n"), output.join("\n").replace(/\n+$/, ""), `${command}: the block is the help text, nothing added or left out`);
  });
}

// ---- publish-bundle: --help is usage, wrong arguments are a usage error, neither is a stack trace ----

function publishBundle(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [CLI, "publish-bundle", ...args], { cwd: ROOT, encoding: "utf8", env: cleanEnv({ GITHUB_TOKEN: undefined, GH_TOKEN: undefined, ...env }) });
}

test("publish-bundle --help prints its usage and exits 0, wherever the flag is", () => {
  for (const args of [["--help"], ["-h"], ["acme/widgets", "1", "--help"]]) {
    const result = publishBundle(args);
    assert.equal(result.status, 0, `${args}: ${result.stderr}`);
    assert.match(result.stdout, /^Usage: mordecai publish-bundle OWNER\/REPO RUN ATTEMPT ISSUE BASE HEAD \[--apply\]\n/);
    assert.equal(result.stderr, "");
  }
});

test("publish-bundle with the wrong number of arguments prints the usage and exits 2, with no stack trace", () => {
  const sha = "a".repeat(40);
  for (const args of [[], ["acme/widgets"], ["acme/widgets", "1", "1", "1", sha], ["acme/widgets", "1", "1", "1", sha, sha, "--apply", "extra"]]) {
    const result = publishBundle(args);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.match(result.stderr, /^Usage: mordecai publish-bundle OWNER\/REPO RUN ATTEMPT ISSUE BASE HEAD \[--apply\]\n/);
    assert.doesNotMatch(result.stderr, /\n\s+at |node:internal|Error:/, "no stack trace");
    assert.equal(result.stdout, "");
  }
});

test("publish-bundle with a wrong value says which one, then prints the usage and exits 2", () => {
  const sha = "a".repeat(40);
  const cases: [string[], string][] = [
    [["acme", "1", "1", "1", sha, sha], 'OWNER/REPO must look like owner/name, got "acme"'],
    [["acme/widgets", "x", "1", "1", sha, sha], 'RUN must be a positive whole number, got "x"'],
    [["acme/widgets", "1", "0", "1", sha, sha], 'ATTEMPT must be a positive whole number, got "0"'],
    [["acme/widgets", "1", "1", "-3", sha, sha], 'ISSUE must be a positive whole number, got "-3"'],
    [["acme/widgets", "1", "1", "1", "abc", sha], 'BASE must be a full 40-character lowercase commit SHA, got "abc"'],
    [["acme/widgets", "1", "1", "1", sha, sha.toUpperCase()], `HEAD must be a full 40-character lowercase commit SHA, got "${sha.toUpperCase()}"`],
    [["acme/widgets", "1", "1", "1", sha, sha, "--aply"], 'the only option is --apply, got "--aply"'],
  ];
  for (const [args, reason] of cases) {
    const result = publishBundle(args);
    assert.equal(result.status, 2, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^mordecai publish-bundle: ${reason.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n\\nUsage: mordecai publish-bundle OWNER/REPO RUN ATTEMPT ISSUE BASE HEAD \\[--apply\\]\\n`));
    assert.doesNotMatch(result.stderr, /\n\s+at |node:internal|Error:/, "no stack trace");
    assert.equal(result.stdout, "");
  }
});

test("publish-bundle refuses a token override with one line and exit 1, before it asks GitHub anything", () => {
  const sha = "b".repeat(40);
  const result = publishBundle(["acme/widgets", "1", "1", "1", sha, sha], { GITHUB_TOKEN: "x" });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "mordecai publish-bundle: Run locally with your own GitHub CLI login and unset token overrides\n");
  assert.equal(result.stdout, "");
});

// ---- the help lines that name what is not obvious ----

test("init --help says what to do when no release qualifies; sync --help says what --sha and --check check; doctor --help says where --repo comes from", () => {
  assert.match(help("init"), /^ {2}--runtime-ref TAG {8}Mordecai release to pin \(default: the newest vX\.Y\.Z release that accepts workflow_call; if none does, pass --sha and --runtime\)$/m);
  const sync = help("sync");
  assert.match(sync, /^ {2}--sha SHA {17}pin this commit \(no tag lookup\); the pin is checked in --runtime PATH, or on raw\.githubusercontent\.com without it$/m);
  // The help says what to do, never what the release list happens to be today.
  for (const text of [help("init"), sync]) assert.doesNotMatch(text, /none qualifies yet/);
  // --check is three lines: what it exits with, what it compares against with a pin argument, and without one.
  const lines = sync.split("\n");
  const check = lines.findIndex((line) => line.startsWith("  --check "));
  assert.deepEqual(lines.slice(check, check + 6), [
    "  --check                   exit 1 and print the diff when the generated file is out of date",
    "                            (exit 2, with the diff, when the file would also drop a module and --yes is absent)",
    "  --check with --sha/--upgrade",
    "                            compare against that pin, so a file that pins another commit is drift",
    "  --check alone             compare against the file's own pin and factory.yaml; the pin's workflows are fetched from",
    "                            raw.githubusercontent.com unless you pass --runtime PATH or --no-verify-pin",
  ]);
  assert.match(sync, /^ {2}--runtime-ref TAG {9}the same as --upgrade TAG/m);
  const doctor = help("doctor");
  assert.match(doctor, /^Usage: mordecai doctor \[--repo OWNER\/REPO\]\n/);
  assert.match(doctor, /Without --repo it checks the repository `gh repo view` reports \(else the github\.com origin remote\), as init and try do\./);
});

// ---- a mistyped command is named, not handed to the onboarding script ----

test("an unknown command says so, names the closest one, exits 2, and never reaches onboard.mjs", (context) => {
  // A copy of the launcher whose onboard.mjs leaves a marker: any command it runs is a command the launcher did not recognise.
  const dir = mkdtempSync(join(tmpdir(), "mordecai-bin-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "scripts/factory"), { recursive: true });
  cpSync(CLI, join(dir, "bin/mordecai.mjs"));
  const marker = join(dir, "reached-onboard");
  writeFileSync(join(dir, "scripts/factory/onboard.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" "));\n`);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(dir, "bin/mordecai.mjs"), ...args], { cwd: dir, encoding: "utf8", env: cleanEnv() });

  for (const [typed, closest] of [["synk", "sync"], ["initt", "init"], ["explian", "explain"], ["Try", "try"], ["dctor", "doctor"], ["publish-bundel", "publish-bundle"], ["regster", "register"]]) {
    const result = run(typed);
    assert.equal(result.status, 2, `${typed}: ${result.stderr}`);
    assert.equal(result.stderr, `Unknown command '${typed}'. Did you mean '${closest}'? Run mordecai --help.\n`);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(marker), false, `${typed} must not reach onboard.mjs`);
  }
  // Nothing close: no guess, and the same exit code.
  const far = run("frobnicate", "--repo", "acme/widgets");
  assert.equal(far.status, 2);
  assert.equal(far.stderr, "Unknown command 'frobnicate'. Run mordecai --help.\n");
  assert.equal(existsSync(marker), false);

  // The onboarding commands, --help and no command at all still go to onboard.mjs.
  for (const args of [["doctor", "--repo", "a/b"], ["enroll"], ["--help"], [], ["-h"]]) {
    rmSync(marker, { force: true });
    assert.equal(run(...args).status, 0, JSON.stringify(args));
    assert.equal(readFileSync(marker, "utf8"), args.join(" "), `${JSON.stringify(args)} reaches onboard.mjs`);
  }
});

// ---- the top-level help ----

test("the top-level help tells init's reader what to pass until a release accepts workflow_call", () => {
  for (const args of [["--help"], []]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: undefined }) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ {2}init {5}connect a GitHub App, choose a module, open the adoption pull request \(pass --sha SHA --runtime PATH until a release accepts workflow_call\)$/m);
  }
});

// ---- every usage error is exit 2, whichever command it is in ----

test("a usage error exits 2 for every command: an unknown flag, a missing value, a missing or surplus argument", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-usage-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", input: "", env: cleanEnv({ FACTORY_CONFIG: undefined, PATH: "/usr/bin:/bin" }) });
  const cases: string[][] = [
    ...["init", "try", "sync", "explain", "doctor", "setup", "activate", "enroll", "register-url", "register", "existing", "publish-bundle"].map((command) => [command, "--bogus"]),
    ["doctor", "extra"], ["doctor", "--repo"], ["setup", "--repo"], ["enroll"], ["enroll", "--apply", "--dry-run", "--repo", "a/b"], ["activate", "--repo", "a/b"],
    ["existing"], ["register", "--manifest"], ["register-url", "--key-file", "k.pem"], ["explain", "--module", "nope"], ["explain", "--repo"],
    ["sync", "--forge", "bitbucket"], ["sync", "--apply"], ["init", "--module"], ["try", "--pr"],
  ];
  for (const args of cases) {
    const result = run(...args);
    assert.equal(result.status, 2, `${args.join(" ")}: exit ${result.status}\n${result.stderr}`);
    assert.doesNotMatch(result.stderr, /\n\s+at |node:internal|ERR_PARSE_ARGS/, `${args.join(" ")}: no stack trace`);
    assert.notEqual(result.stderr, "", `${args.join(" ")} says what is wrong`);
  }
  // An unknown flag names itself and prints the command's usage.
  const unknown = run("doctor", "--bogus");
  assert.match(unknown.stderr, /^Unknown option '--bogus'\n\nUsage: mordecai doctor \[--repo OWNER\/REPO\]\n/);
  assert.equal(unknown.stdout, "");
});
