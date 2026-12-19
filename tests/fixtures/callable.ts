import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { MODULE_WORKFLOWS } from "../../scripts/factory/sync/generate.mjs";
import { acceptsWorkflowCall } from "../../scripts/factory/sync/callable.mjs";
import { SLUG } from "./slug.ts";

/** Every workflow file a generated caller can call, from the generator's own table. */
export const CALLED_FILES: string[] = [...new Set(
  Object.values(MODULE_WORKFLOWS as Record<string, { file: string }[]>).flatMap((definitions) => definitions.map((definition) => definition.file)),
)];

/**
 * `text` with `workflow_call` added to its `on:` block. Handles the block map (`on:\n  push:`), the block list
 * (`on:\n  - push`), `on: [a, b]` and `on: push`; any other shape throws, so a fixture never claims to be callable
 * while the trigger is missing.
 */
export function addWorkflowCall(text: string): string {
  if (acceptsWorkflowCall(text)) return text;
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^on\s*:/.test(line));
  if (at < 0) throw new Error("callable fixture: the workflow has no top-level `on:` to add workflow_call to");
  const rest = lines[at].slice(lines[at].indexOf(":") + 1).trim();
  if (rest === "") {
    const next = lines.slice(at + 1).find((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    if (next !== undefined && /^\s+-\s/.test(next)) lines.splice(at + 1, 0, `${/^\s+/.exec(next)![0]}- workflow_call`);
    else lines.splice(at + 1, 0, "  workflow_call:");
  } else if (/^\[.*\]$/.test(rest)) {
    lines[at] = `on: [workflow_call${rest === "[]" ? "" : `, ${rest.slice(1)}`}`;
  } else if (/^[\w-]+$/.test(rest)) {
    lines[at] = `on: [workflow_call, ${rest}]`;
  } else {
    throw new Error(`callable fixture: cannot add workflow_call to \`on: ${rest}\``);
  }
  const result = lines.join("\n");
  if (!acceptsWorkflowCall(result)) throw new Error("callable fixture: workflow_call was not inserted");
  return result;
}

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
    writeFileSync(path, addWorkflowCall(readFileSync(path, "utf8")));
  }
}

type Reply = { ok: boolean; status: number; text: () => Promise<string> };

/**
 * A stand-in for `fetch` that answers the raw.githubusercontent.com lookups sync makes, with no network.
 * By default every called file accepts workflow_call. `uncallable`: files whose text has no such trigger;
 * `absent`: files that answer 404; `status`: a status for every file (a server error, say); `fail`: the
 * message of a network error for every file, raised as `fetch` does (`TypeError: fetch failed` with the reason as its `cause`).
 * `urls` records what was asked.
 */
export function callableFetch({ uncallable = [], absent = [], status, fail }: { uncallable?: string[]; absent?: string[]; status?: number; fail?: string } = {}) {
  const urls: string[] = [];
  const fetch = async (url: string): Promise<Reply> => {
    urls.push(url);
    if (fail !== undefined) throw new TypeError("fetch failed", { cause: new Error(fail) });
    const file = url.slice(url.lastIndexOf("/") + 1);
    const reply = (code: number, body: string): Reply => ({ ok: code >= 200 && code < 300, status: code, text: async () => body });
    if (status !== undefined) return reply(status, "");
    if (absent.includes(file)) return reply(404, "404: Not Found");
    return reply(200, uncallable.includes(file) ? "on:\n  workflow_dispatch:\n" : "on:\n  workflow_call:\n");
  };
  return { fetch, urls };
}

/**
 * `fetch` for a test that must never reach the network. It records every call and still fails it loudly, because the
 * code under test may swallow the error (a failed lookup is reported, not thrown): when `context` is given, the test
 * also fails afterwards if anything was asked.
 */
export function noFetch(context?: { after: (fn: () => void) => void }) {
  const calls: string[] = [];
  const fetch = async (url: string): Promise<never> => {
    calls.push(url);
    throw new Error(`unexpected fetch of ${url}`);
  };
  context?.after(() => assert.deepEqual(calls, [], "no network was expected"));
  return Object.assign(fetch, { calls });
}

/** The raw URL sync fetches for a workflow file of a commit. */
export const rawUrl = (sha: string, file: string, repository = SLUG): string =>
  `https://raw.githubusercontent.com/${repository}/${sha}/.github/workflows/${file}`;
