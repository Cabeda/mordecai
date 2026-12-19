import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { waitingOnHumanLabels } from "../scripts/factory/admission.ts";

/**
 * #2406: the fix loop parked a Change on a blocker Issue it had filed itself,
 * but only the owner can apply the label the picker reads, so nothing ever
 * picked the blocker up. The per-run delivery machine (delivery-state.ts)
 * cannot see this: the blocker lives in another workflow, label and run.
 *
 * The first test models the cross-object lifecycle issue ⇄ Change as a small
 * state machine and pins the rule that keeps every reachable state drainable.
 * The remaining tests execute the park shell against fake `gh`/`node` and run
 * the real decisions sweep, so branch inversions and hold-label leaks fail.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/factory-fix-loop.yml", import.meta.url), "utf8");

type Hold = "factory:blocked" | "needs-human" | "none";

interface State {
  /** The blocker Issue carries the label the picker reads. */
  labelled: boolean;
  /** The blocker also carries a waiting-on-human label admission skips. */
  waiting: boolean;
  /** The blocker Issue was resolved. */
  closed: boolean;
  /** The Change's hold. `needs-human` means the owner was told. */
  hold: Hold;
}

const pickable = (s: State) => !s.closed && s.labelled && !s.waiting;
const ownerTold = (s: State) => s.hold === "needs-human" || pickable(s);

/** One environment step: the factory picks the blocker, or the owner closes it. */
function next(s: State): State[] {
  const out: State[] = [];
  if (pickable(s)) out.push({ ...s, closed: true });
  if (!s.closed && ownerTold(s)) out.push({ ...s, closed: true });
  if (s.hold !== "none" && s.closed) out.push({ ...s, hold: "none" });
  return out;
}

/** Can the Change reach "blocker closed and hold released" from here? */
function drains(start: State): boolean {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const s = queue.shift() as State;
    if (s.closed && s.hold === "none") return true;
    const key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(...next(s));
  }
  return false;
}

test("an unlabelled blocker only drains if the owner was told (#2406)", () => {
  // The bug: the Change waits on a blocker nobody can pick, and nobody was told.
  assert.equal(drains({ labelled: false, waiting: false, closed: false, hold: "factory:blocked" }), false);
  // Self-pickup: the factory may label the blocker it filed.
  assert.equal(drains({ labelled: true, waiting: false, closed: false, hold: "factory:blocked" }), true);
  // Offered but waiting-on-human is still unpickable: claiming "queued" stalls.
  assert.equal(drains({ labelled: true, waiting: true, closed: false, hold: "factory:blocked" }), false);
  assert.equal(drains({ labelled: true, waiting: true, closed: false, hold: "needs-human" }), true);
  // Escalation: the owner is told, so they can close it.
  assert.equal(drains({ labelled: false, waiting: false, closed: false, hold: "needs-human" }), true);
  // A closed blocker always releases the hold.
  assert.equal(drains({ labelled: false, waiting: false, closed: true, hold: "factory:blocked" }), true);
});

test("the parking branch escalates only when its blocker is not pickable", () => {
  const start = workflow.indexOf("**Parked on an unrelated blocker.**");
  assert.notEqual(start, -1, "the parking branch must exist");
  const branch = workflow.slice(workflow.lastIndexOf("HANDOFF_DIR/blocker.md", start), workflow.indexOf("exit 0", start));
  assert.match(branch, /FACTORY_READY_LABEL:-ready-for-agent/, "the picker's own label name, not a hard-coded one");
  assert.match(branch, /blocker_labels=/, "the blocker's labels are read before escalating");
  assert.match(branch, /grep -Fxq -- "\$ready_label"/, "labels match by exact name, not substring");
  assert.match(branch, /timeout 30s gh issue view/, "label reads are time-bounded");
  assert.match(branch, /labels_known=0/, "an unreadable label list is distinguished from an empty one");
  assert.match(branch, /waiting_labels=/, "waiting-on-human labels make an offered blocker unpickable");
  assert.match(branch, /Blocker labels unreadable/, "the unknown state is announced, not described as unlabelled");
  assert.match(branch, /@\$owner/, "an unpickable blocker names the configured owner");
  assert.match(branch, /--add-label needs-human/, "and enters the owner's needs-human lane");
  assert.doesNotMatch(branch, /no owner action needed/, "the parked state may not claim it needs no owner");
  assert.doesNotMatch(workflow, /FACTORY_OWNER: \$\{\{ vars\.FACTORY_OWNER \}\}/, "the park resolves the owner from factory.yaml only, matching every other loadConfig consumer");
  assert.match(workflow, /FACTORY_BLOCKED_LABEL: \$\{\{ vars\.FACTORY_BLOCKED_LABEL \}\}/, "the picker's blocked label reaches the park");
});

