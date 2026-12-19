import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RELEASED_AT, leaseMarker, liveLeaseAt } from "../scripts/factory/admission.ts";
import { SLUG } from "./fixtures/slug.ts";

const root = new URL("..", import.meta.url).pathname;
const workflow = readFileSync(join(root, ".github/workflows/factory-issue.yml"), "utf8");
const lines = workflow.split("\n");

/** A job's block, from its `  name:` line to the next job key. */
function job(name: string): string {
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} must exist`);
  const block = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,2}[a-z][\w-]*:$/.test(line) || /^\S/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

/** A step's block inside a job, identified by its `name:`. */
function step(jobBlock: string, name: string): string {
  const block = jobBlock.split("\n");
  const start = block.findIndex((line) => line.trim() === `- name: ${name}` ||
    line.trim() === `name: ${name}`);
  assert.notEqual(start, -1, `step "${name}" must exist`);
  const out = [block[start]];
  for (const line of block.slice(start + 1)) {
    if (line.trim() && indent(line) <= indent(block[start])) break;
    out.push(line);
  }
  return out.join("\n").replace(/^- /, "");
}

function indent(line: string): number {
  return line.length - line.trimStart().length;
}

test("a dispatched run reaches the work job: it re-reads admission and proves its claim (#57)", () => {
  const work = job("factory");
  // Comments explain the bug; only executable lines decide behaviour.
  const code = work.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  // #57: admit logged `run=true` and leased the Issue, `deliver` — reading that
  // same output — ran, and the work job skipped. It may not depend on the channel.
  assert.doesNotMatch(code, /needs\.admit\.outputs\.run/);

  const recheck = step(work, "Re-check admission");
  assert.match(recheck, /issue-authority\.ts/, "the re-check keeps the offer check admit ran");
  assert.match(recheck, /admission\.ts --issue "\$ISSUE"/,
    "same decision, same inputs");
  assert.doesNotMatch(recheck, /--max /, "a fixed cap would refuse what the picker offered");
  assert.match(recheck, /FACTORY_MAX_IN_FLIGHT: \$\{\{ vars\.FACTORY_MAX_IN_FLIGHT \}\}/,
    "the cap must come from the same variable the picker reads");
  assert.match(recheck, /id: admission/, "its decision must be readable by later steps");

  // Admission alone is necessary but not sufficient: admit's output is the
  // attempt reservation's, and a refused reservation must not reach the agent.
  const claim = step(work, "Confirm this run holds the claim");
  assert.match(claim, /admission\.ts --verify "\$ISSUE"/, "the claim is the proof admit reserved");
  assert.match(claim, /if: steps\.admission\.outputs\.run == 'true'/,
    "and it is only asked for after admission agrees");

  // Nothing after the decisions may run ungated: a job that starts and then
  // ignores them is the silent no-op this bug was, and an ungated agent spends
  // an attempt the ledger never recorded.
  for (const name of [
    "Fetch issue context outside the model container",
    "Implement in an isolated workspace",
    "Package the candidate without credentials",
    "Stage bounded handoff files",
  ]) {
    assert.match(step(work, name), /steps\.claim\.outputs\.run == 'true'/,
      `step "${name}" must run only on the proven claim`);
  }
});

test("a work job that declined publishes no work for the gate to validate (#57)", () => {
  const work = job("factory");
  // The claim is the handoff-producing decision; admission can pass and the
  // fence still decline, so `worked` may not report admission's answer.
  assert.match(work, /worked: \$\{\{ steps\.claim\.outputs\.run \}\}/,
    "the job must publish the claim, not the admission decision");
  assert.match(job("validate"), /needs\.factory\.outputs\.worked == 'true'/,
    "the gate may not run against a handoff the work job skipped");
  // Delivery must not infer "no work" from a directory: a failed download of a
  // real handoff looks identical on disk.
  const deliver = job("deliver");
  assert.match(deliver, /WORKED: \$\{\{ needs\.factory\.outputs\.worked \}\}/,
    "delivery must read the work job's verdict");
  // …and a handoff that IS present — including a stale one from an earlier
  // attempt of the same run, which shares its artifacts — may never be
  // published without a validated head, whatever `worked` says.
  assert.match(deliver, /if \[\[ "\$WORKED" == 'true' \]\] \|\| compgen -G 'handoff\/\*' >\/dev\/null/,
    "any handoff without a validated head must be reported Blocked, not published");
  assert.match(deliver, /rm -f handoff\/change\.bundle/,
    "and its bundle must not survive to be pushed");
});

test("delivery requires the work job to have run, and covers a skipped one explicitly (#57)", () => {
  const deliver = job("deliver");
  assert.match(deliver, /needs\.factory\.result != 'skipped'/,
    "deliver may not publish on admit alone");

  const release = job("release");
  // A refused re-run leaves admit's output FALSE while attempt 1's lease is
  // still live: `deliver` is gated on that output, so only this job can settle
  // it. The condition is therefore "the work job produced nothing", not "it
  // was skipped".
  assert.match(release, /needs\.factory\.outputs\.worked != 'true'/,
    "every run that produced no work must settle its lease");
  assert.match(release, /needs\.admit\.result == 'success'/,
    "and only when admit itself ran");
  assert.match(release, /admission\.ts --release "\$ISSUE"/, "it releases the lease it took");
  assert.doesNotMatch(release, /issue comment|deliver\.ts/,
    "a run that produced no work posts no Blocked notice");
});

test("every job that runs admission.ts may list pull requests, as the script does", () => {
  // `fetchQueue` runs `gh pr list`; an explicit `permissions:` block leaves
  // every unlisted scope `none`, so the step would fail before deciding.
  for (const name of ["admit", "factory", "release"]) {
    assert.match(job(name).split("\n").slice(0, 20).join("\n"), /pull-requests: read/,
      `job "${name}" must grant pull-requests: read`);
  }
});

test("a release marker is outside every lease TTL, so the Issue is free again", () => {
  const released = {
    number: 21, createdAt: "2026-01-01T10:00:00Z", labels: ["ready-for-agent"],
    leaseAt: RELEASED_AT, leaseRun: "released",
  };
  assert.equal(liveLeaseAt(released, new Date().toISOString(), 48), undefined);
  // Parseable and monotonically old: the marker relies on age, not on a clock.
  assert.ok(Date.parse(RELEASED_AT) < Date.parse("2000-01-01T00:00:00Z"));
});

/** A fake `gh` that answers the two queue reads and records issue comments. */
function fixture(context: { after: (fn: () => void) => void }) {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-admission-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  const calls = join(temp, "calls");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "issue list") cat "$FIXTURE_ISSUES" ;;
  "pr list") printf '[]' ;;
  "issue comment") printf '%s\\n' "$*" >> "$CALLS" ;;
esac
exit 0
`, { mode: 0o700 });
  chmodSync(join(bin, "gh"), 0o700);
  writeFileSync(calls, "");

  // Lease age is read from the marker, so it must be "now" for the TTL, whatever
  // the wall clock is when the suite runs.
  const leaseOf = (run: string | null, attempts: string[] = []) => ({
    number: 57, createdAt: "2026-12-11T19:20:27Z", labels: [{ name: "ready-for-agent" }],
    comments: [
      ...(run === null ? [] : [{
        body: leaseMarker(run, new Date().toISOString()),
        createdAt: new Date().toISOString(),
        author: { login: "github-actions[bot]" },
      }]),
      ...attempts.map((attempt, index) => ({
        body: `<!-- factory:issue-attempt:57:${run ?? "4001"}:${attempt} -->`,
        createdAt: new Date(Date.now() - 60_000 + index).toISOString(),
        author: { login: "github-actions[bot]" },
      })),
    ],
  });
  const cli = (args: string[], runId: string, leaser: string | null, attempts: string[] = ["1"], attempt = "1") => {
    const file = join(temp, `issues-${runId}-${leaser ?? "none"}-${attempts.join("")}-${attempt}.json`);
    writeFileSync(file, JSON.stringify([leaseOf(leaser, attempts)]));
    const output = join(temp, `output-${runId}-${leaser ?? "none"}-${attempts.join("")}-${attempt}`);
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [join(root, "scripts/factory/admission.ts"), ...args, "57"], {
      cwd: root, encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE_ISSUES: file, CALLS: calls, GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_REPOSITORY: `${SLUG}`, ISSUE_NUMBER: "57",
      },
    });
    return { ...result, output: readFileSync(output, "utf8") };
  };
  return { calls, cli };
}

