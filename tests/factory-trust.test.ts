import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ownerOffered } from "../scripts/factory/issue-authority.ts";
import { completedVerdict } from "../scripts/factory/review-publication.ts";
import { verifyOwnerBundle } from "../scripts/factory/owner-publication.ts";
import { guardRetainedHandoff, inspectHandoff, issueBranch, stageHandoff, stageReviewHandoff, assertPublishable } from "../scripts/factory/trusted-handoff.ts";
import { scrubProcessEnv } from "./fixtures/clean-env.ts";

// The git the handoff code runs in-process must not follow a developer shell's GIT_DIR into another repository.
after(scrubProcessEnv());

function fixture(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-trust-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const handoff = join(dir, "handoff");
  mkdirSync(repo);
  mkdirSync(handoff);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "Fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Factory fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  const base = commit();
  git("switch", "--quiet", "--create", issueBranch("21"));
  const file = (name: string, value: string) => writeFileSync(join(handoff, name), value);
  file("status", "review\n");
  file("branch", issueBranch("21"));
  file("pr-body.md", "Closes #21");
  const bundle = (...heads: string[]) => git("bundle", "create", join(handoff, "change.bundle"), `${base}..${issueBranch("21")}`, ...heads);
  return { dir, repo, handoff, git, commit, file, base, bundle };
}

test("only the owner's current offer admits an issue", () => {
  const event = (login: string, type = "labeled") =>
    ({ event: type, label: { name: "ready-for-agent" }, actor: { login } });
  assert.equal(ownerOffered([event("OWNER")], "owner"), true);
  assert.equal(ownerOffered([event("owner"), event("guest", "unlabeled"), event("guest")], "owner"), false);
  assert.equal(ownerOffered([event("guest"), event("owner", "unlabeled")], "owner"), false);
});

test("only a completed review can give a verdict", () => {
  assert.equal(completedVerdict("success", "approve", "Read the diff"), "approve");
  assert.equal(completedVerdict("success", "refuse", "A regression needs fixing"), "refuse");
  assert.equal(completedVerdict("failure", "approve", "Read the diff"), null);
  assert.equal(completedVerdict("cancelled", "refuse", "A partial review"), null);
  assert.equal(completedVerdict("success", "approve", "  "), null);
  assert.equal(completedVerdict("success", "unknown", "Read the diff"), null);
});

test("handoff binds the exact verified commit to the admitted issue and base", (context) => {
  const f = fixture(context);
  writeFileSync(join(f.repo, "README.md"), "# Updated fixture\n");
  const head = f.commit();
  f.bundle();
  assert.equal(inspectHandoff(f.handoff, f.repo, "21", f.base), head);
  assert.throws(() => inspectHandoff(f.handoff, f.repo, "22", f.base), /delivery contract/);
  assert.throws(() => inspectHandoff(f.handoff, f.repo, "21", "main"), /immutable base/);
  f.git("branch", "extra", head);
  f.bundle("extra");
  assert.throws(() => inspectHandoff(f.handoff, f.repo, "21", f.base), /exactly the admitted branch/);
});

test("protected content in candidate history requires owner publication", (context) => {
  const f = fixture(context);
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github", "settings.yml"), "fixture: true\n");
  f.commit();
  rmSync(join(f.repo, ".github"), { recursive: true });
  const head = f.commit();
  f.bundle();
  assert.throws(() => inspectHandoff(f.handoff, f.repo, "21", f.base), /Owner publication required/);
  assert.deepEqual(verifyOwnerBundle(f.handoff, f.repo, "21", f.base, head, f.base), {
    head,
    protectedPaths: [".github/settings.yml"],
  });
  assert.throws(() => verifyOwnerBundle(f.handoff, f.repo, "21", f.base, head, head), /default branch has moved/);
  assert.throws(() => verifyOwnerBundle(f.handoff, f.repo, "21", f.base, f.base, f.base), /does not match/);
  f.file("status", "blocked");
  f.file("pr-body.md", "");
  assert.throws(() => guardRetainedHandoff(f.handoff, f.repo, "21", f.base), /Owner publication required/);
  f.git("reset", "--hard", f.base);
  writeFileSync(join(f.repo, "README.md"), "# Safe retained work");
  f.commit();
  f.bundle();
  assert.doesNotThrow(() => guardRetainedHandoff(f.handoff, f.repo, "21", f.base));
});

