import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RELEASED_AT, leaseMarker, liveLeaseAt } from "../scripts/factory/admission.ts";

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

test("a dispatched run reaches the work job: it re-reads admission, not admit's output (#57)", () => {
  const work = job("factory");
  // Comments explain the bug; only executable lines decide behaviour.
  const code = work.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  // #57: admit logged `run=true` and leased the Issue, `deliver` — reading that
  // same output — ran, and the work job skipped. It may not depend on the channel.
  assert.doesNotMatch(code, /needs\.admit\.outputs\.run/);

  const recheck = step(work, "Re-check admission");
  assert.match(recheck, /issue-authority\.ts/, "the re-check keeps the offer check admit ran");
  assert.match(recheck, /admission\.ts --issue "\$ISSUE" --max 1/, "same decision, same inputs");
  assert.match(recheck, /id: admission/, "its decision must be readable by later steps");

  // Nothing after the decision may run ungated: a job that starts and then
  // ignores the re-check is the silent no-op this bug was.
  for (const name of [
    "Fetch issue context outside the model container",
    "Implement in an isolated workspace",
    "Package the candidate without credentials",
    "Stage bounded handoff files",
  ]) {
    assert.match(step(work, name), /steps\.admission\.outputs\.run == 'true'/,
      `step "${name}" must run only on admission`);
  }
});

test("delivery requires the work job to have run, and covers a skipped one explicitly (#57)", () => {
  const deliver = job("deliver");
  assert.match(deliver, /needs\.factory\.result != 'skipped'/,
    "deliver may not publish on admit alone");

  const release = job("release");
  assert.match(release, /needs\.factory\.result == 'skipped'/,
    "a skipped work job must be settled, not delivered");
  assert.match(release, /admission\.ts --release "\$ISSUE"/, "and it releases the lease it took");
  assert.doesNotMatch(release, /issue comment|deliver\.ts/,
    "a run that produced no work posts no Blocked notice");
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

test("--release clears the lease this run took, and never another run's", (context) => {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-release-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  const calls = join(temp, "calls");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
  "issue list") cat "$FIXTURE_ISSUES" ;;
  "pr list") printf '[]' ;;
  "issue comment") printf '%s\\n' "$*" >> "$CALLS" ;;
esac
exit 0
`, { mode: 0o700 });
  chmodSync(gh, 0o700);
  writeFileSync(calls, "");

  const leaseOf = (run: string) => ({
    number: 57, createdAt: "2026-12-11T19:20:27Z", labels: [{ name: "ready-for-agent" }],
    comments: [{
      body: leaseMarker(run, "2026-12-11T20:00:00Z"),
      createdAt: "2026-12-11T20:00:00Z",
      author: { login: "github-actions[bot]" },
    }],
  });
  const run = (runId: string, leaser: string) => {
    const fixture = join(temp, `issues-${runId}.json`);
    writeFileSync(fixture, JSON.stringify([leaseOf(leaser)]));
    return spawnSync(process.execPath, [join(root, "scripts/factory/admission.ts"), "--release", "57"], {
      cwd: root, encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE_ISSUES: fixture, CALLS: calls,
        GITHUB_RUN_ID: runId, GITHUB_REPOSITORY: "Cabeda/mordecai", ISSUE_NUMBER: "57",
      },
    });
  };

  // A fresher run took the Issue: this run's ending must not free it.
  const foreign = run("4002", "4999");
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.equal(readFileSync(calls, "utf8"), "");

  // Own lease: released with a marker the TTL reads as expired.
  const own = run("4001", "4001");
  assert.equal(own.status, 0, own.stderr);
  const wrote = readFileSync(calls, "utf8");
  assert.match(wrote, /issue comment 57/);
  assert.match(wrote, new RegExp(`factory:lease:released:${RELEASED_AT.replace(/[.]/g, "\\.")}`));
});
