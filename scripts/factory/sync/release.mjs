/**
 * Which Mordecai release a command pins or reports. The answer never comes
 * from package.json: that version is not kept in step with the release tags.
 *
 *   listReleases     the vX.Y.Z tags, newest first, from a `--runtime` checkout's tags
 *                    when it has any, else from the public remote
 *   describeRelease  the release a checkout of Mordecai is (for `explain`)
 *   cliRelease       the release this copy of the CLI runs (for matching the pin)
 *   releaseMismatch  why a CLI release cannot generate or explain a pin, else undefined
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_REPOSITORY } from "./generate.mjs";

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
export const COMMIT = /^[0-9a-f]{40}$/;

/**
 * Git variables that would point `git -C <dir>` (or a fresh `git init`) at some other repository:
 * a git hook, for one, runs with GIT_DIR set. Every call made here names its repository itself.
 */
const REPOSITORY_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];

export function gitEnvironment(base = process.env) {
  const env = { ...base };
  for (const name of REPOSITORY_VARIABLES) delete env[name];
  return env;
}

export function defaultGit(args, options = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnvironment(), ...options });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const numbers = (tag) => RELEASE_TAG.exec(tag)?.slice(1).map(Number);

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** `git ls-remote --tags` output as { tag, sha }: the peeled commit (`^{}`) of an annotated tag wins over the tag object. */
export function parseRemoteTags(output) {
  const direct = new Map();
  const peeled = new Map();
  for (const line of String(output).split("\n")) {
    const [sha, name] = line.split("\t");
    if (!COMMIT.test(sha ?? "") || !name?.startsWith("refs/tags/")) continue;
    const tag = name.slice("refs/tags/".length);
    if (tag.endsWith("^{}")) peeled.set(tag.slice(0, -3), sha);
    else direct.set(tag, sha);
  }
  return [...direct.keys(), ...peeled.keys()].filter((tag, index, all) => all.indexOf(tag) === index)
    .map((tag) => ({ tag, sha: peeled.get(tag) ?? direct.get(tag) }));
}

/**
 * Every vX.Y.Z release as [{ tag, sha, source }], newest first. `runtime` (a checkout) answers
 * first so a user who has the tags needs no network; a checkout with no vX.Y.Z tag
 * falls through to the remote. A failed lookup leads with the action: `Pin a commit: <pin> (<reason>)`, where `pin`
 * is the command that works without a release.
 */
export function listReleases({ git = defaultGit, repository = DEFAULT_REPOSITORY, runtime = /** @type {string | undefined} */ (undefined), pin = "mordecai sync --sha SHA --runtime PATH" } = {}) {
  if (runtime) {
    const listed = git(["-C", runtime, "tag", "--list", "v*"]);
    const tags = listed.status === 0 ? listed.stdout.split("\n").map((line) => line.trim()).filter((tag) => RELEASE_TAG.test(tag)) : [];
    const found = [];
    for (const tag of tags) {
      const resolved = git(["-C", runtime, "rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
      if (resolved.status === 0 && COMMIT.test(resolved.stdout.trim())) found.push({ tag, sha: resolved.stdout.trim(), source: "runtime" });
    }
    if (found.length) return found.sort((a, b) => compare(numbers(b.tag), numbers(a.tag)));
  }
  const url = `https://github.com/${repository}`;
  const result = git(["ls-remote", "--tags", url]);
  if (result.status !== 0) {
    throw new Error(`Pin a commit: ${pin} (could not look up the newest Mordecai release: git ls-remote ${url} failed: ${result.stderr.trim() || `exit ${result.status}`})`);
  }
  const releases = parseRemoteTags(result.stdout).filter((entry) => RELEASE_TAG.test(entry.tag));
  if (releases.length === 0) throw new Error(`Pin a commit: ${pin} (no vX.Y.Z release tag was found in ${repository})`);
  return releases.map((entry) => ({ ...entry, source: "remote" })).sort((a, b) => compare(numbers(b.tag), numbers(a.tag)));
}

/**
 * The release a Mordecai checkout is: its exact tag, else `unreleased (<short sha>)`.
 * A checkout that is not a git repository (an installed copy) is `unreleased`.
 */
export function describeRelease(root, git = defaultGit) {
  const env = gitEnvironment();
  const exact = git(["-C", root, "describe", "--tags", "--exact-match"], { env });
  const tag = exact.stdout.split("\n").map((line) => line.trim()).find(Boolean);
  if (exact.status === 0 && tag) return tag;
  const head = git(["-C", root, "rev-parse", "--short", "HEAD"], { env });
  const sha = head.stdout.trim();
  return head.status === 0 && sha ? `unreleased (${sha})` : "unreleased";
}

/**
 * The release this Mordecai copy is, by where it is installed:
 *   a git checkout at its root  its exact tag (if any) and HEAD commit
 *   an installed package        the version in package.json (the release tag that published it)
 * A copy inside another repository is not that repository: only git at `root` itself answers.
 * @returns {{ tag?: string, sha?: string }}
 */
export function cliRelease(root, git = defaultGit) {
  try {
    const top = git(["-C", root, "rev-parse", "--show-toplevel"], { env: gitEnvironment() });
    if (top.status === 0 && top.stdout.trim()) {
      let same = false;
      try { same = realpathSync(top.stdout.trim()) === realpathSync(root); } catch { /* not a path we can compare */ }
      if (same) {
        const head = git(["-C", root, "rev-parse", "HEAD"], { env: gitEnvironment() });
        const sha = head.status === 0 && COMMIT.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
        const label = describeRelease(root, git);
        return { tag: RELEASE_TAG.test(label) ? label : undefined, sha };
      }
    }
  } catch { /* fall through to the package version */ }
  try {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof manifest.version === "string" && RELEASE_TAG.test(`v${manifest.version}`)) return { tag: `v${manifest.version}` };
  } catch { /* not an installed package */ }
  return {};
}

/**
 * Why this CLI release must not generate policy or explain a workflow pinned to another release: its defaults
 * and schema come from its own copy, so the two would disagree. An untagged CLI source checkout is not a release
 * and is left alone. A released CLI may work on untagged pins only when the pin is its own commit.
 * @param {{ tag?: string, sha?: string }} cli
 * @param {{ sha?: string, tag?: string } | undefined} pin
 * @returns {string | undefined}
 */
export function releaseMismatch(cli, pin) {
  if (!cli?.tag || !pin) return undefined;
  if (pin.tag === cli.tag) return undefined;
  if (!pin.tag && cli.sha && pin.sha === cli.sha) return undefined;
  const pinned = pin.tag ?? `untagged commit ${pin.sha ?? "unknown"}`;
  const matching = pin.tag ? `\`npx mordecai@${pin.tag}\` (or a checkout of ${pin.tag})` : `a checkout of ${pin.sha ?? "the pinned commit"}`;
  return `Mordecai CLI ${cli.tag} does not match the pinned runtime ${pinned}. Run ${matching}, or move the pin to ${cli.tag} with \`mordecai sync --upgrade ${cli.tag}\`.`;
}