/** Execute the real park shell (outer failure block through the park `fi`). */
function parkCase(options: {
  labels?: string[]; viewFailures?: number; hangView?: boolean; failList?: boolean; failEditOnce?: boolean; failCreateOnceLanded?: boolean; failWaiting?: boolean; listLagAfterCreate?: number; expectFailure?: boolean;
  existingBlocker?: number; readyLabel?: string; blockedLabel?: string; failOwner?: boolean;
}) {
  const start = workflow.indexOf('if [ "$ROUND_RESULT" != "success" ]; then');
  const end = workflow.indexOf("\n            # What failed decides who answers it", start);
  assert.notEqual(start, -1, "the failure block must exist");
  assert.ok(end > start, "the park branch must end before the generic handler");
  const script = `${workflow.slice(start, end)}\n          fi\n          echo FALLTHROUGH\n`;

  const dir = mkdtempSync(join(tmpdir(), "factory-park-shell-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    mkdirSync(join(dir, ".factory-handoff"));
    writeFileSync(join(dir, ".factory-handoff/blocker.md"), "Fix the E2E test\nDetails\n");
    writeFileSync(join(dir, ".factory-handoff/reply.md"), "ROUND-REPLY-SENTINEL\n");
    const calls = join(dir, "calls.jsonl");
    writeFileSync(join(bin, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const fixture = JSON.parse(process.env.PARK_FIXTURE);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PARK_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "issue" && args[1] === "list") {
  if (fixture.failList) { process.stderr.write("list lookup failed\\n"); process.exit(1); }
  const landed = fs.existsSync(process.env.PARK_CREATED);
  if (landed) {
    let lists = 0;
    try { lists = Number(fs.readFileSync(process.env.PARK_LISTS_AFTER, "utf8")); } catch {}
    lists += 1;
    fs.writeFileSync(process.env.PARK_LISTS_AFTER, String(lists));
    console.log(lists > fixture.listLagAfterCreate ? "77" : "");
  } else {
    console.log(fixture.existingBlocker ? "77" : "");
  }
} else if (args[0] === "issue" && args[1] === "create") {
  const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
  fs.appendFileSync(process.env.PARK_CALLS, JSON.stringify({ created: body }) + "\\n");
  if (fixture.failCreateOnceLanded && !fs.existsSync(process.env.PARK_CREATED)) {
    fs.writeFileSync(process.env.PARK_CREATED, "landed");
    process.stderr.write("create timed out after landing\\n");
    process.exit(1);
  }
  console.log("https://github.invalid/owner/repo/issues/77");
} else if (args[0] === "issue" && args[1] === "view") {
  if (fixture.hangView) setTimeout(() => {}, 5000);
  else {
    let failed = 0;
    try { failed = Number(fs.readFileSync(process.env.PARK_VIEWS, "utf8")); } catch {}
    if (failed < fixture.viewFailures) {
      fs.writeFileSync(process.env.PARK_VIEWS, String(failed + 1));
      process.stderr.write("label lookup failed\\n");
      process.exit(1);
    }
    for (const name of fixture.labels) console.log(name);
  }
} else if (args[0] === "pr" && args[1] === "comment") {
  const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
  fs.appendFileSync(process.env.PARK_CALLS, JSON.stringify({ comment: body }) + "\\n");
} else if (args[0] === "pr" && args[1] === "edit") {
  if (fixture.failEditOnce) {
    let tried = 0;
    try { tried = Number(fs.readFileSync(process.env.PARK_EDITS, "utf8")); } catch {}
    fs.writeFileSync(process.env.PARK_EDITS, String(tried + 1));
    if (tried === 0) { process.stderr.write("edit failed\\n"); process.exit(1); }
  }
} else {
  throw new Error("Unexpected gh call: " + args.join(" "));
}
`, { mode: 0o755 });
    writeFileSync(join(bin, "node"), `#!${process.execPath}
(async () => {
  const code = process.argv.join(" ");
  if (code.includes("waitingOnHumanLabels")) {
    if (process.env.PARK_WAITING_FAIL) { process.stderr.write("waiting import failed\\n"); process.exit(1); }
    const { waitingOnHumanLabels } = await import(process.env.PARK_ADMISSION);
    for (const label of waitingOnHumanLabels()) console.log(label);
  } else if (process.env.PARK_OWNER_FAIL && code.includes("loadConfig().owner")) {
    process.exit(1);
  } else {
    process.stdout.write("owner");
  }
})();
`, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.PARK_CALLS, JSON.stringify({ sleep: process.argv.slice(2) }) + "\\n");
`, { mode: 0o755 });
    writeFileSync(join(bin, "timeout"), `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PARK_CALLS, JSON.stringify({ timeout: args }) + "\\n");
const [duration, command, ...rest] = args;
const parsed = duration.endsWith("s") ? Number(duration.slice(0, -1)) * 1000 : Number(duration) * 1000;
const ms = process.env.PARK_TIMEOUT_FORCE_MS ? Number(process.env.PARK_TIMEOUT_FORCE_MS) : parsed;
const child = spawn(command, rest, { stdio: "inherit" });
const timer = setTimeout(() => child.kill("SIGKILL"), ms);
child.on("exit", (code, signal) => { clearTimeout(timer); process.exit(code ?? (signal ? 124 : 1)); });
`, { mode: 0o755 });
    const result = spawnSync("bash", ["-euc", `set -o pipefail\n${script}`], {
      cwd: dir, encoding: "utf8",
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`,
        GH_TOKEN: "fixture", GITHUB_REPOSITORY: "owner/repo", GITHUB_REPOSITORY_OWNER: "owner", PR: "11", ROUND_RESULT: "failure",
        HANDOFF_DIR: ".factory-handoff", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1",
        PARK_CALLS: calls, PARK_VIEWS: join(dir, "views.count"), PARK_EDITS: join(dir, "edits.count"), PARK_CREATED: join(dir, "created.landed"), PARK_LISTS_AFTER: join(dir, "lists-after.count"),
        PARK_ADMISSION: join(root, "scripts/factory/admission.ts"),
        ...(options.failWaiting ? { PARK_WAITING_FAIL: "1" } : {}),
        PARK_FIXTURE: JSON.stringify({
          labels: options.labels ?? [], viewFailures: options.viewFailures ?? 0,
          hangView: options.hangView ?? false, failList: options.failList ?? false,
          failEditOnce: options.failEditOnce ?? false, failCreateOnceLanded: options.failCreateOnceLanded ?? false,
          listLagAfterCreate: options.listLagAfterCreate ?? 0,
          existingBlocker: options.existingBlocker ?? null,
        }),
        FACTORY_READY_LABEL: options.readyLabel ?? "", FACTORY_BLOCKED_LABEL: options.blockedLabel ?? "",
        ...(options.failOwner ? { PARK_OWNER_FAIL: "1" } : {}),
        ...(options.hangView ? { PARK_TIMEOUT_FORCE_MS: "100" } : {}),
      },
    });
    const entries = readFileSync(calls, "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as string[] | { comment?: string; created?: string; sleep?: string[]; timeout?: string[] });
    const comments = entries.filter((entry): entry is { comment: string } => !Array.isArray(entry) && entry.comment !== undefined);
    const edits = entries.filter((entry): entry is string[] => Array.isArray(entry) && entry[0] === "pr" && entry[1] === "edit");
    const combined = `${result.stdout}\n${result.stderr}`;
    if (!options.failList && !options.expectFailure) {
      assert.equal(result.status, 0, combined);
      assert.equal(comments.length, 1, "exactly one park comment");
      assert.equal(edits.length, options.failEditOnce ? 2 : 1, "label edit(s) only, then exit before generic handling");
      assert.doesNotMatch(combined, /FALLTHROUGH/, "the park branch exits");
    }
    return {
      failed: result.status !== 0,
      comment: comments[0]?.comment ?? "",
      labels: (edits[0] ?? []).flatMap((arg, index) => edits[0][index - 1] === "--add-label" ? [arg] : []),
      created: entries.find((entry): entry is { created: string } => !Array.isArray(entry) && entry.created !== undefined)?.created,
      calls: entries.filter(Array.isArray) as string[][],
      sleeps: entries.flatMap(entry => !Array.isArray(entry) && entry.sleep !== undefined ? [entry.sleep] : []),
      timeouts: entries.flatMap(entry => !Array.isArray(entry) && entry.timeout !== undefined ? [entry.timeout] : []),
      combined,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the park shell queues only a pickable blocker and escalates every other state", () => {
  const slug = createHash("sha256").update("Fix the E2E test").digest("hex").slice(0, 12);
  const queued = parkCase({ labels: ["ready-for-agent"] });
  assert.match(queued.comment, /\*\*Queued for the factory\.\*\*/);
  assert.doesNotMatch(queued.comment, /@owner/);
  assert.deepEqual(queued.labels, ["factory:blocked"]);
  assert.equal(queued.comment.split("ROUND-REPLY-SENTINEL").length - 1, 1, "the round reply is appended once");
  assert.equal(queued.created, `Fix the E2E test\nDetails\n\n<!-- factory:blocker:${slug} -->\n`);
  const list = queued.calls.find(call => call[0] === "issue" && call[1] === "list");
  assert.deepEqual(list, ["issue", "list", "--repo", "owner/repo", "--state", "open", "--search", `factory:blocker:${slug}`, "--json", "number", "--jq", ".[0].number // \"\""]);
  const view = queued.calls.find(call => call[0] === "issue" && call[1] === "view");
  assert.deepEqual(view, ["issue", "view", "77", "--repo", "owner/repo", "--json", "labels", "--jq", ".labels[].name"]);
  assert.ok(queued.timeouts.length > 0 && queued.timeouts.every(timeout => timeout[0] === "30s"), "every gh call is time-bounded");

  // Derived from the picker's own export, pinned against the expected set so
  // removing a label from production cannot shrink the case population.
  assert.deepEqual(waitingOnHumanLabels(), ["needs-human", "ready-for-human", "wayfinder:grilling", "factory:blocked"]);
  for (const held of waitingOnHumanLabels()) {
    const waiting = parkCase({ labels: ["ready-for-agent", held] });
    assert.match(waiting.comment, new RegExp(`waiting on a human \\(${held.replace(":", "\\:")}\\)`));
    assert.deepEqual(waiting.labels, ["factory:blocked", "needs-human"]);
  }

  const unlabelled = parkCase({ labels: [] });
  assert.match(unlabelled.comment, /@owner #77 is not in the ready queue/);
  assert.deepEqual(unlabelled.labels, ["factory:blocked", "needs-human"]);

  const reused = parkCase({ labels: ["ready-for-agent"], existingBlocker: 77 });
  assert.equal(reused.created, undefined, "an open blocker is reused, not duplicated");

  const customBlocked = parkCase({ labels: ["ready-for-agent", "custom:blocked"], blockedLabel: "custom:blocked" });
  assert.match(customBlocked.comment, /waiting on a human \(custom:blocked\)/);
  assert.deepEqual(customBlocked.labels, ["custom:blocked", "needs-human"]);

  const retriedEdit = parkCase({ labels: [], failEditOnce: true });
  assert.match(retriedEdit.comment, /not in the ready queue/);
  assert.deepEqual(retriedEdit.labels, ["factory:blocked", "needs-human"]);
  const editCalls = retriedEdit.calls.filter(call => call[0] === "pr" && call[1] === "edit");
  assert.equal(editCalls.length, 2, "an idempotent label edit is retried once");
  assert.deepEqual(editCalls[0], editCalls[1]);
});

test("the park shell refuses to file a duplicate when blocker lookup fails", () => {
  const failed = parkCase({ labels: ["ready-for-agent"], failList: true });
  assert.equal(failed.failed, true);
  assert.equal(failed.comment, "");
  assert.equal(failed.created, undefined);
  assert.equal(failed.calls.some(call => call[0] === "issue" && call[1] === "create"), false);
  assert.equal(failed.calls.filter(call => call[0] === "issue" && call[1] === "list").length, 2);
  assert.deepEqual(failed.sleeps, [["2"]]);
  assert.match(failed.combined, /::error title=Blocker lookup failed::/);
  assert.match(failed.combined, /list lookup failed/);
});

test("the park shell re-lists by slug after an ambiguous create instead of duplicating", () => {
  const landed = parkCase({ labels: ["ready-for-agent"], failCreateOnceLanded: true });
  assert.equal(landed.failed, false);
  assert.match(landed.comment, /factory:blocked-by:#77/);
  assert.equal(landed.calls.filter(call => call[0] === "issue" && call[1] === "create").length, 1,
    "the landed Issue is reused, not re-created");
  assert.ok(landed.calls.filter(call => call[0] === "issue" && call[1] === "list").length >= 2,
    "the slug is re-listed after the ambiguous failure");

  const lagged = parkCase({ labels: ["ready-for-agent"], failCreateOnceLanded: true, listLagAfterCreate: 2 });
  assert.equal(lagged.failed, false);
  assert.equal(lagged.calls.filter(call => call[0] === "issue" && call[1] === "create").length, 1,
    "search lag never triggers a second create");

  const neverFound = parkCase({ labels: ["ready-for-agent"], failCreateOnceLanded: true, listLagAfterCreate: 99, expectFailure: true });
  assert.equal(neverFound.failed, true);
  assert.equal(neverFound.calls.filter(call => call[0] === "issue" && call[1] === "create").length, 1);
  assert.equal(neverFound.comment, "");
});

test("the park shell retries unreadable labels, then escalates as unknown instead of unlabelled", () => {
  const unreadable = parkCase({ labels: ["ready-for-agent"], viewFailures: 3 });
  assert.match(unreadable.comment, /labels could not be read after 3 attempts/);
  assert.doesNotMatch(unreadable.comment, /is not in the ready queue/);
  assert.match(unreadable.combined, /::warning title=Blocker labels unreadable::/);
  assert.match(unreadable.combined, /label lookup failed/);
  assert.deepEqual(unreadable.sleeps, [["2"], ["4"]]);
  assert.deepEqual(unreadable.labels, ["factory:blocked", "needs-human"]);
  assert.equal(unreadable.timeouts.filter(timeout => timeout[2] === "issue" && timeout[3] === "view").length, 3);

  const recovered = parkCase({ labels: ["ready-for-agent"], viewFailures: 1 });
  assert.match(recovered.comment, /\*\*Queued for the factory\.\*\*/);
  assert.deepEqual(recovered.sleeps, [["2"]]);
  assert.deepEqual(recovered.labels, ["factory:blocked"]);

  const hung = parkCase({ labels: ["ready-for-agent"], hangView: true });
  assert.match(hung.comment, /labels could not be read after 3 attempts/);
  assert.equal(hung.timeouts.filter(timeout => timeout[2] === "issue" && timeout[3] === "view").length, 3);

  const waitingDown = parkCase({ labels: ["ready-for-agent"], failWaiting: true });
  assert.match(waitingDown.comment, /waiting labels could not be derived/, "a failed wait-set derivation escalates as unknown, never queues");
  assert.doesNotMatch(waitingDown.comment, /labels could not be read after 3 attempts/);
  assert.match(waitingDown.combined, /Waiting labels unavailable/);
  assert.deepEqual(waitingDown.labels, ["factory:blocked", "needs-human"]);

  const noOwner = parkCase({ labels: [], failOwner: true });
  assert.match(noOwner.comment, /@owner #77 is not in the ready queue/, "the repository owner is the fallback mention");
  assert.match(noOwner.combined, /::warning title=Owner lookup failed::/);
  assert.deepEqual(noOwner.labels, ["factory:blocked", "needs-human"]);
});

/** Run the real decisions sweep against a fake `gh`, as the recovery tests do. */
function sweep(blockerClosed: boolean, overrides: {
  labels?: Array<{ name: string }>;
  blockerLabels?: Array<{ name: string }>;
  envBlockedLabel?: string;
  envReadyLabel?: string;
  mode?: "pick" | "write";
  events?: Array<{ id: number; event: string; label?: { name: string }; created_at: string }>;
  comments?: Array<{ id: number; body: string; created_at: string; user: { login: string } }>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-blocker-"));
  const log = join(dir, "calls");
  const publisher = "github-actions[bot]";
  const blockedAt = "2026-01-03T10:00:00Z";
  const fixture = {
    issue: [{
      number: 59, state: "open", pull_request: {},
      labels: overrides.labels ?? [{ name: "factory:blocked" }, { name: "needs-human" }],
    }],
    events: overrides.events ?? [
      { id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: blockedAt },
      { id: 78, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:30Z" },
    ],
    comments: overrides.comments ?? [{
      id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.",
      created_at: blockedAt, user: { login: publisher },
    }],
  };
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const fixture = ${JSON.stringify(fixture)};
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_GH_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] !== "--method") {
  const endpoint = args[1];
  if (endpoint.includes("/comments?")) console.log(JSON.stringify([fixture.comments]));
  else if (endpoint.includes("/events?")) console.log(JSON.stringify([fixture.events]));
  else if (/pulls\\/\\d+$/.test(endpoint)) console.log(JSON.stringify([{ head: { sha: "b".repeat(40) } }]));
  else {
    const blocker = endpoint.match(/issues\\/(\\d+)$/);
    if (blocker && blocker[1] !== "59") {
      console.log(JSON.stringify([{ number: Number(blocker[1]), state: ${JSON.stringify(blockerClosed ? "closed" : "open")}, labels: ${JSON.stringify(overrides.blockerLabels ?? [])} }]));
    } else {
      console.log(JSON.stringify([fixture.issue]));
    }
  }
}
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts", ...(overrides.mode === "pick" ? ["--pick"] : [])], {
    cwd: root, encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_GH_CALLS: log, GITHUB_OUTPUT: "",
      GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner", FACTORY_DECISION_TARGET: "59",
      FACTORY_RUNTIME_SHA: "a".repeat(40), FACTORY_READY_LABEL: overrides.envReadyLabel ?? "",
      FACTORY_BLOCKED_LABEL: overrides.envBlockedLabel ?? "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return { dir, output: result.stdout.trim(), calls: readFileSync(log, "utf8") };
}

test("a parked Change carrying both holds resumes and loses both when its blocker closes", (t) => {
  const closed = sweep(true);
  t.after(() => rmSync(closed.dir, { recursive: true, force: true }));
  assert.equal(closed.output, "resumed=true");
  assert.match(closed.calls, /labels\/factory%3Ablocked/, "the park label is removed");
  assert.match(closed.calls, /labels\/needs-human/, "and the escalation label too");
  assert.match(closed.calls, /factory:unblocked:174/, "the resume is acknowledged");

  const open = sweep(false);
  t.after(() => rmSync(open.dir, { recursive: true, force: true }));
  assert.notEqual(open.output, "resumed=true", "an open blocker never resumes the Change");
  assert.doesNotMatch(open.calls, /factory:decision:/, "an open park gets no generic decision notice");
  assert.doesNotMatch(open.calls, /factory:block:unknown/, "an open park is not reclassified as unclassified");
});

test("an owner resume still clears an escalated park whose blocker is open", (t) => {
  const publisher = "github-actions[bot]";
  const resumed = sweep(false, {
    comments: [
      { id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.", created_at: "2026-01-03T10:00:00Z", user: { login: publisher } },
      { id: 2, body: "/factory resume", created_at: "2026-01-03T10:02:00Z", user: { login: "owner" } },
    ],
  });
  t.after(() => rmSync(resumed.dir, { recursive: true, force: true }));
  assert.equal(resumed.output, "resumed=true");
  assert.match(resumed.calls, /factory:resuming:78/, "the resume is acknowledged");
  assert.match(resumed.calls, /labels\/factory%3Ablocked/, "the park hold is cleared");
  assert.match(resumed.calls, /labels\/needs-human/, "the escalation hold is cleared");
  assert.match(resumed.calls, /factory:resume-pending/, "the wake handoff is persisted");
  assert.doesNotMatch(resumed.calls, /factory:block:unknown/, "no generic reclassification replaces the resume");
});

test("a queued blocker that later gains a waiting label is escalated once by the sweep", (t) => {
  const publisher = "github-actions[bot]";
  const parkComment = { id: 1, body: "<!-- factory:blocked-by:#174 -->\n**Parked on an unrelated blocker.**\n**Queued for the factory.**", created_at: "2026-01-03T10:00:00Z", user: { login: publisher } };
  const queuedOnly = [{ name: "factory:blocked" }];
  const waitingBlocker = [{ name: "ready-for-agent" }, { name: "needs-human" }];

  const picked = sweep(false, { mode: "pick", labels: queuedOnly, blockerLabels: waitingBlocker, comments: [parkComment] });
  t.after(() => rmSync(picked.dir, { recursive: true, force: true }));
  assert.equal(picked.output, "targets=[59]", "pick discovers the stale queued park read-only");
  const pickCalls = picked.calls.trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(pickCalls.some(call => call[0] === "issue" && (call[1] === "comment" || call[1] === "edit")), false);

  const escalated = sweep(false, { labels: queuedOnly, blockerLabels: waitingBlocker, comments: [parkComment] });
  t.after(() => rmSync(escalated.dir, { recursive: true, force: true }));
  assert.equal(escalated.output, "resumed=false");
  assert.match(escalated.calls, /factory:blocker-waiting:174:/, "the escalation is announced with a dedupe marker");
  assert.match(escalated.calls, /--add-label[^]]*needs-human|"needs-human"/, "the Change enters the owner lane");
  assert.doesNotMatch(escalated.calls, /factory:decision:/, "no generic notice replaces the park narrative");
  assert.doesNotMatch(escalated.calls, /factory:unblocked/, "the Change is not resumed");

  const fingerprint = escalated.calls.match(/factory:blocker-waiting:174:([a-f0-9]+)/)?.[1];
  assert.ok(fingerprint, "the escalation marker carries a fingerprint");
  const waitingMarker = `<!-- factory:blocker-waiting:174:${fingerprint} -->`;
  const again = sweep(false, {
    labels: queuedOnly, blockerLabels: waitingBlocker,
    comments: [parkComment, { id: 2, body: `${waitingMarker}\nAlready told.`, created_at: "2026-01-03T10:05:00Z", user: { login: publisher } }],
  });
  t.after(() => rmSync(again.dir, { recursive: true, force: true }));
  const againCalls = again.calls.trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(againCalls.some(call => call[0] === "issue" && call[1] === "comment"), false, "the marker dedupes the notice");
  assert.equal(againCalls.some(call => call[0] === "issue" && call[1] === "edit" && call.includes("needs-human")), true,
    "the hold is re-applied even when the notice is deduped");
});

test("pick targets an owner-resumed open park and a custom-blocked waiting blocker, without writing", (t) => {
  const publisher = "github-actions[bot]";
  const comments = [
    { id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.", created_at: "2026-01-03T10:00:00Z", user: { login: publisher } },
    { id: 2, body: "/factory resume", created_at: "2026-01-03T10:02:00Z", user: { login: "owner" } },
  ];
  const pickedResume = sweep(false, { mode: "pick", comments });
  t.after(() => rmSync(pickedResume.dir, { recursive: true, force: true }));
  assert.equal(pickedResume.output, "targets=[59]");
  const resumeCalls = pickedResume.calls.trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(resumeCalls.some(call => call[0] === "issue" && (call[1] === "comment" || call[1] === "edit")), false);

  const custom = sweep(false, {
    labels: [{ name: "custom:blocked" }],
    blockerLabels: [{ name: "ready-for-agent" }, { name: "custom:blocked" }],
    envBlockedLabel: "custom:blocked",
    comments: [comments[0]],
  });
  t.after(() => rmSync(custom.dir, { recursive: true, force: true }));
  assert.match(custom.calls, /factory:blocker-waiting:174:/, "the configured blocked label counts as waiting");
  assert.match(custom.calls, /"needs-human"/, "the Change enters the owner lane");
});

test("a custom blocked label is the held label the sweep fetches and clears", (t) => {
  const custom = sweep(true, {
    labels: [{ name: "custom:blocked" }, { name: "needs-human" }],
    envBlockedLabel: "custom:blocked",
  });
  t.after(() => rmSync(custom.dir, { recursive: true, force: true }));
  assert.equal(custom.output, "resumed=true");
  assert.match(custom.calls, /labels\/custom%3Ablocked/, "the custom hold is removed on blocker close");
  assert.match(custom.calls, /labels\/needs-human/);
});

test("a queued blocker that loses its ready label is escalated by the sweep", (t) => {
  const publisher = "github-actions[bot]";
  const lost = sweep(false, {
    labels: [{ name: "factory:blocked" }],
    blockerLabels: [],
    comments: [{ id: 1, body: "<!-- factory:blocked-by:#174 -->\n**Parked on an unrelated blocker.**\n**Queued for the factory.**", created_at: "2026-01-03T10:00:00Z", user: { login: publisher } }],
  });
  t.after(() => rmSync(lost.dir, { recursive: true, force: true }));
  assert.equal(lost.output, "resumed=false");
  assert.match(lost.calls, /factory:blocker-waiting:174:/);
  assert.match(lost.calls, /no longer carries/);
  assert.match(lost.calls, /"needs-human"/);
  assert.doesNotMatch(lost.calls, /factory:decision:/);
});

test("a padded custom ready label is honoured by the sweep missing-ready check", (t) => {
  const publisher = "github-actions[bot]";
  const comments = [{ id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.", created_at: "2026-01-03T10:00:00Z", user: { login: publisher } }];
  const offered = sweep(false, {
    labels: [{ name: "factory:blocked" }], blockerLabels: [{ name: "custom-ready" }],
    envReadyLabel: " custom-ready ", comments,
  });
  t.after(() => rmSync(offered.dir, { recursive: true, force: true }));
  assert.equal(offered.output, "resumed=false");
  assert.doesNotMatch(offered.calls, /blocker-waiting/, "a padded ready label still counts as offered");

  const stale = sweep(false, {
    labels: [{ name: "factory:blocked" }], blockerLabels: [{ name: "ready-for-agent" }],
    envReadyLabel: " custom-ready ", comments,
  });
  t.after(() => rmSync(stale.dir, { recursive: true, force: true }));
  assert.match(stale.calls, /blocker-waiting:174:/, "the default label no longer counts under a custom ready label");
  assert.match(stale.calls, /no longer carries `custom-ready`/);
});

test("a duplicate decide run does not strip the pending handoff after an unblocked ack", (t) => {
  const publisher = "github-actions[bot]";
  const held = sweep(true, {
    labels: [{ name: "factory:resume-pending" }, { name: "scope:keep" }],
    comments: [{
      id: 9, body: "<!-- factory:unblocked:174 -->\nBlocker #174 is closed. Resuming this work.",
      created_at: "2026-01-03T10:01:00Z", user: { login: publisher },
    }],
    events: [
      { id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: "2026-01-03T10:00:00Z" },
      { id: 78, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:30Z" },
    ],
  });
  t.after(() => rmSync(held.dir, { recursive: true, force: true }));
  const calls = held.calls.trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(calls.some(call => call.includes("DELETE") && call.some(arg => arg.includes("factory%3Aresume-pending"))), false,
    "the pending label survives until wake completes it");
  assert.equal(calls.some(call => call.includes("DELETE") && call.some(arg => arg.includes("scope%3Akeep"))), false);
});

test("a crash after the unblocked ack still completes on the next sweep", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-pending-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const publisher = "github-actions[bot]";
  const blockedAt = "2026-01-03T10:00:00Z";
  writeFileSync(statePath, JSON.stringify({
    failRemoveOnce: true,
    clock: 2,
    issue: { number: 59, state: "open", pull_request: {}, labels: [{ name: "factory:blocked" }, { name: "needs-human" }] },
    comments: [{ id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.", created_at: blockedAt, user: { login: publisher } }],
    events: [
      { id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: blockedAt },
      { id: 78, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:30Z" },
    ],
  }));
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.STATE, "utf8"));
const save = () => fs.writeFileSync(process.env.STATE, JSON.stringify(state));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const endpoint = args.find(arg => arg.startsWith("repos/")) ?? "";
if (args.includes("DELETE")) {
  const label = decodeURIComponent(endpoint.split("/").at(-1));
  if (state.failRemoveOnce && label === "needs-human") {
    state.failRemoveOnce = false;
    save();
    process.stderr.write("simulated label removal failure\\n");
    process.exit(1);
  }
  state.issue.labels = state.issue.labels.filter(item => item.name !== label);
  state.events.push({ id: 200 + state.clock, event: "unlabeled", label: { name: label }, created_at: "2026-01-03T10:0" + state.clock + ":00Z" });
  state.clock += 1;
  save();
} else if (args[0] === "api") {
  if (endpoint.includes("/comments?")) console.log(JSON.stringify([state.comments]));
  else if (endpoint.includes("/events?")) console.log(JSON.stringify([state.events]));
  else if (/pulls\\/\\d+$/.test(endpoint)) console.log(JSON.stringify([{ head: { sha: "b".repeat(40) } }]));
  else if (/issues\\/174$/.test(endpoint)) console.log(JSON.stringify([{ number: 174, state: "closed", labels: [] }]));
  else console.log(JSON.stringify([[state.issue]]));
} else if (args[0] === "issue" && args[1] === "comment") {
  state.comments.push({ id: 99, body: args[args.indexOf("--body") + 1], created_at: "2026-01-03T10:01:00Z", user: { login: "github-actions[bot]" } });
  save();
} else if (args[0] === "issue" && args[1] === "edit") {
  const label = args[args.indexOf("--add-label") + 1];
  if (!state.issue.labels.some(item => item.name === label)) state.issue.labels.push({ name: label });
  save();
} else if (args[0] === "label" && args[1] === "create") {
} else {
  throw new Error("Unexpected gh call: " + args.join(" "));
}
`, { mode: 0o755 });
  const callsPath = join(dir, "calls.jsonl");
  const run = () => spawnSync(process.execPath, ["scripts/factory/decisions.ts"], {
    cwd: root, encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, STATE: statePath, CALLS: callsPath,
      GITHUB_OUTPUT: "", GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner", FACTORY_DECISION_TARGET: "59",
      FACTORY_RUNTIME_SHA: "a".repeat(40), FACTORY_READY_LABEL: "", FACTORY_BLOCKED_LABEL: "",
    },
  });
  const first = run();
  assert.notEqual(first.status, 0, "the injected removal failure surfaces");
  const midway = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(midway.issue.labels.map((label: { name: string }) => label.name).sort(),
    ["factory:resume-pending", "needs-human"]);
  assert.equal(midway.comments.filter((comment: { body: string }) => comment.body.includes("factory:unblocked:174")).length, 1);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), "resumed=true", "the next sweep completes the interrupted handoff");
  const done = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(done.issue.labels.map((label: { name: string }) => label.name), ["factory:resume-pending"]);
  assert.equal(done.comments.filter((comment: { body: string }) => comment.body.includes("factory:unblocked:174")).length, 1,
    "the ack is not posted twice");
  assert.equal(done.comments.some((comment: { body: string }) => comment.body.includes("factory:decision:")), false);
});

