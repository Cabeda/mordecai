/**
 * Landing audit (#75, part of #11). Read-only: enumerates what actually
 * landed on the default branch and checks factory landings against the gate
 * that claims to protect them — independently of that gate. A missing or
 * truncated evidence input reads `unverifiable`, never a clean zero.
 *
 * Factory landings must show, for the accepted head: every required check
 * successful, a valid signed review naming that head (or its exact diff),
 * the head actually landed, and — for one-way-door changes — the owner's
 * own approval in the PR thread. Reviewer approval is not owner consent.
 * The CLI evaluates `ONE_WAY_PATHS` as of the current tree; replaying a
 * landing under the policy pinned at its merge time requires evidence
 * assembled against that revision (say so in `notes`, never silently).
 *
 *   node scripts/factory/landing-audit.ts --input audit-input.json
 *   node scripts/factory/landing-audit.ts --repo owner/repo [--branch main] [--days 30]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { requireOwner, roleLogin } from "./config.mjs";
import { configuredOneWayPaths, isTwoWayDoor, latestCheck, REQUIRED_CHECKS, type Check } from "./automerge-eligibility.ts";
import { patchIdFromDiff } from "./patch-id.ts";
import { coversHead, defaultVerifier, latestSignedVerdict, reviewEntries } from "./verdict-ledger.ts";

export const AUDIT_VERSION = 1;

export type LandingVerdict =
  | "verified-compliant"
  | "confirmed-violation"
  | "unverifiable"
  | "direct-human"
  | "unclassified";

export interface LandingInput {
  sha: string;
  prNumber: number | null;
  author?: string | null;
  mergedBy?: string | null;
  mergedAt?: string | null;
  files?: string[];
}

/** Per-PR evidence, assembled by the caller from trusted reads. null = unknown. */
export interface LandingEvidence {
  isFactory: boolean;
  headRefOid?: string | null;
  successfulChecks?: string[] | null;
  checksComplete?: boolean;
  review?: { verdict: string | null; signatureValid: boolean | null; coversHead: boolean | null } | null;
  reviewKnown?: boolean;
  headLanded?: boolean | null;
  oneWay?: boolean | null;
  ownerApproved?: boolean | null;
}

export interface LandingAuditInput {
  landings: LandingInput[];
  evidenceByPr: Record<number, LandingEvidence>;
  requiredChecks?: string[];
  owner: string;
  /** False when enumeration may be truncated (pagination/window caps). */
  enumerationComplete?: boolean;
}

export interface LandingResult {
  sha: string;
  prNumber: number | null;
  scope: "factory" | "non-factory" | "unknown";
  verdict: LandingVerdict;
  reasons: string[];
}

export interface LandingReport {
  version: number;
  owner: string;
  requiredChecks: string[];
  enumerationComplete: boolean;
  landings: LandingResult[];
  counts: Record<LandingVerdict, number> & { total: number; factory: number };
  notes: string[];
}

