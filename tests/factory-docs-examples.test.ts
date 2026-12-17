import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../scripts/factory/config.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";

// Keeps the documentation honest: every version 1 YAML example in README.md and
// docs/** (except docs/factory/**) must load, unless it is marked as intentionally
// invalid. The Convocados example's bot login must follow FACTORY_APP_SLUG.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const at = (path: string) => join(ROOT, path);
const EXAMPLE = at("examples/v1/convocados.factory.yaml");
const INVALID_MARKER = "<!-- invalid-example -->";
const FENCE_OPEN = /^(\s*)```yaml\s*$/;
const VERSION_ONE = /^version:\s*1\s*(#.*)?$/;

/** Every .md file under `directory`, skipping the `skip` directory. */
function markdownFiles(directory: string, skip: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (path !== skip) found.push(...markdownFiles(path, skip));
    } else if (name.endsWith(".md")) {
      found.push(path);
    }
  }
  return found.sort();
}

interface YamlBlock {
  file: string;
  line: number;
  text: string;
  invalid: boolean;
}

/** Fenced ```yaml blocks, dedented to the fence's indentation (list items indent them). */
function yamlBlocks(file: string): YamlBlock[] {
  const lines = readFileSync(file, "utf8").split("\n");
  const blocks: YamlBlock[] = [];
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE_OPEN.exec(lines[index]);
    if (!open) continue;
    const indent = open[1].length;
    const body: string[] = [];
    let end = index + 1;
    while (end < lines.length && lines[end].trim() !== "```") {
      const strip = Math.min(indent, lines[end].length - lines[end].trimStart().length);
      body.push(lines[end].slice(strip));
      end++;
    }
    let previous = index - 1;
    while (previous >= 0 && lines[previous].trim() === "") previous--;
    blocks.push({
      file,
      line: index + 1,
      text: `${body.join("\n")}\n`,
      invalid: previous >= 0 && lines[previous].trim() === INVALID_MARKER,
    });
    index = end;
  }
  return blocks;
}

const docFiles = [at("README.md"), ...markdownFiles(at("docs"), at("docs/factory"))];
const versionOneBlocks = docFiles
  .flatMap(yamlBlocks)
  .filter((block) => block.text.split("\n").some((line) => VERSION_ONE.test(line.trim())));

test("the documentation has version 1 examples to check", () => {
  assert.ok(versionOneBlocks.length > 0, "no version 1 yaml blocks found");
});

for (const block of versionOneBlocks) {
  const label = `${relative(ROOT, block.file)}:${block.line}`;
  test(`${label} ${block.invalid ? "is rejected by the loader" : "loads"}`, () => {
    const directory = mkdtempSync(join(tmpdir(), "mordecai-docs-"));
    try {
      const file = join(directory, "factory.yaml");
      writeFileSync(file, block.text);
      const load = () => loadConfig(undefined, cleanEnv({ FACTORY_CONFIG: file }));
      if (block.invalid) {
        assert.throws(load);
      } else {
        assert.doesNotThrow(load);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("the v1 Convocados example takes its bot login from FACTORY_APP_SLUG", () => {
  const plain = loadConfig(undefined, cleanEnv({ FACTORY_CONFIG: EXAMPLE }));
  assert.equal(plain.identities[plain.identity].login, "mordecai-factory[bot]");

  const slugged = loadConfig(undefined, cleanEnv({ FACTORY_CONFIG: EXAMPLE, FACTORY_APP_SLUG: "convocados-master" }));
  assert.equal(slugged.identities[slugged.identity].login, "convocados-master[bot]");
});