test("--release clears the lease this run took, and never another run's", (context) => {
  const { calls, cli } = fixture(context);

  // A fresher run took the Issue: this run's ending must not free it.
  const foreign = cli(["--release"], "4002", "4999");
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.equal(readFileSync(calls, "utf8"), "");

  // Own lease: released with a marker the TTL reads as expired.
  const own = cli(["--release"], "4001", "4001");
  assert.equal(own.status, 0, own.stderr);
  const wrote = readFileSync(calls, "utf8");
  assert.match(wrote, /issue comment 57/);
  assert.match(wrote, new RegExp(`factory:lease:released:${RELEASED_AT.replace(/[.]/g, "\\.")}`));
});

test("--verify is the claim fence: only the run that holds it may work", (context) => {
  const { cli } = fixture(context);

  const own = cli(["--verify"], "4001", "4001");
  assert.equal(own.status, 0, own.stderr);
  assert.equal(own.output, "run=true\n");

  const foreign = cli(["--verify"], "4002", "4999", ["1"]);
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.match(foreign.stdout, /claim belongs to run 4999/);
  assert.equal(foreign.output, "run=false\n");

  const none = cli(["--verify"], "4003", null, []);
  assert.match(none.stdout, /no live claim|leased by run/);
  assert.equal(none.output, "run=false\n");
});

test("--verify is attempt-blind no more: a re-run must have reserved its own attempt (#57)", (context) => {
  const { cli } = fixture(context);

  // Attempt 1 reserved and claimed, then the run failed. A re-run reuses the
  // run id with attempt 2; its reservation is refused (same-day budget), so
  // attempt 1's live claim must not authorise it.
  const rerun = cli(["--verify"], "4001", "4001", ["1"], "2");
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /no reservation for run 4001 attempt 2/);
  assert.equal(rerun.output, "run=false\n");

  // The same run at attempt 1 is still exactly the case that should proceed.
  assert.equal(cli(["--verify"], "4001", "4001", ["1"], "1").output, "run=true\n");
  // A resumed attempt that did reserve proceeds too.
  assert.equal(cli(["--verify"], "4001", "4001", ["1", "2"], "2").output, "run=true\n");
});

