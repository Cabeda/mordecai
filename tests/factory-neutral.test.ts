import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ALLOWED_PAIR_HASHES, FORBIDDEN_HASHES, checkNeutrality, neutralityViolations,
} from "../scripts/factory/check-neutral.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts/factory/check-neutral.mjs");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// A made-up word stands in for the real tokens, whose hashes are the only place they are recorded.
const WORD = "zorblax";
const options = { forbidden: [sha(WORD), sha("zorblax.example"), sha("quux-zorb"), sha(WORD.replace("a", "à"))], allowedPairs: [sha("zorblax/widget")] };
const hits = (text: string) => neutralityViolations(text, options);

test("a token is found whatever its case, punctuation or position", () => {
  assert.deepEqual(hits("nothing here\nthe zorblax is here\nZORBLAX\n(Zorblax)\n@zorblax\nzorblax's"), [2, 3, 4, 5, 6]);
  assert.deepEqual(hits("a_zorblax_b zorblax_b"), [1]);
  assert.deepEqual(hits("path/to/zorblax/file.txt"), [1]);
  assert.deepEqual(hits("https://zorblax.example/page"), [1], "a dotted domain token");
  assert.deepEqual(hits("host quux-zorb here"), [1], "a hyphenated token");
  assert.deepEqual(hits("a.quux-zorb.com"), [1], "inside a longer domain");
});

test("a word that merely contains a token is not a hit", () => {
  assert.deepEqual(hits("zorblaxes zorblaxian prezorblax zorblax2"), []);
  assert.deepEqual(hits("quux zorb quux-zorbs"), []);
});

test("camelCase pieces and accent-folded spellings are checked", () => {
  assert.deepEqual(hits("const myZorblaxUrl = 1;"), [1]);
  assert.deepEqual(hits("const zorblaxClient = 1;"), [1]);
  assert.deepEqual(hits("zorblàx"), [1], "the accented spelling");
  assert.deepEqual(hits("zorblax".normalize("NFD").replace("a", "a\u0300")), [1], "a decomposed accent");
});

test("only the exact allowed owner/name pair is skipped", () => {
  assert.deepEqual(hits("uses: Zorblax/Widget/.github/actions/x@v1"), []);
  assert.deepEqual(hits('"url": "https://github.com/zorblax/widget.git"'), []);
  assert.deepEqual(hits("component: gitlab.com/zorblax/widget/review@abc"), []);
  assert.deepEqual(hits("uses: zorblax/other/.github/x@v1"), [1], "another repository of the same owner");
  assert.deepEqual(hits("zorblax/widget and zorblax"), [1], "the pair is skipped, a bare token beside it is not");
  assert.deepEqual(hits("widget/zorblax"), [1]);
});

test("line numbers are 1-based and CRLF is handled", () => {
  assert.deepEqual(hits("a\r\nb\r\nzorblax\r\n"), [3]);
  assert.deepEqual(hits(""), []);
});

test("the shipped lists hold hashes only, and are not empty", () => {
  for (const list of [FORBIDDEN_HASHES, ALLOWED_PAIR_HASHES]) {
    assert.ok(list.length > 0);
    for (const entry of list) assert.match(entry, /^[0-9a-f]{64}$/);
  }
});

function repository(context: { after: (fn: () => void) => void }, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-neutral-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  };
  git("init", "--quiet");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git("add", "-A");
  return dir;
}

test("checkNeutrality reads every tracked text file, including LICENSE, skips binary files, and reports path:line", (context) => {
  const dir = repository(context, {
    "LICENSE": "Copyright zorblax\n",
    "docs/a.md": "fine\nzorblax is named\n",
    "src/b.txt": "clean\n",
    "bin/c.dat": "zorblax\0binary",
  });
  const { files, hits: found } = checkNeutrality(dir, options);
  assert.deepEqual(found, ["LICENSE:1", "docs/a.md:2"]);
  assert.equal(files, 3, "only the binary file is not read");
});

test("the CLI exits 0 when clean and 2 on misuse", (context) => {
  // The shipped hashes name real tokens, so the CLI is exercised against a repository that has none of them.
  const clean = repository(context, { "a.txt": "nothing to see\n", "LICENSE": "legal text\n" });
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: cleanEnv() });
  const ok = run("--root", clean);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^check-neutral: 2 files clean\n$/);
  assert.equal(run("--bogus").status, 2);
  assert.equal(run("--root").status, 2);
});

test("this repository is neutral", () => {
  const { hits: found } = checkNeutrality(ROOT);
  assert.deepEqual(found, []);
});
