// A fake GitHub for init, try and doctor tests: a stateful `gh` on PATH
// (factory-init-gh.mjs) plus a local bare repository that `gh repo clone`
// clones and the adoption branch is pushed to. No network, no GitHub writes.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, scrubProcessEnv } from "./clean-env.ts";

export const REPO = "acme/widgets";
export const SHA = "d".repeat(40);

const stub = fileURLToPath(new URL("./factory-init-gh.mjs", import.meta.url));
const gitEnv = { ...cleanEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" };

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv }).trim();
}

export type World = ReturnType<typeof createWorld>;

export function createWorld(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-world-"));
  let restoreEnv = () => {};
  let saved: { PATH?: string; state?: string; log?: string } | undefined;
  const cleanup = () => {
    if (saved) {
      process.env.PATH = saved.PATH;
      for (const [key, value] of [["FAKE_GH_STATE", saved.state], ["FAKE_GH_LOG", saved.log]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  };
  // A setup step that throws must not leave the directory (or the PATH change) behind.
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`);
    chmodSync(join(bin, "gh"), 0o755);

    const remote = join(dir, "remote.git");
    const seed = join(dir, "seed");
    git(dir, "init", "--quiet", "--bare", "-b", "main", remote);
    git(dir, "init", "--quiet", "-b", "main", seed);
    writeFileSync(join(seed, "README.md"), "# widgets\n");
    // Files the fake API serves from the default branch exist in the clone too.
    for (const [path, content] of Object.entries((overrides.files ?? {}) as Record<string, string>)) {
      mkdirSync(dirname(join(seed, path)), { recursive: true });
      writeFileSync(join(seed, path), content);
    }
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "seed");
    git(seed, "push", "--quiet", remote, "main");

    const stateFile = join(dir, "state.json");
    const logFile = join(dir, "calls.log");
    writeFileSync(logFile, "");
    const state = {
      repo: REPO, remote,
      repoInfo: { default_branch: "main", archived: false, permissions: { admin: true } },
      user: { login: "owner", id: 7 },
      files: {} as Record<string, string>, variables: {} as Record<string, string>,
      secrets: {} as Record<string, string[]>, environments: {} as Record<string, unknown>,
      rulesets: [] as unknown[], labels: [] as string[], checkRuns: [] as unknown[], pulls: [] as unknown[], issues: [] as unknown[],
      ...overrides,
    };
    writeFileSync(stateFile, JSON.stringify(state));

    restoreEnv = scrubProcessEnv();
    saved = { PATH: process.env.PATH, state: process.env.FAKE_GH_STATE, log: process.env.FAKE_GH_LOG };
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
    process.env.FAKE_GH_STATE = stateFile;
    process.env.FAKE_GH_LOG = logFile;

    return {
      dir, remote,
      state: () => JSON.parse(readFileSync(stateFile, "utf8")),
      update(change: (state: any) => void) {
        const current = JSON.parse(readFileSync(stateFile, "utf8"));
        change(current);
        writeFileSync(stateFile, JSON.stringify(current));
      },
      calls: (): string[][] => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
      /** Calls whose first words match, e.g. `called("secret", "set")`. */
      called(...words: string[]) {
        return this.calls().filter((call) => words.every((word, index) => call[index] === word));
      },
      branches: () => git(remote, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort(),
      show: (branch: string, path: string) => git(remote, "show", `${branch}:${path}`),
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Captures what a command prints. */
export function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (text: string) => { out.push(text); }, stderr: (text: string) => { err.push(text); } },
    stdout: () => out.join(""), stderr: () => err.join("") };
}
