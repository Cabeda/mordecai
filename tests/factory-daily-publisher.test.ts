import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "./fixtures/clean-env.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE_ISSUE = path.join(ROOT, "scripts/daily-review/file-issue.mjs");
const DIGEST = path.join(ROOT, "scripts/daily-review/digest.mjs");
const BOT = "mordecai-factory[bot]";
const REPO = "o/r";
const DATE = "2026-12-17";

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

// A stub `gh`, like tests/fixtures/factory-gh.mjs: state in a JSON file, every call recorded.
const FAKE_GH = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const stateFile = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const argv = process.argv.slice(2);
const call = { argv };
const at = argv.indexOf("--input");
if (at >= 0) call.body = JSON.parse(readFileSync(argv[at + 1], "utf8"));
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(call) + "\\n");
// Parse like gh: flags that take a value swallow it, so a --jq expression or a
// --input path is never mistaken for the route. Unknown flags are errors.
const WITH_VALUE = new Set(["--method", "-X", "--input", "--jq", "-q", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--hostname", "--cache", "-t", "--template", "-p", "--preview"]);
const BOOLEAN = new Set(["--paginate", "--slurp", "--silent", "-i", "--include", "--verbose"]);
const positional = [];
let method = "GET";
for (let i = 1; i < argv.length; i += 1) {
  const arg = argv[i];
  if (WITH_VALUE.has(arg)) { if (arg === "--method" || arg === "-X") method = argv[i + 1]; i += 1; }
  else if (BOOLEAN.has(arg)) continue;
  else if (arg.startsWith("-")) { console.error("fake gh: unknown api flag " + arg); process.exit(1); }
  else positional.push(arg);
}
const route = positional[0];
if (argv[0] !== "api" || positional.length !== 1) { console.error("unexpected gh call"); process.exit(1); }
if (argv.includes("--slurp") && !argv.includes("--paginate")) { console.error("--paginate is required when using --slurp"); process.exit(1); }
const ISSUES = /^repos\\/o\\/r\\/issues(\\?.*)?$/;
const ISSUES_ROOT = /^repos\\/o\\/r\\/issues$/;
const ISSUE = /^repos\\/o\\/r\\/issues\\/\\d+$/;
const allowed = (method === "GET" && ISSUES.test(route)) || (method === "POST" && ISSUES_ROOT.test(route)) || (method === "PATCH" && ISSUE.test(route));
if (!allowed) { console.error("fake gh: unexpected request " + method + " " + route); process.exit(1); }
const save = () => writeFileSync(stateFile, JSON.stringify(state));
if (method === "GET") {
  const url = new URL("https://x/" + route);
  const want = url.searchParams.get("state");
  const page = Number(url.searchParams.get("page") ?? 1);
  const per = Number(url.searchParams.get("per_page") ?? 30);
  const rows = state.issues.filter((i) => want === "all" || i.state === want);
  console.log(JSON.stringify(rows.slice((page - 1) * per, page * per)));
} else if (method === "POST") {
  const number = state.next++;
  state.issues.push({ number, state: "open", title: call.body.title, body: call.body.body,
    labels: call.body.labels.map((name) => ({ name })), user: { login: process.env.FAKE_GH_AUTHOR }, closed_at: null });
  save();
  console.log(JSON.stringify({ number }));
} else if (method === "PATCH") {
  const number = Number(route.split("/").at(-1));
  const issue = state.issues.find((i) => i.number === number);
  Object.assign(issue, call.body);
  save();
  console.log(JSON.stringify({ number }));
}
`;

const hash = (fingerprint: string) => createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);
const marker = (fingerprint: string) => `<!-- factory:daily-finding:${hash(fingerprint)} -->`;

interface Issue { pull_request?: Record<string, unknown>; number: number; state: string; title: string; body: string; labels: { name: string }[]; user: { login: string }; closed_at: string | null }
const issue = (over: Partial<Issue> & { number: number }): Issue => ({
  state: "open", title: "t", body: "", labels: [{ name: "factory:explored" }], user: { login: BOT }, closed_at: null, ...over,
});

function harness(options: { issues?: Issue[]; config?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "mordecai-publisher-"));
  scratch.push(dir);
  mkdirSync(path.join(dir, "bin"));
  mkdirSync(path.join(dir, "work"));
  writeFileSync(path.join(dir, "bin/gh"), FAKE_GH);
  chmodSync(path.join(dir, "bin/gh"), 0o755);
  const state = path.join(dir, "state.json");
  const log = path.join(dir, "calls.log");
  writeFileSync(state, JSON.stringify({ issues: options.issues ?? [], next: 100 }));
  writeFileSync(log, "");
  const config = path.join(dir, "factory.json");
  writeFileSync(config, JSON.stringify({
    version: 1,
    modules: { scheduledReview: {} },
    ...options.config,
  }));
  const run = (script: string, args: string[], input: string, extraEnv: Record<string, string> = {}) => {
    const summary = path.join(dir, "summary.md");
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: path.join(dir, "work"),
      input,
      encoding: "utf8",
      env: cleanEnv({
        PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
        FAKE_GH_STATE: state, FAKE_GH_LOG: log, FAKE_GH_AUTHOR: BOT,
        FACTORY_CONFIG: config, GITHUB_REPOSITORY: REPO, GITHUB_STEP_SUMMARY: summary,
        FACTORY_DAILY_DATE: DATE, ...extraEnv,
      }),
    });
    return {
      status: result.status, stdout: result.stdout, stderr: result.stderr,
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    };
  };
  /** Calls the fake `gh` directly, as the publisher would. */
  const gh = (...args: string[]) => spawnSync(process.execPath, [path.join(dir, "bin/gh"), ...args], {
    encoding: "utf8",
    env: cleanEnv({ FAKE_GH_STATE: state, FAKE_GH_LOG: log, FAKE_GH_AUTHOR: BOT }),
  });
  return {
    dir,
    run,
    gh,
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; body?: Record<string, any> }),
    writes: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((c: { argv: string[] }) => c.argv.includes("--method")) as { argv: string[]; body: Record<string, any> }[],
    issues: () => (JSON.parse(readFileSync(state, "utf8")) as { issues: Issue[] }).issues,
    report: () => JSON.parse(readFileSync(path.join(dir, "work/.factory-daily/publish-report.json"), "utf8")),
  };
}

const finding = (n: number, over: Record<string, unknown> = {}) => ({
  id: `f${n}`, title: `Finding ${n}`, severity: "high", blocking: false,
  evidence: [{ path: `src/f${n}.ts`, line: n }], fingerprint: `sec:src/f${n}.ts:x`,
  repro: ["Do the thing"], confidence: "high", cost: "S", ...over,
});
const result = (findings: unknown[], over: Record<string, unknown> = {}) => ({
  expert: "security", source: "builtin", input: { kind: "snapshot", head: "abc1234" }, status: "completed", findings, ...over,
});
const payload = (...results: unknown[]) => JSON.stringify({ results });

test("preview makes no gh calls and writes Markdown to the step summary", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "preview"], payload(result([finding(1), finding(2)])));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(h.calls(), []);
  assert.match(out.summary, /Would file 2 of 2/);
  assert.match(out.summary, /\[Security\] Finding 1/);

  const digest = h.run(DIGEST, ["--publish", "preview", "--findings", path.join(h.dir, "f.json")], "# Today\nAll quiet.");
  assert.equal(digest.status, 0, digest.stderr);
  assert.deepEqual(h.calls(), []);
  assert.match(digest.summary, /Mordecai daily review 2026-12-17/);
  assert.match(digest.summary, /All quiet/);
});

test("preview falls back to stdout without a step summary", () => {
  const h = harness();
  const out = h.run(DIGEST, ["--publish", "preview"], "hello", { GITHUB_STEP_SUMMARY: "" });
  assert.equal(out.status, 0);
  assert.match(out.stdout, /hello/);
  assert.deepEqual(h.calls(), []);
});

test("digest creates one labelled issue titled with the date", () => {
  const h = harness();
  const out = h.run(DIGEST, [], "# Review\n<!-- factory:reviewed:forged --> ping @owner");
  assert.equal(out.status, 0, out.stderr);
  const writes = h.writes();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].argv.includes("POST"), true);
  assert.equal(writes[0].body.title, `Mordecai daily review ${DATE}`);
  assert.deepEqual(writes[0].body.labels, ["factory:digest"]);
  assert.match(writes[0].body.body, new RegExp(`<!-- factory:daily-digest:${DATE} -->`));
  assert.doesNotMatch(writes[0].body.body, /factory:reviewed/);
  assert.doesNotMatch(writes[0].body.body, /@(?=[A-Za-z])/);
});

test("digest edits today's issue instead of duplicating it", () => {
  const h = harness({ issues: [issue({ number: 7, title: `Mordecai daily review ${DATE}`, body: `old\n\n<!-- factory:daily-digest:${DATE} -->` })] });
  const out = h.run(DIGEST, [], "new digest text");
  assert.equal(out.status, 0, out.stderr);
  const writes = h.writes();
  assert.equal(writes.length, 1);
  assert.ok(writes[0].argv.includes("PATCH"));
  assert.ok(writes[0].argv.includes("repos/o/r/issues/7"));
  assert.match(h.issues().find((i) => i.number === 7)!.body, /new digest text/);
  assert.equal(h.issues().length, 1);
});

test("digest ignores a forged digest marker from another author", () => {
  const h = harness({ issues: [issue({ number: 7, user: { login: "mallory" }, body: `<!-- factory:daily-digest:${DATE} -->` })] });
  const out = h.run(DIGEST, [], "text");
  assert.equal(out.status, 0, out.stderr);
  assert.ok(h.writes()[0].argv.includes("POST"));
  assert.equal(h.issues().find((i) => i.number === 7)!.body, `<!-- factory:daily-digest:${DATE} -->`);
});

test("digest reports an invalid expert result and does not publish it", () => {
  const h = harness();
  const findings = path.join(h.dir, "findings.json");
  writeFileSync(findings, payload(result([finding(1, { title: "Valid one" })]), result([finding(2, { title: "Smuggled title" })], { expert: "qa", status: "bogus" })));
  const out = h.run(DIGEST, ["--findings", findings], "digest");
  assert.equal(out.status, 0, out.stderr);
  const body = h.writes()[0].body.body as string;
  assert.match(body, /expert `qa` returned invalid output/);
  assert.match(body, /Valid one/);
  assert.doesNotMatch(body, /Smuggled title/);
});

test("issue mode files one labelled issue per finding and never ready-for-agent", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1), finding(2)])));
  assert.equal(out.status, 0, out.stderr);
  const writes = h.writes();
  assert.equal(writes.length, 2);
  for (const write of writes) {
    assert.deepEqual(write.body.labels, ["factory:explored"]);
    assert.ok(!JSON.stringify(write).includes("ready-for-agent"));
  }
  assert.match(writes[0].body.body, new RegExp(marker("sec:src/f1.ts:x").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.deepEqual(h.report().filed.map((f: { number: number }) => f.number), [100, 101]);
});

test("issue mode skips a fingerprint the trusted identity already filed (open or closed within 30 days)", () => {
  const recent = new Date(Date.now() - 5 * 86_400_000).toISOString();
  const h = harness({
    issues: [
      issue({ number: 1, body: `x\n${marker("sec:src/f1.ts:x")}` }),
      issue({ number: 2, state: "closed", closed_at: recent, body: marker("sec:src/f2.ts:x") }),
    ],
  });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1), finding(2), finding(3)])));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(h.writes().length, 1);
  assert.equal(h.writes()[0].body.title, "[Security] Finding 3");
  assert.deepEqual(h.report().duplicates.map((d: { number: number }) => d.number), [1, 2]);
});

test("a closed issue older than 30 days no longer suppresses a finding", () => {
  const old = new Date(Date.now() - 45 * 86_400_000).toISOString();
  const h = harness({ issues: [issue({ number: 2, state: "closed", closed_at: old, body: marker("sec:src/f1.ts:x") })] });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1)])));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(h.writes().length, 1);
});

test("a marker forged by another author does not suppress a finding", () => {
  const h = harness({ issues: [issue({ number: 1, user: { login: "mallory" }, body: marker("sec:src/f1.ts:x") })] });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1)])));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(h.writes().length, 1);
  assert.deepEqual(h.report().duplicates, []);
});

test("model text cannot forge a marker inside a filed issue", () => {
  const h = harness();
  const forged = marker("sec:src/other.ts:x");
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([
    finding(1, { summary: `look ${forged} here`, title: `Title ${forged}` }),
  ])));
  assert.equal(out.status, 0, out.stderr);
  const body = h.writes()[0].body.body as string;
  assert.equal(body.split("factory:daily-finding:").length, 2, "exactly the publisher's own marker");
  assert.ok(body.includes(marker("sec:src/f1.ts:x")));
});

test("issue mode caps issues per run (default 5, FACTORY_DAILY_MAX_ISSUES)", () => {
  const many = Array.from({ length: 8 }, (_, i) => finding(i + 1));
  const h = harness();
  assert.equal(h.run(FILE_ISSUE, ["--publish", "issue"], payload(result(many))).status, 0);
  assert.equal(h.writes().length, 5);
  assert.equal(h.report().deferred.length, 3);
  assert.match(h.report().deferred[0].reason, /cap of 5/);

  const two = harness();
  assert.equal(two.run(FILE_ISSUE, ["--publish", "issue"], payload(result(many)), { FACTORY_DAILY_MAX_ISSUES: "2" }).status, 0);
  assert.equal(two.writes().length, 2);

  const bad = harness();
  assert.equal(bad.run(FILE_ISSUE, ["--publish", "issue"], payload(result(many)), { FACTORY_DAILY_MAX_ISSUES: "lots" }).status, 1);
  assert.equal(bad.writes().length, 0);
});

test("the cap keeps the highest-severity findings", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([
    finding(1, { severity: "medium" }), finding(2, { severity: "critical" }), finding(3, { severity: "high" }),
  ])), { FACTORY_DAILY_MAX_ISSUES: "2" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(h.writes().map((w) => w.body.title), ["[Security] Finding 2", "[Security] Finding 3"]);
});

test("findings below the bar are deferred, not filed", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([
    finding(1, { severity: "low" }), finding(2, { confidence: "low" }), finding(3, { cost: "L" }),
    finding(4, { repro: undefined }), finding(5),
  ])));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(h.writes().map((w) => w.body.title), ["[Security] Finding 5"]);
  assert.equal(h.report().deferred.length, 4);
});

test("promotion is never applied by the publisher, even when delivery accepts untriaged work", () => {
  const eligible = finding(1, {
    files: ["src/lib/calendar.ts"],
    autonomy: { door: "two-way", rollback: "Revert", effects: "none", decisions: [] },
  });
  const h = harness({ config: { modules: { scheduledReview: {}, delivery: {}, triage: { mode: "handle" } } } });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([eligible])));
  assert.equal(out.status, 0, out.stderr);
  const [write] = h.writes();
  assert.deepEqual(write.body.labels, ["factory:explored"]);
  assert.ok(!JSON.stringify(h.calls()).includes("ready-for-agent"));
  assert.match(write.body.body, /Promotion check: this finding meets the evidence bar/);

  // Without delivery accepting untriaged work the decision is not even consulted.
  const off = harness();
  assert.equal(off.run(FILE_ISSUE, ["--publish", "issue"], payload(result([eligible]))).status, 0);
  assert.doesNotMatch(off.writes()[0].body.body, /Promotion check/);
});

test("digest mode files no per-finding issues and leaves publication to digest.mjs", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "digest"], payload(result([finding(1)])));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(h.calls(), []);
  assert.match(out.stdout, /digest mode/);
});

test("invalid results are reported and never filed; legacy output still works", () => {
  const h = harness();
  const legacy = {
    findings: [{
      role: "security", severity: "P1", confidence: "high", cost: "S", title: "Legacy finding",
      evidence: ["src/a.ts:3 — bad"], repro: ["step"], fingerprint: "security:src/a.ts:legacy",
    }],
  };
  const ok = h.run(FILE_ISSUE, ["--publish", "issue"], JSON.stringify(legacy));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(h.writes().length, 1);
  assert.equal(h.writes()[0].body.title, "[Security] Legacy finding");

  const bad = harness();
  const out = bad.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1)], { expert: "qa", findings: "nope" })));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(bad.writes().length, 0);
  assert.match(out.stdout, /expert qa returned invalid output/);
});

test("unparseable findings never reach GitHub", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], "not json");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(h.writes().length, 0);
  assert.match(out.stdout, /expert findings.json returned invalid output/);
});

test("bodies travel through --input files, never argv", () => {
  const h = harness();
  const hostile = "--field x=$(touch pwned) `id` ; rm -rf /";
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1, { title: hostile, summary: hostile })])));
  assert.equal(out.status, 0, out.stderr);
  for (const call of h.calls()) {
    assert.ok(!call.argv.join(" ").includes("touch pwned"));
  }
  assert.ok(h.writes()[0].argv.includes("--input"));
  assert.ok(!existsSync(path.join(h.dir, "work/pwned")));
});

test("an unknown publish mode is refused", () => {
  const h = harness();
  const out = h.run(FILE_ISSUE, ["--publish", "everywhere"], payload(result([])));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /Invalid --publish/);
});

test("resolvePublishMode: an empty flag defers to scheduledReview.publish (in the workflows' words), then digest", async () => {
  const { resolvePublishMode } = await import("../scripts/daily-review/lib.mjs");
  const config = { modules: { scheduledReview: { publish: "issues" } } };
  assert.equal(resolvePublishMode(undefined, {}, config), "issue");
  assert.equal(resolvePublishMode("preview", {}, config), "preview");
  assert.equal(resolvePublishMode(undefined, { FACTORY_DAILY_PUBLISH: "  " }, config), "issue");
  assert.equal(resolvePublishMode(undefined, {}, undefined), "digest");
  // A non-empty FACTORY_DAILY_PUBLISH beats the configured mode; the flag beats both.
  assert.equal(resolvePublishMode(undefined, { FACTORY_DAILY_PUBLISH: "preview" }, config), "preview");
  assert.equal(resolvePublishMode(undefined, { FACTORY_DAILY_PUBLISH: " digest " }, config), "digest");
  assert.equal(resolvePublishMode("issue", { FACTORY_DAILY_PUBLISH: "preview" }, config), "issue");
  assert.equal(resolvePublishMode("preview", { FACTORY_DAILY_PUBLISH: "digest" }, undefined), "preview");
  // The configuration's words map to the workflows': summary is preview, webhook has no runtime yet.
  for (const [publish, mode] of [["summary", "preview"], ["digest", "digest"], ["issues", "issue"], ["webhook", "preview"]]) {
    assert.equal(resolvePublishMode(undefined, {}, { modules: { scheduledReview: { publish } } }), mode, publish);
  }
  assert.throws(() => resolvePublishMode(undefined, {}, { modules: { scheduledReview: { publish: "email" } } }), /Invalid --publish/);
});

test("a pull request authored by the orchestrator login with a finding marker does not suppress filing", () => {
  const h = harness({ issues: [issue({ number: 1, pull_request: { url: "https://x/pull/1" }, body: marker("sec:src/f1.ts:x") })] });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(result([finding(1)])));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(h.writes().length, 1);
  assert.deepEqual(h.report().duplicates, []);
});

test("a tester finding with a repro but no acceptance test is deferred, not filed", () => {
  const h = harness();
  const tester = (findings: unknown[]) => result(findings, { expert: "tester" });
  const out = h.run(FILE_ISSUE, ["--publish", "issue"], payload(tester([
    finding(1), finding(2, { acceptance: ["A test that fails on the bug"] }),
  ])));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(h.writes().map((w) => w.body.title), ["[Tester] Finding 2"]);
  assert.equal(h.report().deferred.length, 1);
});

test("the fake gh is as strict as gh: routes, flag values, methods and --slurp", () => {
  const h = harness();
  // A --jq value shaped like a route is not the route.
  assert.equal(h.gh("api", "--jq", "repos/x/y", `repos/${REPO}/issues?state=all`).status, 0);
  assert.equal(h.gh("api", "--method", "GET", "--jq", ".", `repos/${REPO}/issues?state=open`).stdout.trim(), "[]");
  // Unknown flags, a second route and --slurp without --paginate are rejected.
  assert.equal(h.gh("api", "--bogus", `repos/${REPO}/issues`).status, 1);
  assert.equal(h.gh("api", `repos/${REPO}/issues`, `repos/${REPO}/labels`).status, 1);
  assert.equal(h.gh("api", "--slurp", `repos/${REPO}/issues`).status, 1);
  // Writes to anything but the issues routes fail, and so do other methods.
  const body = path.join(h.dir, "body.json");
  writeFileSync(body, JSON.stringify({ title: "t", body: "b", labels: [] }));
  assert.equal(h.gh("api", "--method", "POST", `repos/${REPO}/labels`, "--input", body).status, 1);
  assert.equal(h.gh("api", "--method", "POST", `repos/${REPO}/issues/1`, "--input", body).status, 1);
  assert.equal(h.gh("api", "--method", "PATCH", `repos/${REPO}/issues`, "--input", body).status, 1);
  assert.equal(h.gh("api", "--method", "DELETE", `repos/${REPO}/issues/1`).status, 1);
  assert.equal(h.gh("api", "--method", "POST", `repos/other/repo/issues`, "--input", body).status, 1);
  assert.equal(h.issues().length, 0, "a rejected write changes nothing");
  assert.equal(h.gh("api", "--method", "POST", `repos/${REPO}/issues`, "--input", body).status, 0);
  assert.equal(h.issues().length, 1);
});