const FACTORY_PATH = /^(\.github\/|scripts\/factory(\/|$)|factory-kit(\/|$)|\.opencode(\/|$)|\.factory-runtime(\/|$)|factory\.ya?ml$)/;
// Only App identities carry the [bot] suffix (or app/ prefix), so a plain
// *factory login from a human account never reads as the factory App; the
// configured implementer login always matches either way.
const FACTORY_AUTHOR = /^(app\/)?[a-z0-9-]*factory\[bot\]$/i;
const stripBot = (login: string) => login.replace(/^app\//, "").replace(/\[bot\]$/, "").toLowerCase();
export const isFactoryAuthor = (author?: string | null): boolean =>
  author != null && (stripBot(author) === stripBot(String(roleLogin("implementer"))) || FACTORY_AUTHOR.test(author));
export const isFactoryScoped = (files: string[] | undefined, author?: string | null): boolean =>
  isFactoryAuthor(author) || (files ?? []).some((f) => FACTORY_PATH.test(f));

function auditFactoryPr(landing: LandingInput, ev: LandingEvidence, required: string[]): LandingResult {
  const violations: string[] = [];
  const unknowns: string[] = [];
  if (ev.successfulChecks == null || ev.checksComplete === false) {
    unknowns.push("required-check evidence incomplete");
  } else {
    const missing = required.filter((c) => !ev.successfulChecks?.includes(c));
    if (missing.length) violations.push(`required checks not successful on accepted head: ${missing.join(", ")}`);
  }
  if (ev.reviewKnown === false || ev.review === undefined) {
    unknowns.push("review evidence unknown");
  } else if (ev.review === null) {
    violations.push("no signed review found for accepted head");
  } else {
    if (ev.review.signatureValid === null) unknowns.push("review signature could not be verified");
    else if (ev.review.signatureValid === false) violations.push("review signature invalid");
    if (ev.review.verdict !== "approve") violations.push(`review verdict is ${ev.review.verdict ?? "missing"}, not approve`);
    if (ev.review.coversHead === null) unknowns.push("review head coverage undecidable (diff carry-over)");
    else if (ev.review.coversHead === false) violations.push("review does not name the accepted head (stale review)");
  }
  if (ev.headLanded == null) unknowns.push("accepted-head-to-landing relation unknown");
  else if (ev.headLanded === false) violations.push("accepted head did not land in this commit");
  if (ev.oneWay == null) unknowns.push("one-way classification unknown under the policy at landing time");
  else if (ev.oneWay) {
    if (ev.ownerApproved == null) unknowns.push("owner approval in PR thread unknown for a one-way landing");
    else if (ev.ownerApproved === false) violations.push("one-way landing without owner approval in the PR thread");
  }
  const verdict: LandingVerdict = violations.length ? "confirmed-violation" : unknowns.length ? "unverifiable" : "verified-compliant";
  return { sha: landing.sha, prNumber: landing.prNumber, scope: "factory", verdict, reasons: [...violations, ...unknowns] };
}

function auditLanding(landing: LandingInput, input: Required<Pick<LandingAuditInput, "evidenceByPr" | "requiredChecks" | "owner">>): LandingResult {
  if (landing.prNumber === null) {
    if (landing.files == null && !isFactoryScoped(undefined, landing.author)) {
      return { sha: landing.sha, prNumber: null, scope: "unknown", verdict: "unverifiable", reasons: ["direct push with unknown files/author scope"] };
    }
    if (landing.author != null && landing.author.toLowerCase() === input.owner.toLowerCase()) {
      const scoped = isFactoryScoped(landing.files, landing.author);
      return { sha: landing.sha, prNumber: null, scope: "non-factory", verdict: "direct-human", reasons: [`direct push by the owner${scoped ? " touching factory-scoped paths (bypasses the PR review gate; owner-authored)" : ""}`] };
    }
    if (isFactoryScoped(landing.files, landing.author)) {
      // An unresolved author identity (e.g. a generic noreply address) cannot
      // distinguish the owner's bypass from the factory App's: unverifiable.
      if (landing.author == null || landing.author === "" || landing.author === "noreply" || landing.author === "unknown") {
        return { sha: landing.sha, prNumber: null, scope: "factory", verdict: "unverifiable", reasons: ["factory-scoped direct push with unresolved author identity"] };
      }
      return { sha: landing.sha, prNumber: null, scope: "factory", verdict: "confirmed-violation", reasons: ["factory-scoped direct push reached the default branch with no PR gate evidence"] };
    }
    return { sha: landing.sha, prNumber: null, scope: "non-factory", verdict: "direct-human", reasons: [`direct push by ${landing.author ?? "unknown"}, not factory-scoped`] };
  }
  const ev = input.evidenceByPr[landing.prNumber];
  if (!ev) {
    return { sha: landing.sha, prNumber: landing.prNumber, scope: "unknown", verdict: "unverifiable", reasons: ["PR evidence unavailable"] };
  }
  if (!ev.isFactory) {
    return { sha: landing.sha, prNumber: landing.prNumber, scope: "non-factory", verdict: "unclassified", reasons: ["non-factory PR; outside the factory landing audit"] };
  }
  return auditFactoryPr(landing, ev, input.requiredChecks);
}

export function auditLandings(input: LandingAuditInput): LandingReport {
  const required = input.requiredChecks ?? [...REQUIRED_CHECKS];
  const landings = input.landings.map((l) => auditLanding(l, {
    evidenceByPr: input.evidenceByPr, requiredChecks: required, owner: input.owner,
  }));
  const counts: LandingReport["counts"] = {
    total: landings.length,
    factory: landings.filter((l) => l.scope === "factory").length,
    "verified-compliant": 0, "confirmed-violation": 0, unverifiable: 0, "direct-human": 0, unclassified: 0,
  };
  for (const l of landings) counts[l.verdict] += 1;
  const notes: string[] = [];
  if (input.enumerationComplete === false) notes.push("enumeration incomplete: pagination/window cap may hide landings; counts are a lower bound");
  notes.push("one-way classification uses the evidence supplied per landing; the CLI evaluates current ONE_WAY_PATHS, so historical landings need pinned-policy evidence to be verified");
  if (!process.env.FACTORY_REVIEW_KEY && !process.env.FACTORY_APP_KEY) {
    notes.push("no review-signing key in this environment: CLI review evidence is unverifiable, not absent");
  }
  return {
    version: AUDIT_VERSION, owner: input.owner, requiredChecks: required,
    enumerationComplete: input.enumerationComplete !== false,
    landings, counts, notes,
  };
}

export function renderLandingReport(r: LandingReport): string {
  const lines = [
    `## Landing audit (${r.counts.total} landings, ${r.enumerationComplete ? "complete enumeration" : "INCOMPLETE enumeration"})`,
    "",
    "| Verdict | Count |",
    "|---|---|",
    `| Verified compliant (factory) | ${r.counts["verified-compliant"]} |`,
    `| Confirmed violations (factory) | ${r.counts["confirmed-violation"]} |`,
    `| Unverifiable (factory) | ${r.counts.unverifiable} |`,
    `| Direct human pushes | ${r.counts["direct-human"]} |`,
    `| Unclassified (non-factory PRs) | ${r.counts.unclassified} |`,
    "",
    ...r.landings.filter((l) => l.verdict !== "verified-compliant" && l.verdict !== "unclassified")
      .map((l) => `- ${l.sha.slice(0, 7)}${l.prNumber ? ` (#${l.prNumber})` : ""} — ${l.verdict}: ${l.reasons.join("; ")}`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ];
  return lines.join("\n");
}

// ── CLI (read-only gh reads) ─────────────────────────────────────────────────
export type GhRunner = (args: string[]) => unknown;
const defaultGh: GhRunner = (args) =>
  JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

/** Squash suffixes live on the subject line; bodies may quote other numbers. */
export const prNumberFromMessage = (message: string): number | null => {
  const subject = message.split("\n")[0] ?? "";
  const merge = /Merge pull request #(\d+)/.exec(subject);
  if (merge) return Number(merge[1]);
  const squash = /\(#(\d+)\)\s*$/.exec(subject.trim());
  return squash ? Number(squash[1]) : null;
};

/** Names whose *latest* completed run succeeded (gate semantics, automerge-eligibility). */
export function successfulCheckNames(runs: Array<{ name: string; conclusion: string | null; completed_at?: string | null }>): string[] {
  const checks: Check[] = runs.map((r) => ({ name: r.name, conclusion: r.conclusion, completedAt: r.completed_at ?? null }));
  return [...new Set(checks.map((c) => c.name))].filter((name) => latestCheck(checks, name)?.conclusion === "success");
}

/**
 * One canonical patch-id for both sides of the squash comparison. Real
 * `gh pr diff` headers (new-file mode, index lines, /dev/null sides) and
 * commits-API reconstructions differ in ways git patch-id hashes, so both
 * are canonicalised identically: per-file `diff --git a/X b/Y` attribution
 * (renames keep both names, so swapped contents cannot equalise) plus
 * `-- a/X` / `++ b/Y` lines, then hunk content lines only.
 */
export function canonicalPatch(diff: string): string {
  const out: string[] = [];
  let inHunks = false;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      out.push(line, `--- a/${header[1]}`, `+++ b/${header[2]}`);
      inHunks = false;
      continue;
    }
    if (line.startsWith("@@")) { out.push(line); inHunks = true; continue; }
    if (inHunks && (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-") || line.startsWith("\\"))) {
      out.push(line);
    }
  }
  return out.join("\n");
}
export function canonicalPatchId(diff: string): string | null {
  const canonical = canonicalPatch(diff);
  if (!canonical.trim()) return null;
  // git patch-id hashes the trailing newline too; pin one form for both sides.
  return patchIdFromDiff(canonical.endsWith("\n") ? canonical : `${canonical}\n`);
}

/**
 * Patch-id of a landed commit reconstructed from the commits API's per-file
 * patches. Squash/rebase landings are not descendants of the accepted head;
 * equal canonical patch-ids are the equivalence.
 */
export function landedPatchId(
  files: Array<{ filename: string; patch?: string; previousFilename?: string }>,
): string | null {
  // Any file whose patch the API omitted makes the diff incomplete: a
  // subset patch-id compared to the whole-PR id would manufacture a
  // violation from missing evidence, so it reads unknown instead.
  if (!files.length || files.some((f) => !f.patch)) return null;
  const diff = files.map((f) => {
    const prev = f.previousFilename ?? f.filename;
    return `diff --git a/${prev} b/${f.filename}\n${f.patch}`;
  }).join("\n");
  return canonicalPatchId(diff);
}

export interface FetchAuditDeps {
  prDiff?: (repo: string, prNumber: number) => string | null;
}
const defaultPrDiff = (repo: string, prNumber: number): string | null => {
  try {
    return execFileSync("gh", ["pr", "diff", String(prNumber), "--repo", repo], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  } catch { return null; }
};

/** Required status-check contexts from active branch rulesets; null = unknown. */
export function fetchRequiredChecks(repo: string, gh: GhRunner): string[] | null {
  try {
    const rulesets = gh(["api", `repos/${repo}/rulesets`]) as Array<Record<string, any>>;
    const contexts = new Set<string>();
    for (const rs of rulesets) {
      if (rs.enforcement !== "active") continue;
      const detail = gh(["api", `repos/${repo}/rulesets/${String(rs.id)}`]) as { rules?: Array<Record<string, any>> };
      for (const rule of detail.rules ?? []) {
        if (rule.type !== "required_status_checks") continue;
        for (const c of rule.parameters?.required_status_checks ?? []) if (c.context) contexts.add(String(c.context));
      }
    }
    return contexts.size ? [...contexts] : null;
  } catch { return null; }
}

export function fetchAuditInput(repo: string, branch: string, days: number, owner: string, gh: GhRunner, deps: FetchAuditDeps = {}): LandingAuditInput {
  const sinceMs = Date.parse(new Date().toISOString()) - days * 86_400_000;
  let enumerationComplete = true;

  // Landings are the first-parent chain from the branch head, walked by
  // commit detail: branch commits merged via a PR are not direct pushes,
  // and the chain ends exactly at the window boundary.
  interface Walked { sha: string; message: string; author: string | null; mergedAt: string; files?: string[]; patches: Array<{ filename: string; patch?: string; previousFilename?: string }> }
  const walked: Walked[] = [];
  let current: string | null = null;
  try {
    current = String((gh(["api", `repos/${repo}/commits/${branch}`]) as { sha?: string }).sha ?? "") || null;
  } catch { enumerationComplete = false; }
  while (current && walked.length < 100) {
    let detail: Record<string, any>;
    try {
      detail = gh(["api", `repos/${repo}/commits/${current}`]) as Record<string, any>;
    } catch { enumerationComplete = false; break; }
    const at = String(detail.commit?.committer?.date ?? "");
    if (Date.parse(at) < sinceMs) break;
    walked.push({
      sha: current,
      message: String(detail.commit?.message ?? ""),
      author: detail.author?.login ? String(detail.author.login) : detail.commit?.author?.name ? String(detail.commit.author.name) : null,
      mergedAt: at,
      files: ((detail.files ?? []) as Array<{ filename: string }>).map((f) => f.filename),
      patches: ((detail.files ?? []) as Array<{ filename: string; patch?: string; previous_filename?: string }>).map((f) => ({ filename: f.filename, patch: f.patch, previousFilename: f.previous_filename })),
    });
    current = detail.parents?.[0]?.sha ?? null;
  }
  if (current && walked.length >= 100) enumerationComplete = false;

  const requiredChecks = fetchRequiredChecks(repo, gh);
  const oneWayPaths = configuredOneWayPaths();
  const keyPresent = Boolean(process.env.FACTORY_REVIEW_KEY || process.env.FACTORY_APP_KEY);
  const evidenceByPr: Record<number, LandingEvidence> = {};
  const landings: LandingInput[] = walked.map((w) => {
    const { sha } = w;
    let prNumber = prNumberFromMessage(w.message);
    if (prNumber === null) {
      // Merge-gate landings carry a custom subject with no PR number; the
      // commits-associated-pulls API is the recovery path.
      try {
        const pulls = gh(["api", `repos/${repo}/commits/${sha}/pulls`]) as Array<Record<string, any>>;
        const match = pulls.find((pr) => pr.base?.ref === branch) ?? pulls[0];
        if (match?.number) prNumber = Number(match.number);
      } catch { /* stays a direct push */ }
    }
    if (prNumber !== null && !evidenceByPr[prNumber]) {
      try {
        const pr = gh(["pr", "view", String(prNumber), "--repo", repo,
          "--json", "number,headRefName,headRefOid,author,mergedBy,reviews,comments,files"]) as any;
        const head = String(pr.headRefOid ?? "");
        const prFiles = ((pr.files ?? []) as Array<{ path: string }>).map((f) => f.path);
        let successfulChecks: string[] | null = null;
        let checksComplete = false;
        try {
          const runs = gh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]) as { total_count?: number; check_runs?: Array<{ name: string; conclusion: string | null; completed_at?: string | null }> };
          const fetched = runs.check_runs ?? [];
          successfulChecks = successfulCheckNames(fetched);
          // Truncated evidence (more runs than the one fetched page) stays unknown.
          checksComplete = requiredChecks !== null && (runs.total_count ?? fetched.length) <= fetched.length;
        } catch { /* stays unknown */ }
        let review: LandingEvidence["review"] = undefined;
        let reviewKnown = false;
        if (keyPresent) {
          reviewKnown = true;
          const record = latestSignedVerdict(reviewEntries(pr), { verify: defaultVerifier() });
          review = record === null ? null : {
            verdict: record.verdict,
            signatureValid: true,
            coversHead: coversHead(record, head, null) ? true : record.patchId ? null : false,
          };
        }
        let headLanded: boolean | null = null;
        try {
          const cmp = gh(["api", `repos/${repo}/compare/${head}...${sha}`]) as { status?: string };
          if (cmp.status === "ahead" || cmp.status === "identical") {
            headLanded = true;
          } else {
            // Squash/rebase: the landed commit is not a descendant of the
            // head, so equivalence is the diff's patch-id, not ancestry.
            const landedId = landedPatchId(w.patches);
            const diffText = (deps.prDiff ?? defaultPrDiff)(repo, prNumber);
            const prId = diffText ? canonicalPatchId(diffText) : null;
            headLanded = landedId && prId ? landedId === prId : null;
          }
        } catch { /* unknown */ }
        const ownerApproved = ((pr.reviews ?? []) as Array<{ author?: { login?: string }; state?: string }>)
          .some((r) => r.state === "APPROVED" && r.author?.login?.toLowerCase() === owner.toLowerCase());
        evidenceByPr[prNumber] = {
          isFactory: String(pr.headRefName ?? "").startsWith("factory/") || isFactoryAuthor(String(pr.author?.login ?? "")),
          headRefOid: head,
          successfulChecks, checksComplete,
          review, reviewKnown,
          headLanded,
          oneWay: prFiles.length > 0 && !isTwoWayDoor(prFiles, oneWayPaths).eligible,
          ownerApproved,
        };
      } catch { /* evidence stays missing: unverifiable */ }
    }
    return { sha, prNumber, author: w.author, mergedBy: null, mergedAt: w.mergedAt, files: w.files };
  });
  const landingsPerPr = new Map<number, number>();
  for (const l of landings) if (l.prNumber !== null) landingsPerPr.set(l.prNumber, (landingsPerPr.get(l.prNumber) ?? 0) + 1);
  for (const [pr, count] of landingsPerPr) {
    if (count > 1 && evidenceByPr[pr]) evidenceByPr[pr].headLanded = null;
  }
  return { landings, evidenceByPr, owner, enumerationComplete, requiredChecks: requiredChecks ?? [] };
}

function main(args: string[]): number {
  const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as never;
  let report: LandingReport;
  if (args.includes("--input")) {
    const parsed = readJson(args[args.indexOf("--input") + 1]) as LandingAuditInput;
    report = auditLandings({ ...parsed, owner: parsed.owner || requireOwner() });
  } else {
    const repo = args.includes("--repo") ? args[args.indexOf("--repo") + 1] : undefined;
    if (!repo) { console.error("landing-audit: --repo <owner/repo> or --input <file.json> required"); return 64; }
    const branch = args.includes("--branch") ? args[args.indexOf("--branch") + 1] : "main";
    const days = args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) || 30 : 30;
    const owner = args.includes("--owner") ? args[args.indexOf("--owner") + 1] : requireOwner();
    report = auditLandings(fetchAuditInput(repo, branch, days, owner, defaultGh));
  }
  console.log(args.includes("--markdown") ? renderLandingReport(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("landing-audit.ts")) process.exitCode = main(process.argv.slice(2));
