import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repository = "Cabeda/mordecai";
const shaPattern = /^[0-9a-f]{40}$/;
const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function bumpLevel(message) {
  const subject = message.trimStart().split("\n", 1)[0];
  if (/^[a-z]+(?:\([^)]+\))?!: /i.test(subject) || /^BREAKING[ -]CHANGE: .+/m.test(message)) return 3;
  if (/^feat(?:\([^)]+\))?: /i.test(subject)) return 2;
  if (/^(?:fix|perf|revert)(?:\([^)]+\))?: /i.test(subject)) return 1;
  return 0;
}

export function nextTag(previous, messages) {
  const bump = messages.reduce((level, message) => Math.max(level, bumpLevel(message)), 0);
  if (!bump) return null;
  let [major, minor, patch] = versionPattern.exec(previous ?? "v0.0.0").slice(1).map(BigInt);
  if (bump === 3) { major++; minor = 0n; patch = 0n; }
  if (bump === 2) { minor++; patch = 0n; }
  if (bump === 1) patch++;
  return `v${major}.${minor}.${patch}`;
}

export function releasePlan(git, commit) {
  if (!shaPattern.test(commit) || git("rev-parse", "HEAD") !== commit) {
    throw new Error("Check out the exact CI commit before planning a release");
  }
  const tags = git("tag", "--merged", commit, "--sort=-version:refname").split("\n");
  const latest = tags.find((tag) => versionPattern.test(tag));
  if (latest && git("rev-parse", `${latest}^{commit}`) === commit) {
    return { tag: latest, reused: true };
  }
  const range = latest ? `${latest}..${commit}` : commit;
  const messages = git("log", "-z", "--format=%B", range).split("\0");
  return { tag: nextTag(latest, messages), reused: false };
}

function remoteRef(git, ref) {
  const refs = new Map(git("ls-remote", "origin", ref, `${ref}^{}`).split("\n")
    .filter(Boolean).map((line) => line.split("\t").reverse()));
  return refs.get(`${ref}^{}`) ?? refs.get(ref);
}

export function publishRelease({ git, gh, releaseByTag }, commit) {
  const plan = releasePlan(git, commit);
  const mainRef = "refs/heads/main";
  const tip = remoteRef(git, mainRef);
  if (!tip) throw new Error("Could not verify the current main commit");
  if (tip !== commit) return { status: "superseded", commit };
  if (!plan.tag) return { status: "no release needed", commit };
  const tag = plan.tag;
  const ref = `refs/tags/${tag}`;
  if (!remoteRef(git, ref)) {
    if (plan.reused) throw new Error(`The release tag ${tag} disappeared from the remote`);
    gh("api", "--method", "POST", `repos/${repository}/git/refs`, "-f", `ref=${ref}`, "-f", `sha=${commit}`);
  }
  if (remoteRef(git, ref) !== commit) throw new Error(`Release tag ${tag} points to a different commit`);

  const existing = releaseByTag(tag);
  if (existing) return { status: existing.draft ? "existing draft" : "already published", tag, commit, url: existing.html_url };

  const url = gh("release", "create", tag, "--repo", repository, "--verify-tag", "--generate-notes");
  return { status: "published", tag, commit, url };
}

function run(cmd, ...args) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function releaseByTag(tag) {
  try {
    return JSON.parse(run("gh", "api", `repos/${repository}/releases/tags/${tag}`));
  } catch (error) {
    if (/^gh: .*\(HTTP 404\)\s*$/m.test(error.stderr ?? "")) return null;
    throw error;
  }
}

function main() {
  const git = (...args) => run("git", ...args);
  const [mode = "--plan", ...extra] = process.argv.slice(2);
  if (extra.length || !["--plan", "--publish"].includes(mode)) throw new Error("Usage: node scripts/release.mjs [--plan|--publish]");
  const env = process.env;
  if (mode === "--plan") {
    const commit = git("rev-parse", "HEAD");
    console.log(JSON.stringify({ commit, ...releasePlan(git, commit) }));
    return;
  }
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY?.toLowerCase() !== repository.toLowerCase() ||
      env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
      !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) || !env.GH_TOKEN) {
    throw new Error("Publication requires a protected-main CI run in Cabeda/mordecai");
  }
  const result = publishRelease({ git, gh: (...args) => run("gh", ...args), releaseByTag }, env.GITHUB_SHA ?? "");
  console.log(JSON.stringify(result));
  if (env.GITHUB_STEP_SUMMARY) {
    const link = result.url ? `[GitHub Release](${result.url})` : "";
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `## GitHub Release\n\n- Outcome: ${result.status}\n- Commit: \`${result.commit}\`\n${result.tag ? `- Tag: \`${result.tag}\`\n` : ""}${link}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { main(); }
  catch (error) {
    console.error(error.stderr?.toString("utf8").trim() || error.message);
    process.exitCode = 1;
  }
}
