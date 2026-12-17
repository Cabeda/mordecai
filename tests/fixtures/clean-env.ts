// Hermetic child-process environments. A developer shell or CI job exports
// FACTORY_*, GITHUB_*, GH_TOKEN and friends; none of that may steer a test.
// GIT_* (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_AUTHOR_*...) would point a test's git at some other
// repository or identity; a test that needs one passes it explicitly through `extra`.
const LEAKY = /^(FACTORY_|GITHUB_|GLAB_|CI_|GIT_)|^(GH_TOKEN|GITHUB_TOKEN|GH_HOST|CI)$/;

/** process.env minus FACTORY_*, GITHUB_*, GIT_*, GH_TOKEN, GH_HOST, GLAB_* and CI_*. PATH, HOME, TMPDIR, LANG and TZ stay. */
export function cleanEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !LEAKY.test(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Removes the leaky variables from this process (for in-process runs) and returns a restore function. */
export function scrubProcessEnv(): () => void {
  const removed: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && LEAKY.test(key)) { removed[key] = value; delete process.env[key]; }
  }
  return () => { Object.assign(process.env, removed); };
}
