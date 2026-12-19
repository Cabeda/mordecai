/**
 * Which Mordecai commit a generated caller pins, and whether that commit can be called.
 *
 * The caller `uses:` workflows of the pinned commit, so the commit must accept `workflow_call`.
 * No release before modular adoption does. Every route that chooses a pin (the default newest
 * release, `--upgrade`, `--sha`, the pin recorded in the file) ends in the same check:
 *
 *   with --runtime   read the workflow files from that checkout (`git show`)
 *   without          fetch them from raw.githubusercontent.com (`io.fetch` in tests)
 *
 * A failed lookup is an error, never a pass; `--no-verify-pin` turns the check into a note.
 */
import { DEFAULT_REPOSITORY, MODULE_WORKFLOWS } from "./generate.mjs";
import { acceptsWorkflowCall } from "./callable.mjs";
import { COMMIT as SHA, listReleases } from "./release.mjs";

export const TAG = /^[A-Za-z0-9._-]+$/;

/** How many releases, newest first, the default pin looks through. */
export const CANDIDATES = 5;

/** A pin that cannot be chosen or used. The message is ready to print. */
export class PinError extends Error {}

/** Plain `fetch` with a deadline: a hung connection must not hang a command. Tests pass `io.fetch`. */
export const defaultFetch = (url) => fetch(url, { signal: AbortSignal.timeout(15_000) });

/** The workflow files the caller for `modules` calls: every enabled module's, and the reviewer for delivery. */
export function callableFiles(modules) {
  return [...new Set(Object.entries(MODULE_WORKFLOWS)
    .filter(([name]) => modules[name]?.enabled === true || (name === "review" && modules.delivery?.enabled === true))
    .flatMap(([, definitions]) => definitions.map((definition) => definition.file)))];
}

export const labelOf = ({ tag, sha }) => (tag ? `${tag} (${sha})` : sha);

/**
 * Commit that `tag` points at. With a `--runtime` checkout only that checkout answers (the network is
 * never asked); without one, the peeled tag object on the remote, then the ref itself.
 */
