import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one place the canonical Mordecai repository is named at runtime:
 * `repository.url` in package.json. Everything that needs the default runtime
 * or reusable-workflow source reads it here. GitHub requires a literal in a
 * workflow `uses:` line and in action defaults; tests/factory-repository.test.ts
 * pins those literals to this value.
 */
const HERE = dirname(fileURLToPath(import.meta.url));

/** The nearest package.json at or above this directory (the runtime root, whatever the checkout layout). */
function findPackageJson(directory = HERE) {
  for (let current = directory, depth = 0; depth < 5; current = dirname(current), depth += 1) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No package.json at or above ${directory}; the Mordecai repository is named in its repository.url`);
}
const REPOSITORY_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/;

/** `owner/name` of the canonical Mordecai repository, from package.json. */
export function canonicalRepository(packageFile = findPackageJson()) {
  const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
  const url = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  const match = REPOSITORY_URL.exec(String(url ?? ""));
  if (!match) throw new Error(`${packageFile}: repository.url must be https://github.com/<owner>/<name>.git`);
  return match[1];
}

/** The same repository as a GitLab project path (GitLab paths are lowercase). */
export function canonicalGitlabProject(packageFile = findPackageJson()) {
  return canonicalRepository(packageFile).toLowerCase();
}

/**
 * The repository a job runs for. GITHUB_REPOSITORY is set by GitHub Actions;
 * no consumer repository is assumed when it is missing.
 */
export function requireRepository(environment = process.env) {
  const repository = environment.GITHUB_REPOSITORY;
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY is required (owner/name); it is set by GitHub Actions");
  }
  return repository;
}
