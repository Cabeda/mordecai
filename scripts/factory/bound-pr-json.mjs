import { readFileSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/**
 * Bound a captured `gh pr view --json` payload to a byte limit by keeping
 * only the most recent comments. A long-lived Change accumulates comments
 * until the raw capture exceeds the reviewer cap — deterministically, and
 * worse with every round — after which no review can ever run (#2393).
 * Prior verdicts and reviews live in the most recent comments, so suffix
 * truncation keeps what the reviewer actually needs. Deterministic: the
 * first of [25, 10, 5, 0] kept comments whose serialization fits wins.
 */
export const KEEPS = [25, 10, 5, 0];

export function boundPrJson(payload, limit = 262144) {
  const comments = Array.isArray(payload?.comments) ? payload.comments : [];
  for (const keep of KEEPS) {
    const bounded = { ...payload, comments: keep === 0 ? [] : comments.slice(-keep) };
    const text = JSON.stringify(bounded);
    if (Buffer.byteLength(text) <= limit) return { text, keep };
  }
  const minimal = JSON.stringify({ ...payload, comments: [] });
  throw new Error(
    `pr.json exceeds ${limit} bytes even with no comments (${Buffer.byteLength(minimal)} bytes); ` +
    `body/reviews alone are too large`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [input, output, limitArg] = process.argv.slice(2);
  if (!input || !output) { console.error("Usage: bound-pr-json.mjs <pr-full.json> <pr.json> [limit]"); process.exit(2); }
  const payload = JSON.parse(readFileSync(input, "utf8"));
  const { text, keep } = boundPrJson(payload, limitArg ? Number(limitArg) : 262144);
  writeFileSync(output, text);
  console.log(`capture: kept last ${keep} of ${payload.comments?.length ?? 0} comments (${Buffer.byteLength(text)} bytes)`);
}
