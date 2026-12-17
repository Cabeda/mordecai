/**
 * E2 sync journeys, both forges: `mordecai sync` driven in-process
 * (scripts/factory/sync/cli.mjs `main` with injected I/O), offline. Tags resolve
 * through a stand-in `git ls-remote`, and the callable check reads workflow files
 * from a stand-in `fetch`: nothing touches the network.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../factory/config.mjs";
import { GITHUB_WORKFLOW_PATH, GITLAB_CI_PATH } from "../../factory/sync/generate.mjs";
import { main as sync } from "../../factory/sync/cli.mjs";
import { EVAL_SHA, fail, pass } from "../lib.mjs";

const OLD_TAG = "v1.0.0";
const NEW_TAG = "v1.1.0";
const NEW_SHA = "fedcba9876543210fedcba9876543210fedcba98";

const TAGS = { [OLD_TAG]: EVAL_SHA, [NEW_TAG]: NEW_SHA };

/** `git ls-remote <url> refs/tags/TAG^{}` for the two release tags; every other git call fails as it would offline. */
function git(args) {
  const [command, , ref] = args;
  const tag = command === "ls-remote" ? /^refs\/tags\/(.+)\^\{\}$/.exec(ref ?? "")?.[1] : undefined;
  if (tag && TAGS[tag]) return { status: 0, stdout: `${TAGS[tag]}\t${ref}\n`, stderr: "" };
  return { status: 1, stdout: "", stderr: "offline" };
}

/** Every workflow file a pin could name accepts workflow_call. */
const fetch = async () => ({ ok: true, status: 200, text: async () => "on:\n  workflow_call:\n" });

async function run(dir, forge, argv) {
  let out = "";
  let err = "";
  const code = await sync(["--forge", forge, ...argv], {
    cwd: dir,
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    git, fetch,
    loadConfig: () => loadConfig(join(dir, "factory.json"), {}),
  });
  return { code, out, err };
}

const pathOf = (forge) => (forge === "github" ? GITHUB_WORKFLOW_PATH : GITLAB_CI_PATH);
const read = (dir, forge) => (existsSync(join(dir, pathOf(forge))) ? readFileSync(join(dir, pathOf(forge)), "utf8") : null);
const describe = (result) => `exit ${result.code}: ${(result.err || result.out).trim().slice(0, 300)}`;

export async function syncDrift({ forge, dir }) {
  const checks = [];
  const first = await run(dir, forge, ["--sha", EVAL_SHA]);
  const original = read(dir, forge);
  checks.push(first.code === 0 && original !== null ? pass("generate", `wrote ${pathOf(forge)}`) : fail("generate", describe(first)));
  if (original === null) return checks;

  const clean = await run(dir, forge, ["--check"]);
  checks.push(clean.code === 0 ? pass("check-clean", "--check exits 0 on a fresh file") : fail("check-clean", describe(clean)));

  const tampered = forge === "github"
    ? original.replace("contents: read", "contents: write")
    : original.replace("merge_request_event", "push");
  if (tampered === original) return [...checks, fail("tamper", "the generated file has nothing to hand-edit; the eval needs updating")];
  writeFileSync(join(dir, pathOf(forge)), tampered);
  const drift = await run(dir, forge, ["--check"]);
  checks.push(
    drift.code === 1 && /^[-+]/m.test(drift.out)
      ? pass("check-drift", "--check exits 1 and prints the diff after a hand edit")
      : fail("check-drift", describe(drift)),
  );

  const repaired = await run(dir, forge, []);
  checks.push(
    repaired.code === 0 && read(dir, forge) === original
      ? pass("repair", "`sync` restores the generated file byte for byte")
      : fail("repair", describe(repaired)),
  );
  return checks;
}

export async function upgrade({ forge, dir }) {
  const checks = [];
  const first = await run(dir, forge, ["--upgrade", OLD_TAG]);
  const before = read(dir, forge);
  if (first.code !== 0 || before === null) return [fail("generate", describe(first))];
  if (!before.includes(`# ${OLD_TAG}`)) return [fail("generate", `the pin comment does not name ${OLD_TAG}`)];

  const upgraded = await run(dir, forge, ["--upgrade", NEW_TAG]);
  const after = read(dir, forge);
  if (upgraded.code !== 0 || after === null) return [...checks, fail("upgrade", describe(upgraded))];

  const a = before.split("\n");
  const b = after.split("\n");
  const changed = [];
  const stray = [];
  if (a.length !== b.length) stray.push(`line count ${a.length} -> ${b.length}`);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] === b[index]) continue;
    changed.push(b[index].trim());
    const expected = a[index].replaceAll(EVAL_SHA, NEW_SHA).replaceAll(`# ${OLD_TAG}`, `# ${NEW_TAG}`);
    if (expected !== b[index]) stray.push(`line ${index + 1}: ${JSON.stringify(a[index].trim())} -> ${JSON.stringify(b[index].trim())}`);
  }
  checks.push(
    stray.length === 0 && changed.length > 0
      ? pass("only-the-pin", `${changed.length} line(s) changed, all of them pin or tag`)
      : fail("only-the-pin", stray.length > 0 ? stray.join("; ") : "nothing changed"),
  );
  checks.push(!after.includes(EVAL_SHA) && after.includes(NEW_SHA) ? pass("old-pin-gone", "no line still names the old commit") : fail("old-pin-gone", "the old SHA remains or the new one is missing"));
  const clean = await run(dir, forge, ["--check"]);
  checks.push(clean.code === 0 ? pass("check-clean", "--check passes with the new pin read back from the file") : fail("check-clean", describe(clean)));
  return checks;
}