export function resolveTag(git, repository, tag, runtime, { hint = "pass --sha to pin a commit without network access", alternative = "--sha" } = {}) {
  if (runtime) {
    const local = git(["-C", runtime, "rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
    const sha = local.stdout.trim();
    if (local.status === 0 && SHA.test(sha)) return sha;
    throw new PinError(`tag ${tag} not found in --runtime ${runtime}; fetch tags there or pass ${alternative}`);
  }
  const url = `https://github.com/${repository}`;
  for (const ref of [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]) {
    const result = git(["ls-remote", url, ref]);
    if (result.status !== 0) throw new PinError(`git ls-remote ${url} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
    const hit = result.stdout.split("\n").map((line) => line.split("\t")).find(([sha, name]) => SHA.test(sha ?? "") && name === ref);
    if (hit) return hit[0];
  }
  throw new PinError(`tag ${tag} was not found on github.com (git ls-remote ${url}); ${hint}`);
}

/** Highest vX.Y.Z first; other tags after, in name order. */
function bySemverDescending(tags) {
  const semver = (tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number);
  return [...tags].sort((a, b) => {
    const [x, y] = [semver(a), semver(b)];
    if (x && y) return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    if (x || y) return x ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** A tag in the `--runtime` checkout that points at `sha`; `preferred` wins when it is one of them, else the highest semver. */
export function tagPointingAt(git, runtime, sha, preferred) {
  const result = git(["-C", runtime, "tag", "--points-at", sha]);
  if (result.status !== 0) return undefined;
  const tags = result.stdout.split("\n").map((line) => line.trim()).filter((tag) => TAG.test(tag));
  if (preferred && tags.includes(preferred)) return preferred;
  return bySemverDescending(tags)[0];
}

/**
 * The release tag of a commit: with a `--runtime` checkout that checkout answers (`git tag --points-at`);
 * without one, the release list of the remote (annotated tags peeled). `undefined` when it has none or the lookup fails:
 * a missing tag is never an error, the commit is then called untagged.
 */
export function releaseTagOf({ git, repository = DEFAULT_REPOSITORY, runtime, sha, preferred }) {
  if (runtime) return tagPointingAt(git, runtime, sha, preferred);
  try {
    const same = listReleases({ git, repository }).filter((release) => release.sha === sha).map((release) => release.tag);
    return same.includes(preferred) ? preferred : same[0];
  } catch {
    return undefined;
  }
}

/** Why a fetch failed: Node's `fetch failed` hides the reason in `cause` (ECONNRESET, ENOTFOUND, a timeout...). */
function failureReason(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  const why = cause instanceof Error ? (cause.message || cause.code) : cause;
  return why ? String(why) : error.message;
}

/**
 * Which of `files` lack a `workflow_call` trigger at `sha`: { missing } or, when the lookup itself failed,
 * { missing, unverified: reason }. A file that is not there (HTTP 404, or absent from the checkout) is missing.
 */
export async function checkCallable({ git, fetch, runtime, repository, sha, files }) {
  if (runtime && git(["-C", runtime, "cat-file", "-e", `${sha}^{commit}`]).status === 0) {
    const missing = files.filter((file) => {
      const shown = git(["-C", runtime, "show", `${sha}:.github/workflows/${file}`]);
      return shown.status !== 0 || !acceptsWorkflowCall(shown.stdout);
    });
    return { missing };
  }
  const missing = [];
  for (const file of files) {
    const url = `https://raw.githubusercontent.com/${repository}/${sha}/.github/workflows/${file}`;
    let text;
    try {
      const response = await fetch(url);
      if (response.status === 404) {
        missing.push(file);
        continue;
      }
      if (!response.ok) return { missing, unverified: `HTTP ${response.status} for ${url}` };
      text = await response.text();
    } catch (error) {
      return { missing, unverified: `${url}: ${failureReason(error)}` };
    }
    if (!acceptsWorkflowCall(text)) missing.push(file);
  }
  return { missing };
}

const unverifiedMessage = (label, reason) =>
  `could not verify that ${label} accepts workflow_call (${reason}); pass --runtime PATH, or --no-verify-pin to skip`;

/**
 * The newest of the last CANDIDATES releases that accepts workflow_call: { newest, found?, unverified? }.
 * `except`: a commit already known not to, which is not looked at again.
 */
async function searchReleases({ git, fetch, runtime, repository, files, pin, except }) {
  const releases = listReleases({ git, repository, runtime, pin });
  for (const release of releases.slice(0, CANDIDATES)) {
    if (release.sha === except) continue;
    const result = await checkCallable({ git, fetch, runtime, repository, sha: release.sha, files });
    if (result.unverified) return { newest: releases[0].tag, release, unverified: result.unverified };
    if (result.missing.length === 0) return { newest: releases[0].tag, found: release, skipped: releases.indexOf(release) };
  }
  return { newest: releases[0].tag };
}

/** How many refs, newest first, `newestCallable` looks through. */
const REF_CANDIDATES = 30;

/** The branch that carries callable workflows until it is merged: what to fetch when the checkout has no callable commit. */
const CALLABLE_BRANCH = "feat/modular-adoption";

/**
 * The newest commit of the `--runtime` checkout, among its tags and branches by date, that accepts workflow_call for every
 * file in `files`: { sha, ref }, or null when none does. `except`: a commit already known not to.
 */
async function newestCallable({ git, fetch, runtime, repository, files, except }) {
  const listed = git(["-C", runtime, "for-each-ref", "--sort=-creatordate", "--format=%(refname)%09%(objectname)%09%(*objectname)", "refs/tags", "refs/heads", "refs/remotes"]);
  if (listed.status !== 0) return null;
  const candidates = [];
  for (const line of listed.stdout.split("\n")) {
    const [full, object, peeled] = line.split("\t");
    const sha = (peeled || object || "").trim();
    if (!full || !SHA.test(sha) || sha === except) continue;
    const ref = full.replace(/^refs\/(?:tags|heads|remotes)\//, "");
    const known = candidates.find((candidate) => candidate.sha === sha);
    // One commit under several names is one candidate, named by its release tag when it has one.
    if (!known) candidates.push({ sha, ref, tagged: full.startsWith("refs/tags/") });
    else if (!known.tagged && full.startsWith("refs/tags/")) Object.assign(known, { ref, tagged: true });
  }
  for (const candidate of candidates.slice(0, REF_CANDIDATES)) {
    const result = await checkCallable({ git, fetch, runtime, repository, sha: candidate.sha, files });
    if (!result.unverified && result.missing.length === 0) return candidate;
  }
  return null;
}

/**
 * The command that works when no release can be used: pin a commit. The commit is this checkout's HEAD when
 * `--runtime` is given, otherwise a description of the one to use (no lookup is made: the network may be why we are here).
 */
export function pinInstead({ git, runtime, repository, command }) {
  let sha;
  if (runtime) {
    const head = git(["-C", runtime, "rev-parse", "HEAD"]);
    if (head.status === 0 && SHA.test(head.stdout.trim())) sha = head.stdout.trim();
  }
  return `mordecai ${command} --sha ${sha ?? `<a commit of ${repository} that includes modular adoption>`} --runtime PATH`;
}

/**
 * `--upgrade TAG` and `--sha SHA` must not move the pin back by accident. The commit is older when it is an
 * ancestor of the commit pinned today; that needs a checkout that has both. `silent`: say nothing when it
 * cannot be told (the --sha path already says the commit was not verified).
 */
function refuseDowngrade({ git, runtime, existing, sha, named, silent, err }) {
  if (!existing.sha || existing.sha === sha) return;
  const skip = (why) => {
    if (!silent) err(`note: could not check whether ${named} is older than the current pin (${why}); pass --runtime PATH to check it\n`);
  };
  if (!runtime) return skip("no --runtime checkout");
  const has = (commit) => git(["-C", runtime, "cat-file", "-e", `${commit}^{commit}`]).status === 0;
  if (!has(existing.sha) || !has(sha)) return skip(`--runtime ${runtime} lacks one of the commits`);
  // Exit 0: the new commit is an ancestor of the pinned one. Exit 1: it is not. Anything else: git could not tell.
  const ancestry = git(["-C", runtime, "merge-base", "--is-ancestor", sha, existing.sha]);
  if (ancestry.status === 0) {
    const current = existing.tag ?? tagPointingAt(git, runtime, existing.sha) ?? "untagged";
    throw new PinError(`${named} is older than the current pin ${existing.sha} (${current}); pass --allow-downgrade to move back`);
  }
  if (ancestry.status !== 1) skip(`git merge-base failed: ${ancestry.stderr.trim() || `exit ${ancestry.status}`}`);
}

/**
 * The commit to pin and the tag the `# <tag>` comment names, after the callable check.
 *
 * A comment must name a tag that points at the pinned commit: a tag is kept only when its commit is known
 * (resolved from it, or unchanged in the existing file), and with `--runtime` it is always looked up there.
 * Otherwise there is no comment.
 *
 * @param {object} input
 * @param {{ sha?: string, upgrade?: string, runtime?: string, allowDowngrade?: boolean, noVerifyPin?: boolean }} input.options
 * @param {{ sha?: string, tag?: string }} [input.existing] the pin already recorded
 * @param {string[] | null} input.files workflow files the caller calls; null when there is nothing to check (GitLab)
 * @param {string} [input.command] the command named in advice: sync or init
 * @param {string} [input.upgradeFlag] the flag that names a release tag in that command
 * @param {{ tag?: string, sha?: string }} [input.cli] the CLI's release: a default pin chooses it, so defaults match
 * @returns {Promise<{ sha: string, tag?: string }>}
 */
export async function choosePin({ options, existing = {}, files, git, fetch, err, repository = DEFAULT_REPOSITORY, command = "sync", upgradeFlag = "--upgrade", cli = undefined }) {
  const { runtime } = options;
  // Every message about "no release works" leads with the command that does: pin a commit.
  const pinCommand = pinInstead({ git, runtime, repository, command });
  // With --runtime the checkout is the only place a pin is looked at: a commit it lacks is an error, and nothing is fetched instead.
  const verified = (sha) => {
    if (runtime && git(["-C", runtime, "cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
      throw new PinError(`commit ${sha} is not in --runtime ${runtime}; fetch it there or pass a commit it has`);
    }
  };
  // The downgrade check comes last: a commit that predates callable workflows is refused for that, whichever way it is older.
  // --check writes nothing, so it only reports whether the file is what that pin would produce.
  let downgrade = () => {};
  const lookup = { git, fetch, runtime, repository, files };
  let sha;
  let tag;
  let checked = false;
  // --sha without a checkout: the check is made on raw.githubusercontent.com and says so once, when it passes.
  let announce = false;
  if (options.upgrade) {
    if (options.sha) {
      verified(options.sha);
      sha = options.sha;
      announce = !runtime;
      if (runtime) {
        const real = resolveTag(git, repository, options.upgrade, runtime);
        if (real !== sha) throw new PinError(`tag ${options.upgrade} points at ${real}, not ${sha}; drop --sha or pass the matching commit`);
        tag = options.upgrade;
      } else {
        err(`note: ${options.upgrade} was not checked against --sha ${sha}, so the file names no tag; pass --runtime PATH to check it\n`);
      }
    } else {
      sha = resolveTag(git, repository, options.upgrade, runtime);
      tag = options.upgrade;
    }
    if (!options.allowDowngrade && !options.check) downgrade = () => refuseDowngrade({ git, runtime, existing, sha, named: `${upgradeFlag} ${options.upgrade} (${sha})`, silent: false, err });
  } else if (options.sha) {
    verified(options.sha);
    sha = options.sha;
    announce = !runtime;
    tag = sha === existing.sha ? existing.tag : undefined;
    if (runtime) tag = tagPointingAt(git, runtime, sha, tag);
    if (!options.allowDowngrade && !options.check) downgrade = () => refuseDowngrade({ git, runtime, existing, sha, named: `--sha ${sha} (${tag ?? "untagged"})`, silent: true, err });
  } else if (existing.sha) {
    ({ sha, tag } = existing);
    verified(sha);
    if (runtime) tag = tagPointingAt(git, runtime, sha, tag);
  } else if (cli?.tag) {
    // A released CLI pins its own release, so its defaults and the pinned runtime's scripts are the same version.
    sha = cli.sha ?? resolveTag(git, repository, cli.tag, runtime);
    tag = cli.tag;
    err(`pinning ${tag} (the release of this CLI)\n`);
  } else if (files && !options.noVerifyPin) {
    // An untagged source checkout has no release of its own; choose the newest callable one.
    const search = await searchReleases({ ...lookup, pin: pinCommand });
    if (search.unverified) throw new PinError(unverifiedMessage(labelOf(search.release), search.unverified));
    if (!search.found) throw new PinError(`Pin a commit: ${pinCommand} (no Mordecai release accepts workflow_call yet; newest: ${search.newest})`);
    ({ sha, tag } = search.found);
    err(search.skipped === 0 ? `pinning ${tag} (newest release)\n` : `pinning ${tag} (newest release that accepts workflow_call; ${search.newest} does not)\n`);
    checked = true;
  } else {
    const [newest] = listReleases({ git, repository, runtime, pin: pinCommand });
    ({ sha, tag } = newest);
    err(`pinning ${tag} (newest release)\n`);
  }

  const pin = { sha, tag };
  if (files && !checked) {
    if (options.noVerifyPin) {
      err(`note: ${labelOf(pin)} was not checked for workflow_call (--no-verify-pin)\n`);
    } else {
      const result = await checkCallable({ ...lookup, sha });
      if (result.unverified) throw new PinError(unverifiedMessage(labelOf(pin), result.unverified));
      if (result.missing.length > 0) {
        const predates = `${labelOf(pin)} predates callable workflows (${result.missing.join(", ")} lack a workflow_call trigger).`;
        if (runtime) {
          // The next step is a command that works: the newest callable commit the checkout has, else how to get one.
          let found = null;
          try {
            found = await newestCallable({ ...lookup, except: sha });
          } catch {
            // Advice only: fall back to the fetch.
          }
          throw new PinError(found
            ? `${predates} The newest callable commit in ${runtime} is ${found.sha} (${found.ref}); run again with --sha ${found.sha}`
            : `${predates} Pin a commit that has them: git -C ${runtime} fetch origin ${CALLABLE_BRANCH}, then use git -C ${runtime} rev-parse FETCH_HEAD as --sha`);
        }
        let release = "";
        try {
          const search = await searchReleases({ ...lookup, pin: pinCommand, except: sha });
          if (search.found) release = ` or ${upgradeFlag} ${search.found.tag}`;
        } catch {
          // Advice only: no release to name when the lookup fails.
        }
        throw new PinError(`${predates} Pin a commit that has them: --sha <commit> --runtime PATH${release}`);
      }
      if (announce) err(`verified ${labelOf(pin)} accepts workflow_call (raw.githubusercontent.com)\n`);
    }
  }
  downgrade();
  return pin;
}
