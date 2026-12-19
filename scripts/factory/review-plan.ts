/**
 * Deterministic review pre-pass: everything the Reviewer agent would
 * otherwise spend serial LLM turns rediscovering — changed paths, lens
 * selection, diff size, prior signed review, current checks, patch-id.
 *
 * Runs in the trusted `head` step (never inside the candidate container) and
 * writes one bounded JSON file the agent reads. Nothing here is authority:
 * the prior review is reported unverified (the signing key never enters the
 * reviewer job); picker, publisher and merge gate re-verify with the key.
 *
 * Usage: node review-plan.ts <pr.json> <diff.patch> <review-plan.json>
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { latestSignedVerdict, reviewEntries } from "./verdict-ledger.ts";
import { currentPatchId } from "./patch-id.ts";
import { pickLenses } from "./pick-lenses.mjs";

/** Parallel lenses only pay off on diffs with enough surface to split. */
export const LENS_MIN_CHANGED_LINES = 200;
export const LENS_MIN_FILES = 4;
export const LENS_MIN_DIFF_BYTES = 32_768;
const MAX_PLAN_BYTES = 32_768;
const MAX_PRIOR_BODY = 6_000;
const MAX_LEDGER_ENTRIES = 20;
const MAX_LEDGER_TITLE = 160;

export interface PriorLedgerEntry {
  id: string;
  kind: "blocker" | "follow-up";
  title: string;
}

/**
 * Stable ids for the findings in a prior review body, so the next review can
 * answer them one by one instead of re-deriving them from prose. Recognises
 * the current explicit form (`### B1. ...`, `- F1: ...`) and the legacy
 * numbered forms older reviews used (`### 1. ...`, `## Blocker 1 — ...`,
 * `Follow-up: ...`). Bare entries get the next free id in their sequence.
 */
export function extractFindingsLedger(body: string): PriorLedgerEntry[] {
  const entries: PriorLedgerEntry[] = [];
  const seen = new Set<string>();
  const nextId = (prefix: "B" | "F", explicit?: string): string => {
    if (explicit) return `${prefix}${explicit}`;
    let n = 1;
    while (seen.has(`${prefix}${n}`)) n += 1;
    return `${prefix}${n}`;
  };
  const add = (prefix: "B" | "F", kind: PriorLedgerEntry["kind"], explicit: string | undefined, raw: string) => {
    const title = raw.replace(/[*`_]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_LEDGER_TITLE);
    if (!title || entries.length >= MAX_LEDGER_ENTRIES) return;
    const id = nextId(prefix, explicit);
    if (seen.has(id)) return;
    seen.add(id);
    entries.push({ id, kind, title });
  };
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    let match = /^###\s+(B\d+)[.:)\s]\s*(.+)$/.exec(trimmed);
    if (match) { add("B", "blocker", match[1].slice(1), match[2]); continue; }
    match = /^###\s+(\d+)[.)]\s+(.+)$/.exec(trimmed);
    if (match) { add("B", "blocker", match[1], match[2]); continue; }
    match = /^#{2,3}\s+Blocker\s+(\d+)\s*[—:–-]\s*(.+)$/.exec(trimmed);
    if (match) { add("B", "blocker", match[1], match[2]); continue; }
    match = /^Follow-up:\s*(?:F(\d+)[.:\s-]+)?(.+)$/.exec(trimmed);
    if (match) { add("F", "follow-up", match[1], match[2]); continue; }
    match = /^[-*]\s+(F\d+)[.:]\s*(.+)$/.exec(trimmed);
    if (match) { add("F", "follow-up", match[1].slice(1), match[2]); continue; }
  }
  return entries;
}

export interface ReviewPlanInput {
  number: number;
  headRefOid: string;
  baseRefOid: string;
  comments?: unknown[];
  reviews?: unknown[];
  statusCheckRollup?: Array<{
    name?: string | null;
    context?: string | null;
    conclusion?: string | null;
    state?: string | null;
  }> | null;
}

export function diffStats(diff: string): {
  changedPaths: string[];
  addedLines: number;
  deletedLines: number;
} {
  const paths = new Set<string>();
  let addedLines = 0;
  let deletedLines = 0;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) paths.add(header[2].replace(/^"|"$/g, ""));
    else if (line.startsWith("+") && !line.startsWith("+++")) addedLines += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletedLines += 1;
  }
  return { changedPaths: [...paths].slice(0, 500), addedLines, deletedLines };
}

export function buildReviewPlan(
  pr: ReviewPlanInput,
  diff: string,
  patchId: string | null,
): Record<string, unknown> {
  const { changedPaths, addedLines, deletedLines } = diffStats(diff);
  const lenses = pickLenses(changedPaths);
  const parallelLenses = lenses.length > 0 && (
    addedLines + deletedLines >= LENS_MIN_CHANGED_LINES
    || changedPaths.length >= LENS_MIN_FILES
    || Buffer.byteLength(diff, "utf8") >= LENS_MIN_DIFF_BYTES
  );
  const prior = latestSignedVerdict(reviewEntries(pr as never), { verify: null });
  // Same patch-id on a different head: a merge-only push. The workflow
  // skips the agent and the publisher re-issues the verdict check.
  const carryOver = Boolean(
    patchId && prior?.patchId && prior.patchId === patchId
    && prior.head !== pr.headRefOid,
  );
  const plan: Record<string, unknown> = {
    head: pr.headRefOid,
    base: pr.baseRefOid,
    patchId,
    changedPaths,
    changedFileCount: changedPaths.length,
    addedLines,
    deletedLines,
    diffBytes: Buffer.byteLength(diff, "utf8"),
    lenses,
    parallelLenses,
    // Hint only: this job holds no signing key, so `priorReview` is the
    // newest reviewer-authored marker, unverified. Authority stays with the
    // picker/publisher/merge gate, which verify the signature.
    priorReview: prior ? {
      head: prior.head,
      patchId: prior.patchId,
      verdict: prior.verdict,
      body: prior.body.slice(0, MAX_PRIOR_BODY),
    } : null,
    // Structured ids the next review answers one by one instead of
    // re-deriving them from the prior body.
    priorLedger: prior ? extractFindingsLedger(prior.body) : [],
    // A real new head after a signed verdict is a verification pass: answer
    // the ledger and judge new blockers against the delta only.
    verificationMode: Boolean(prior && prior.head !== pr.headRefOid && !carryOver),
    checks: (pr.statusCheckRollup ?? []).slice(0, 50).map((check) => ({
      name: check.name ?? check.context ?? "check",
      conclusion: (check.conclusion ?? check.state ?? null)?.toLowerCase() ?? null,
    })),
    carryOver,
  };
  while (JSON.stringify(plan).length > MAX_PLAN_BYTES && prior) {
    const body = (plan.priorReview as { body: string }).body;
    if (body.length <= 500) break;
    (plan.priorReview as { body: string }).body = body.slice(0, Math.floor(body.length / 2));
  }
  return plan;
}

function main(): number {
  const [prFile, diffFile, outFile] = process.argv.slice(2);
  if (!prFile || !diffFile || !outFile) {
    throw new Error("Usage: review-plan.ts <pr.json> <diff.patch> <review-plan.json>");
  }
  const pr = JSON.parse(readFileSync(prFile, "utf8")) as ReviewPlanInput;
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const patchId = repo ? currentPatchId(repo, pr.number) : null;
  const plan = buildReviewPlan(pr, readFileSync(diffFile, "utf8"), patchId);
  writeFileSync(outFile, `${JSON.stringify(plan, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
