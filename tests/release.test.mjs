import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nextTag, publishRelease, releasePlan } from "../scripts/release.mjs";

function repository(context) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-release-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "--initial-branch=main");
  git("config", "user.name", "Release fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  const commit = (subject, body) => {
    git("commit", "--allow-empty", "-m", subject, ...(body ? ["-m", body] : []));
    return git("rev-parse", "HEAD");
  };
  return { git, commit };
}

function publisher(git, commit) {
  const refs = new Map([["refs/heads/main", commit]]);
  const releases = new Map();
  const writes = [];
  const adapter = {
    git: (...args) => {
      if (args[0] !== "ls-remote") return git(...args);
      return args.slice(2).filter((ref) => refs.has(ref)).map((ref) => `${refs.get(ref)}\t${ref}`).join("\n");
    },
    gh: (...args) => {
      writes.push(args);
      if (args[0] === "api") {
        const ref = args.find((arg) => arg.startsWith("ref=")).slice(4);
        const sha = args.find((arg) => arg.startsWith("sha=")).slice(4);
        assert.equal(refs.has(ref), false);
        refs.set(ref, sha);
      } else {
        const tag = args[2];
        assert.ok(args.includes("--verify-tag"));
        assert.ok(args.includes("--generate-notes"));
        assert.equal(refs.get(`refs/tags/${tag}`), commit);
        assert.equal(releases.has(tag), false);
        const html_url = `https://github.invalid/mordecai/releases/tag/${tag}`;
        releases.set(tag, { html_url });
        return html_url;
      }
    },
    releaseByTag: (tag) => releases.get(tag),
  };
  return { adapter, refs, releases, writes };
}

test("release numbering follows Conventional Commits and ignores internal-only changes", () => {
  assert.equal(nextTag(null, ["feat: ship Mordecai"]), "v0.1.0");
  assert.equal(nextTag("v1.9.9", ["docs: revise the runbook", "fix(reviewer): retry"]), "v1.9.10");
  assert.equal(nextTag("v1.9.9", ["fix: retry", "feat(policy): add a policy field"]), "v1.10.0");
  assert.equal(nextTag("v1.9.9", ["feat(config)!: replace a policy field"]), "v2.0.0");
  assert.equal(nextTag("v1.9.9", ["fix: update\n\nBREAKING CHANGE: old configs are unsupported"]), "v2.0.0");
  assert.equal(nextTag("v1.9.9", ["ci: validate workflows", "docs: update the changelog"]), null);
});

test("release planning uses the latest reachable stable tag and the exact validated head", (context) => {
  const { git, commit } = repository(context);
  const old = commit("feat: introduce the runtime");
  git("tag", "v0.1.0");
  commit("fix: release candidate");
  git("tag", "v0.2.0-rc.1");
  const head = commit("feat(runtime): verify the configuration");
  assert.deepEqual(releasePlan(git, head), { tag: "v0.2.0", reused: false });
  assert.throws(() => releasePlan(git, old), /exact CI commit/);
  git("tag", "-a", "v0.2.0", "-m", "Published runtime");
  assert.deepEqual(releasePlan(git, head), { tag: "v0.2.0", reused: true });
});

test("a rerun recovers a tag left by failed publication and preserves the published release", (context) => {
  const { git, commit } = repository(context);
  const head = commit("feat: release the runtime");
  const { adapter, refs, writes } = publisher(git, head);
  const gh = adapter.gh;
  adapter.gh = (...args) => {
    if (args[0] === "release") throw new Error("temporary GitHub failure");
    return gh(...args);
  };
  assert.throws(() => publishRelease(adapter, head), /temporary GitHub failure/);
  assert.equal(refs.get("refs/tags/v0.1.0"), head);
  git("tag", "v0.1.0"); // A fresh checkout sees the tag that the first run created.
  adapter.gh = gh;
  assert.equal(publishRelease(adapter, head).status, "published");
  assert.equal(publishRelease(adapter, head).status, "already published");
  assert.equal(writes.length, 2);
});

test("stale main, a conflicting tag, and internal-only changes produce no release writes", (context) => {
  const { git, commit } = repository(context);
  const old = commit("feat: release the runtime");
  git("tag", "v0.1.0");
  const docs = commit("docs: describe enrollment");
  const { adapter, refs, writes } = publisher(git, docs);
  assert.equal(publishRelease(adapter, docs).status, "no release needed");
  const head = commit("fix: recover the handoff");
  assert.equal(publishRelease(adapter, head).status, "superseded");
  refs.set("refs/heads/main", head);
  refs.set("refs/tags/v0.1.1", old);
  assert.throws(() => publishRelease(adapter, head), /different commit/);
  assert.deepEqual(writes, []);
});

test("a release with a manual draft is left for its owner", (context) => {
  const { git, commit } = repository(context);
  const head = commit("feat: release the runtime");
  const { adapter, refs, releases, writes } = publisher(git, head);
  refs.set("refs/tags/v0.1.0", head);
  releases.set("v0.1.0", { draft: true });
  assert.equal(publishRelease(adapter, head).status, "existing draft");
  assert.deepEqual(writes, []);
});

test("publication refuses an unprotected ref even when a token-shaped value is present", () => {
  const helper = fileURLToPath(new URL("../scripts/release.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [helper, "--publish"], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "Cabeda/mordecai",
      GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "false",
      GH_TOKEN: "fixture-not-a-token" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires a protected-main CI run/);
});
