#!/usr/bin/env node
/**
 * Neutrality gate: this repository names no person, employer or other project.
 *
 * The forbidden tokens are not written anywhere. Only the SHA-256 hash of each
 * lowercase token is, so this file, its tests and its output name nothing. A
 * tracked text file fails when any token of it hashes to a listed value.
 *
 * Tokenizing: every run of letters and digits is a token; a run joined by `.`
 * or `-` is also checked as one token (`name.tld`, `two-words`) for every
 * stretch of up to four parts; camelCase pieces and accent-folded spellings are
 * checked too. Case is ignored.
 *
 * One exception: the canonical Mordecai repository slug (`owner/name`) must
 * appear as a literal in workflow `uses:` lines, the runtime action default,
 * package.json and the GitLab component defaults. Its hash is listed in
 * ALLOWED_PAIR_HASHES and only that exact `owner/name` pair is skipped.
 *
 * Usage: node scripts/factory/check-neutral.mjs [--root DIR]
 * Exit:  0 clean, 1 hits (printed as file:line, never the token), 2 usage.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** SHA-256 (hex) of each forbidden lowercase token. */
export const FORBIDDEN_HASHES = Object.freeze([
  "1e6c18af96f2b9c9989ab813495c2fdafbf5d609e3622410b7457a7865f511a1",
  "52741fdbd27479d72512f20f951d8e3452166cba2dd13296ebb5b80c5a0abe31",
  "d2d36b886662ff425b131834dd5be9a2fb33e402a10392f9ad83fc84dceb3c72",
  "1ec4ed037766aa181d8840ad04b9fc6e195fd37dedc04c98a5767a67d3758ece",
  "d994e1d001886fe5b45b1267bd1fa2b752ac50742579bd3dad7b2a2aa0ed6866",
  "aa59343f9ebb354fb5cdff10eae7fa725a0b1e2ef6b8ea360d95873fa28df8a9",
  "5edc00f2fc3922bc3269121ea9a09f1b469a0ac6ed88f8d77c61cc7fd0072ddf",
  "a5ce0b952ec2c8d3990808a8a58f772c356c4182f37b7ed0917d329ce55f8507",
  "be64cbbf6b459eeaa7cbbb720eb7aec3d5ec8a666bf7cd880983b123305b23b0",
  "92d6f8d60fd69d558af80d0bfa5b728799b0e1295701cf102f967a5f1d8cf848",
  "a259c2b50d785080f8be7f17caf8156c8d18f47edbaf518fa6f59f29cd28f15c",
]);

/** SHA-256 (hex) of the lowercase `owner/name` pairs allowed to appear literally. */
export const ALLOWED_PAIR_HASHES = Object.freeze([
  "6ad675be869783aa6d9ce2d4f6ca239319d55ebb1923b29ef7c5e02bc7c4caf0",
]);

const MAX_PARTS = 4;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const fold = (text) => text.normalize("NFD").replace(/\p{M}/gu, "");

/** Replace each allowed `owner/name` pair with spaces so its parts are not read as tokens. */
function maskAllowedPairs(line, allowedPairs) {
  if (allowedPairs.size === 0 || !line.includes("/")) return line;
  let masked = line;
  const pair = /(?=([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))/g;
  for (let match = pair.exec(line); match !== null; match = pair.exec(line)) {
    if (match.index === pair.lastIndex) pair.lastIndex += 1;
    const [, owner, name] = match;
    const candidate = `${owner}/${name.replace(/\.git$/, "")}`.toLowerCase();
    if (!allowedPairs.has(sha256(candidate))) continue;
    const length = owner.length + 1 + name.length;
    masked = masked.slice(0, match.index) + " ".repeat(length) + masked.slice(match.index + length);
  }
  return masked;
}

/** Every string of `line` that is checked against the forbidden hashes. */
function* candidates(line) {
  const runs = line.normalize("NFC").match(/[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*/gu) ?? [];
  for (const run of runs) {
    const pieces = run.split(/([.-])/u);
    for (let start = 0; start < pieces.length; start += 2) {
      for (let count = 1; count <= MAX_PARTS && start + (count - 1) * 2 < pieces.length; count += 1) {
        const text = pieces.slice(start, start + (count - 1) * 2 + 1).join("");
        yield text.toLowerCase();
        yield fold(text).toLowerCase();
        if (count === 1) for (const part of text.split(/(?<=\p{Ll})(?=\p{Lu})/u)) yield part.toLowerCase();
      }
    }
  }
}

/**
 * The 1-based line numbers of `text` that contain a forbidden token.
 * @param {string} text
 * @param {{ forbidden?: readonly string[], allowedPairs?: readonly string[] }} [options] hash lists (for tests)
 * @returns {number[]}
 */
export function neutralityViolations(text, { forbidden = FORBIDDEN_HASHES, allowedPairs = ALLOWED_PAIR_HASHES } = {}) {
  const forbiddenSet = new Set(forbidden);
  const allowed = new Set(allowedPairs);
  const lines = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const candidate of candidates(maskAllowedPairs(line, allowed))) {
      if (forbiddenSet.has(sha256(candidate))) {
        lines.push(index + 1);
        return;
      }
    }
  });
  return lines;
}

/** Tracked and new (not ignored) files under `root`, minus deleted ones. */
export function checkedFiles(root) {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return output.split("\0").filter((file) => file && existsSync(join(root, file)));
}

/**
 * @param {string} root a git work tree
 * @param {{ forbidden?: readonly string[], allowedPairs?: readonly string[] }} [options]
 * @returns {{ files: number, hits: string[] }} hits are `path:line`
 */
export function checkNeutrality(root, options) {
  const hits = [];
  let files = 0;
  for (const file of checkedFiles(root)) {
    const buffer = readFileSync(join(root, file));
    if (buffer.includes(0)) continue;
    files += 1;
    for (const line of neutralityViolations(buffer.toString("utf8"), options)) hits.push(`${file}:${line}`);
  }
  return { files, hits };
}

function main(argv) {
  const rootFlag = argv.indexOf("--root");
  const unknown = argv.filter((arg, index) => rootFlag === -1 || (index !== rootFlag && index !== rootFlag + 1));
  if (unknown.length > 0 || (rootFlag !== -1 && !argv[rootFlag + 1])) {
    console.error("Usage: node scripts/factory/check-neutral.mjs [--root DIR]");
    return 2;
  }
  const root = rootFlag === -1
    ? execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
    : argv[rootFlag + 1];
  const { files, hits } = checkNeutrality(root);
  if (hits.length > 0) {
    console.error(`check-neutral: ${hits.length} forbidden token(s); the token is never printed`);
    for (const hit of hits) console.error(hit);
    return 1;
  }
  console.log(`check-neutral: ${files} files clean`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