test("a repair range may not publish protected paths or links", (context) => {
  const f = fixture(context);
  writeFileSync(join(f.repo, "README.md"), "# Updated fixture\n");
  const clean = f.commit();
  assert.doesNotThrow(() => assertPublishable(f.repo, f.base, clean));
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github", "settings.yml"), "fixture: true\n");
  const workflow = f.commit();
  assert.throws(() => assertPublishable(f.repo, f.base, workflow), /Owner publication required/);
  rmSync(join(f.repo, ".github"), { recursive: true });
  symlinkSync(join(f.repo, "README.md"), join(f.repo, "linked.md"));
  const link = f.commit();
  assert.throws(() => assertPublishable(f.repo, clean, link), /Owner publication required/);
});

test("a repair range may merge main without treating main's workflow as branch-authored", (context) => {
  const f = fixture(context);
  writeFileSync(join(f.repo, "README.md"), "# Branch fixture\n");
  const branchTip = f.commit();
  f.git("switch", "main");
  mkdirSync(join(f.repo, ".github"));
  writeFileSync(join(f.repo, ".github", "main.yml"), "fixture: true\n");
  const mainTip = f.commit();
  f.git("switch", issueBranch("21"));
  f.git("merge", "main", "-m", "Merge main");
  const merged = f.git("rev-parse", "HEAD");
  assert.doesNotThrow(() => assertPublishable(f.repo, branchTip, merged, mainTip));
  // The workflow invokes the CLI from its own checkout; prove the command
  // exists and succeeds before the guard is wired into the push job.
  const cli = fileURLToPath(new URL("../scripts/factory/trusted-handoff.ts", import.meta.url));
  const guard = spawnSync(process.execPath, [cli, "guard", branchTip, merged, mainTip], {
    cwd: f.repo, encoding: "utf8",
  });
  assert.equal(guard.status, 0, guard.stderr);
  // The same guard still rejects a branch-authored protected change.
  mkdirSync(join(f.repo, ".github"), { recursive: true });
  writeFileSync(join(f.repo, ".github", "branch.yml"), "fixture: true\n");
  const tampered = f.commit();
  assert.throws(() => assertPublishable(f.repo, branchTip, tampered, mainTip), /Owner publication required/);
});

test("artifact staging rejects a linked file and keeps unrelated files out", (context) => {
  const f = fixture(context);
  f.file("other", "unrelated");
  stageHandoff(f.handoff, join(f.dir, "valid"));
  symlinkSync(join(f.repo, "README.md"), join(f.handoff, "title"));
  assert.throws(() => stageHandoff(f.handoff, join(f.dir, "invalid")), /Invalid handoff file: title/);
});

test("review evidence staging copies only allowlisted regular files", (context) => {
  const f = fixture(context);
  const source = join(f.dir, "evidence");
  const target = join(f.dir, "staged");
  mkdirSync(source);
  writeFileSync(join(source, "batch-b0001.json"), '{"batch":"b0001"}');
  writeFileSync(join(source, "batch-b0001.md"), "reviewed");
  writeFileSync(join(source, "reconcile.md"), "reconciled");
  writeFileSync(join(source, "unrelated"), "candidate text");
  stageReviewHandoff(source, target, "batch-b0001");
  assert.deepEqual(readdirSync(target).sort(), ["batch-b0001.json", "batch-b0001.md"]);
  symlinkSync(join(f.repo, "README.md"), join(source, "batch-b0002.json"));
  assert.throws(() => stageReviewHandoff(source, join(f.dir, "linked"), "batch-b0002"), /Invalid review evidence/);
  assert.throws(() => stageReviewHandoff(source, join(f.dir, "partial"), "reconcile"), /Invalid review evidence/);
});

test("the offline packager commits candidate files and excludes handoffs and context", (context) => {
  const f = fixture(context);
  const pkg = join(f.dir, "package");
  f.git("update-ref", "refs/remotes/origin/main", f.base);
  writeFileSync(join(f.repo, ".gitignore"), ".factory-handoff/\n");
  mkdirSync(join(f.repo, ".factory-handoff"));
  writeFileSync(join(f.repo, ".factory-handoff", "status"), "review");
  mkdirSync(join(f.repo, ".factory-context"));
  writeFileSync(join(f.repo, ".factory-context", "context.json"), "{}");
  writeFileSync(join(f.repo, "README.md"), "# Updated fixture\n");
  execFileSync("bash", [new URL("../scripts/factory/package-issue.sh", import.meta.url).pathname], {
    cwd: f.repo, encoding: "utf8", env: { ...process.env, ISSUE: "21", RUN_OUTCOME: "success", PACKAGE_DIR: pkg },
  });
  const files = f.git("diff", "--name-only", f.base, "HEAD");
  assert.match(files, /README.md/);
  assert.doesNotMatch(files, /\.factory-(handoff|context)/);
  assert.match(f.git("bundle", "list-heads", join(pkg, "change.bundle")), /refs\/heads\/factory\/21-mordecai/);
});