test("a crash on the unblocked ack still completes on the next sweep", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ack-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const publisher = "github-actions[bot]";
  const blockedAt = "2026-01-03T10:00:00Z";
  writeFileSync(statePath, JSON.stringify({
    failAckOnce: true,
    clock: 2,
    issue: { number: 59, state: "open", pull_request: {}, labels: [{ name: "factory:blocked" }, { name: "needs-human" }] },
    comments: [{ id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.", created_at: blockedAt, user: { login: publisher } }],
    events: [
      { id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: blockedAt },
      { id: 78, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:30Z" },
    ],
  }));
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.STATE, "utf8"));
const save = () => fs.writeFileSync(process.env.STATE, JSON.stringify(state));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const endpoint = args.find(arg => arg.startsWith("repos/")) ?? "";
if (args.includes("DELETE")) {
  const label = decodeURIComponent(endpoint.split("/").at(-1));
  state.issue.labels = state.issue.labels.filter(item => item.name !== label);
  state.events.push({ id: 200 + state.clock, event: "unlabeled", label: { name: label }, created_at: "2026-01-03T10:0" + state.clock + ":00Z" });
  state.clock += 1;
  save();
} else if (args[0] === "api") {
  if (endpoint.includes("/comments?")) console.log(JSON.stringify([state.comments]));
  else if (endpoint.includes("/events?")) console.log(JSON.stringify([state.events]));
  else if (/pulls\\/\\d+$/.test(endpoint)) console.log(JSON.stringify([{ head: { sha: "b".repeat(40) } }]));
  else if (/issues\\/174$/.test(endpoint)) console.log(JSON.stringify([{ number: 174, state: "closed", labels: [] }]));
  else console.log(JSON.stringify([[state.issue]]));
} else if (args[0] === "issue" && args[1] === "comment") {
  const body = args[args.indexOf("--body") + 1];
  if (state.failAckOnce && body.includes("factory:unblocked:")) {
    state.failAckOnce = false;
    save();
    process.stderr.write("simulated ack failure\\n");
    process.exit(1);
  }
  state.comments.push({ id: 99, body, created_at: "2026-01-03T10:01:00Z", user: { login: "github-actions[bot]" } });
  save();
} else if (args[0] === "issue" && args[1] === "edit") {
  const label = args[args.indexOf("--add-label") + 1];
  if (!state.issue.labels.some(item => item.name === label)) state.issue.labels.push({ name: label });
  save();
} else if (args[0] === "label" && args[1] === "create") {
} else {
  throw new Error("Unexpected gh call: " + args.join(" "));
}
`, { mode: 0o755 });
  const callsPath = join(dir, "calls.jsonl");
  const run = () => spawnSync(process.execPath, ["scripts/factory/decisions.ts"], {
    cwd: root, encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, STATE: statePath, CALLS: callsPath,
      GITHUB_OUTPUT: "", GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner", FACTORY_DECISION_TARGET: "59",
      FACTORY_RUNTIME_SHA: "a".repeat(40), FACTORY_READY_LABEL: "", FACTORY_BLOCKED_LABEL: "",
    },
  });
  const first = run();
  assert.notEqual(first.status, 0, "the injected ack failure surfaces");
  const midway = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(midway.issue.labels.map((label: { name: string }) => label.name).sort(),
    ["factory:blocked", "factory:resume-pending", "needs-human"]);
  assert.equal(midway.comments.filter((comment: { body: string }) => comment.body.includes("factory:unblocked:174")).length, 0);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), "resumed=true", "the next sweep completes the interrupted handoff");
  const done = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual(done.issue.labels.map((label: { name: string }) => label.name), ["factory:resume-pending"]);
  assert.equal(done.comments.filter((comment: { body: string }) => comment.body.includes("factory:unblocked:174")).length, 1);
  assert.equal(done.comments.some((comment: { body: string }) => comment.body.includes("factory:decision:")), false,
    "no spurious generic notice replaces the interrupted ack");
});

test("an earlier park cycle's ack does not suppress the new ack", (t) => {
  const publisher = "github-actions[bot]";
  const staleAck = {
    id: 2, body: "<!-- factory:unblocked:174 -->\nEarlier cycle.", created_at: "2026-01-03T09:00:00Z",
    user: { login: publisher },
  };
  const rerun = sweep(true, {
    comments: [
      { id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked again.", created_at: "2026-01-03T09:59:58Z", user: { login: publisher } },
      staleAck,
    ],
  });
  t.after(() => rmSync(rerun.dir, { recursive: true, force: true }));
  assert.equal(rerun.output, "resumed=true");
  const ackCalls = rerun.calls.trim().split("\n").map(line => JSON.parse(line) as string[])
    .filter(call => call[0] === "issue" && call[1] === "comment" && call.some(arg => arg.includes("factory:unblocked:174")));
  assert.equal(ackCalls.length, 1, "a fresh ack is posted for the current hold, not suppressed by the earlier cycle's");
});
