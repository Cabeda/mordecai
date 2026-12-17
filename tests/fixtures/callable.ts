import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { MODULE_WORKFLOWS } from "../../scripts/factory/sync/generate.mjs";

/** Every workflow file a generated caller can call, from the generator's own table. */
export const CALLED_FILES: string[] = [...new Set(
  Object.values(MODULE_WORKFLOWS as Record<string, { file: string }[]>).flatMap((definitions) => definitions.map((definition) => definition.file)),
)];

/**
 * Makes a synthetic runtime checkout look like a release that accepts `workflow_call`:
 * writes the smallest callable workflow for every called file, or adds the trigger to a copy already there.
 * `except` leaves files uncallable (or absent) on purpose; `only` touches just those files.
 */
export function writeCallableWorkflows(dir: string, { except = [], only }: { except?: string[]; only?: string[] } = {}): void {
  for (const file of CALLED_FILES) {
    if (except.includes(file) || (only && !only.includes(file))) continue;
    const path = join(dir, ".github/workflows", file);
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) {
      writeFileSync(path, "on:\n  workflow_call:\n");
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (!/^\s{2}workflow_call:/m.test(text)) writeFileSync(path, text.replace(/^on:\n/m, "on:\n  workflow_call:\n"));
  }
}

/** What sync says when it was given no `--runtime` to check a pin against. */
export const uncheckedNote = (label: string): string =>
  `note: could not check that ${label} accepts workflow_call; pass --runtime PATH to check it\n`;
