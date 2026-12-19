/**
 * Shared pieces of the daily publisher (`file-issue.mjs`, `digest.mjs`).
 *
 * Trust model: findings, the digest and any artifact the discovery job
 * produced are untrusted. Every piece of text is sanitized by
 * `scripts/factory/expert-result.mjs` before it is rendered, the only hidden
 * markers in a body are ones this module writes, and a marker only counts when
 * the issue that carries it was authored by the configured orchestrator login.
 * GitHub is reached through `gh api` with argument arrays and `--input` files;
 * untrusted text is never part of an argument.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, resolveRole } from "../factory/config.mjs";
import { parseExpertResults, sanitizeLine, sanitizeText } from "../factory/expert-result.mjs";
import { PUBLISH_RUNTIME_MODE } from "../factory/release-defaults.mjs";

// The labels live in labels.mjs so `mordecai explain` can name them without
// loading the publisher.
import { DIGEST_LABEL, EXPLORED_LABEL } from "./labels.mjs";
export { DIGEST_LABEL, EXPLORED_LABEL };
export const PUBLISH_MODES = Object.freeze(["preview", "digest", "issue"]);
export const DEFAULT_MAX_ISSUES = 5;
export const DEDUPE_WINDOW_DAYS = 30;
export const BODY_LIMIT = 60000;
export const DEFAULT_FINDINGS_PATH = ".factory-daily/findings.json";
export const DEFAULT_REPORT_PATH = ".factory-daily/publish-report.json";
const MAX_PAGES = 10;

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const COST_RANK = { S: 0, M: 1, L: 2 };
const CONFIDENCE_RANK = { high: 0, medium: 1, low: 2 };

// ---------------------------------------------------------------------------
// Arguments and environment
// ---------------------------------------------------------------------------

/** @returns {{ publish?: string, findings?: string, report?: string, date?: string, repo?: string, rest: string[] }} */
export function parseArgs(argv) {
  const out = { rest: [] };
  const known = new Map([["--publish", "publish"], ["--findings", "findings"], ["--report", "report"], ["--date", "date"], ["--repo", "repo"]]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (!known.has(name)) { out.rest.push(arg); continue; }
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") throw new Error(`${name} needs a value`);
    out[known.get(name)] = value;
  }
  return out;
}

/**
 * Flag > FACTORY_DAILY_PUBLISH > modules.scheduledReview.publish in config > digest. The flag and the variable use the
 * workflows' words (preview, digest, issue); the configuration's `summary`, `digest`, `issues` and `webhook` map to them.
 */
export function resolvePublishMode(flag, env, config) {
  const configured = config?.modules?.scheduledReview?.publish;
  const mode = flag ?? (env.FACTORY_DAILY_PUBLISH?.trim() || undefined) ?? (configured === undefined ? undefined : PUBLISH_RUNTIME_MODE[configured] ?? configured) ?? "digest";
  if (!PUBLISH_MODES.includes(mode)) throw new Error(`Invalid --publish ${JSON.stringify(mode)} (want ${PUBLISH_MODES.join(", ")})`);
  return mode;
}

export function tryLoadConfig(env) {
  try { return loadConfig(undefined, env); } catch { return undefined; }
}

export function resolveMaxIssues(env) {
  const raw = env.FACTORY_DAILY_MAX_ISSUES;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_MAX_ISSUES;
  if (!/^\d{1,3}$/.test(String(raw).trim())) throw new Error(`Invalid FACTORY_DAILY_MAX_ISSUES: expected an integer 0-999, got ${JSON.stringify(raw)}`);
  return Number(String(raw).trim());
}

export function resolveDate(flag, env, now = new Date()) {
  const date = flag ?? (env.FACTORY_DAILY_DATE?.trim() || undefined) ?? now.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error(`Invalid date ${JSON.stringify(date)} (want YYYY-MM-DD)`);
  return date;
}

export function resolveRepo(flag, env) {
  const repo = flag ?? env.GITHUB_REPOSITORY;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("Missing or invalid repository: set GITHUB_REPOSITORY or pass --repo owner/name");
  return repo;
}

/** The identity whose markers and issues the publisher trusts. */
export function trustedLogin(config) {
  if (!config) throw new Error("Cannot resolve the orchestrator identity: factory config not found");
  return resolveRole(config, "orchestrator").login;
}

/**
 * Promotion is delivery's job. The publisher only consults the existing
 * decision when the delivery module accepts untriaged work automatically.
 */
export function promotionConfigured(config) {
  const { delivery, triage } = config?.modules ?? {};
  return delivery?.enabled === true && triage?.enabled === true && triage.mode === "handle";
}

/** `canPromote` from scripts/factory/promotion.ts, or a function that never promotes. */
export async function loadPromotionDecision(config) {
  if (!promotionConfigured(config)) return () => false;
  try {
    const module = await import("../factory/promotion.ts");
    return typeof module.canPromote === "function" ? module.canPromote : () => false;
  } catch {
    return () => false;
  }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export function readStdin(limit = 4 * 1024 * 1024) {
  let text;
  try { text = readFileSync(0, "utf8"); } catch (error) {
    if (error?.code === "EAGAIN" || error?.code === "EOF") return "";
    throw error;
  }
  if (text.length > limit) throw new Error(`stdin is larger than ${limit} bytes`);
  return text;
}

/** Parse findings.json text into validated results plus the invalid ones. */
export function loadResults(text, env = {}) {
  let payload;
  try { payload = JSON.parse(text); } catch (error) {
    return { results: [], invalid: [{ expert: "findings.json", errors: [`$: not valid JSON (${sanitizeLine(error instanceof Error ? error.message : String(error), 120)})`] }] };
  }
  const head = env.FACTORY_DAILY_HEAD || env.GITHUB_SHA || "unknown";
  return parseExpertResults(payload, { head: /^[A-Za-z0-9._/-]{1,200}$/.test(head) ? head : "unknown" });
}

export function readTextIfPresent(path) {
  try { return readFileSync(path, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Selection policy
// ---------------------------------------------------------------------------

const hasDetail = (finding, label) => (finding.details ?? []).filter((d) => d.label === label).length;

/** Role-specific evidence bar (daily-review SKILL.md). Returns a reason or undefined. */
export function roleRequirement(expert, finding) {
  switch (expert) {
    case "ux": case "qa": case "security":
      return finding.repro?.length ? undefined : `${expert} findings need a repro step`;
    case "tester":
      return finding.repro?.length && finding.acceptance?.length ? undefined : "tester findings need the failure sequence and the test that should kill it";
    case "devops":
      return finding.evidence.some((e) => e.path && e.line) ? undefined : "devops findings need file:line evidence";
    case "sre":
      return hasDetail(finding, "Measurement") >= 1 ? undefined : "sre findings need a measurement";
    case "product":
      return hasDetail(finding, "Research") >= 2 && hasDetail(finding, "Prototype") >= 1 ? undefined : "product findings need two research entries and one prototype";
    default:
      return undefined;
  }
}

/** Why a finding is not filed as an issue, or undefined when it qualifies. */
export function ineligibleReason(expert, finding) {
  if (finding.severity === "low" || finding.severity === "info") return "severity below the filing bar (digest only)";
  if (finding.confidence === "low") return "low confidence";
  if (finding.cost === "L" && finding.severity !== "critical") return "cost L is not filed unless critical";
  return roleRequirement(expert, finding);
}

export function compareFindings(a, b) {
  return (SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity]) ||
    ((COST_RANK[a.finding.cost] ?? 1) - (COST_RANK[b.finding.cost] ?? 1)) ||
    ((CONFIDENCE_RANK[a.finding.confidence] ?? 1) - (CONFIDENCE_RANK[b.finding.confidence] ?? 1));
}

/** Flatten completed results, de-duplicating fingerprints within the run. */
export function collectFindings(results) {
  const seen = new Set();
  const items = [];
  const repeated = [];
  for (const result of results) {
    if (result.status !== "completed") continue;
    for (const finding of result.findings) {
      if (seen.has(finding.fingerprint)) { repeated.push({ expert: result.expert, finding }); continue; }
      seen.add(finding.fingerprint);
      items.push({ expert: result.expert, finding });
    }
  }
  return { items, repeated };
}

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

export const fingerprintHash = (fingerprint) => createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);
export const findingMarker = (fingerprint) => `<!-- factory:daily-finding:${fingerprintHash(fingerprint)} -->`;
export const digestMarker = (date) => `<!-- factory:daily-digest:${date} -->`;
export const digestTitle = (date) => `Mordecai daily review ${date}`;

/** Marker hashes found in an issue body (callers check authorship first). */
export function findingMarkersIn(body) {
  return [...String(body ?? "").matchAll(/<!-- factory:daily-finding:([0-9a-f]{32}) -->/g)].map((m) => m[1]);
}

export const hasDigestMarker = (body, date) => String(body ?? "").includes(digestMarker(date));

export const isTrusted = (issue, login) =>
  !issue.pull_request && typeof issue.user?.login === "string" && issue.user.login.toLowerCase() === login.toLowerCase();

// ---------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------

/**
 * A `gh` client over spawnSync with argument arrays (no shell). `api` reads
 * JSON; `send` writes a JSON body from a temp file via `--input`.
 */
export function createGh({ env = process.env, spawn = spawnSync } = {}) {
  const run = (args) => {
    const result = spawn("gh", args, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) {
      const detail = sanitizeLine(`${result.stderr || ""} ${result.error?.message || ""}`, 300);
      throw new Error(`gh ${args.slice(0, 3).join(" ")} failed${detail ? `: ${detail}` : ""}`);
    }
    return result.stdout ?? "";
  };
  return {
    api(path) {
      const out = run(["api", path]);
      return out.trim() ? JSON.parse(out) : null;
    },
    send(method, path, body) {
      const dir = mkdtempSync(join(tmpdir(), "mordecai-daily-"));
      try {
        const file = join(dir, "body.json");
        writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
        const out = run(["api", "--method", method, path, "--input", file]);
        return out.trim() ? JSON.parse(out) : null;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function listIssues(gh, repo, query) {
  const issues = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = gh.api(`repos/${repo}/issues?${query}&per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("Unexpected GitHub issues response");
    issues.push(...batch);
    if (batch.length < 100) break;
  }
  return issues;
}

/**
 * Fingerprint hashes already covered by an issue the trusted identity wrote:
 * open at any age, or closed within the dedupe window.
 */
export function existingFingerprints(gh, repo, login, now = new Date()) {
  const cutoff = new Date(now.getTime() - DEDUPE_WINDOW_DAYS * 86_400_000);
  const since = cutoff.toISOString().replace(/\.\d{3}Z$/, "Z");
  const hashes = new Map();
  const note = (issue) => {
    if (!isTrusted(issue, login)) return;
    for (const hash of findingMarkersIn(issue.body)) if (!hashes.has(hash)) hashes.set(hash, issue.number);
  };
  for (const issue of listIssues(gh, repo, `state=open&labels=${EXPLORED_LABEL}`)) note(issue);
  for (const issue of listIssues(gh, repo, `state=closed&labels=${EXPLORED_LABEL}&since=${since}`)) {
    if (issue.closed_at && Date.parse(issue.closed_at) >= cutoff.getTime()) note(issue);
  }
  return hashes;
}

/** Today's digest issue written by the trusted identity, if any. */
export function findDigestIssue(gh, repo, login, date) {
  const issues = listIssues(gh, repo, `state=all&labels=${DIGEST_LABEL}&since=${date}T00:00:00Z`);
  return issues.find((issue) => isTrusted(issue, login) && hasDigestMarker(issue.body, date));
}

// ---------------------------------------------------------------------------
// Rendering (every model-derived string is already sanitized by validation)
// ---------------------------------------------------------------------------

export function inlineCode(text) {
  const runs = String(text).match(/`+/g) ?? [];
  const ticks = "`".repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  return `${ticks}${String(text).replace(/\n/g, " ")}${ticks}`;
}

export function fence(text, info = "") {
  const runs = String(text).match(/`{3,}/g) ?? [];
  const ticks = "`".repeat(Math.max(2, ...runs.map((r) => r.length)) + 1);
  return `${ticks}${info}\n${text}\n${ticks}`;
}

const bullets = (items) => items.map((item) => `- ${item}`).join("\n");

export function renderEvidence(entry) {
  if (entry.path) {
    const where = inlineCode(entry.line ? `${entry.path}:${entry.line}` : entry.path);
    return entry.quote ? `${where}\n${fence(entry.quote)}` : where;
  }
  return entry.output ? `${inlineCode(entry.command)}\n${fence(entry.output)}` : inlineCode(entry.command);
}

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const issueTitle = (expert, finding) => sanitizeLine(`[${titleCase(expert)}] ${finding.title}`, 200);

export function renderFindingBody(expert, finding, { promotable = false } = {}) {
  const parts = [];
  if (finding.summary) parts.push(finding.summary);
  const meta = [`Expert: ${inlineCode(expert)}`, `Severity: ${finding.severity}`];
  if (finding.confidence) meta.push(`Confidence: ${finding.confidence}`);
  if (finding.cost) meta.push(`Cost: ${finding.cost}`);
  parts.push(meta.join(" · "));
  for (const detail of finding.details ?? []) parts.push(`**${detail.label}.** ${detail.text}`);
  parts.push(`### Evidence\n\n${finding.evidence.map((e) => `- ${renderEvidence(e).replace(/\n/g, "\n  ")}`).join("\n")}`);
  if (finding.repro?.length) parts.push(`### Reproduction\n\n${finding.repro.map((r, i) => `${i + 1}. ${r}`).join("\n")}`);
  if (finding.acceptance?.length) parts.push(`### Acceptance criteria\n\n${bullets(finding.acceptance)}`);
  if (finding.autonomy) {
    const a = finding.autonomy;
    const lines = [`Door: ${a.door}`];
    if (a.rollback) lines.push(`Rollback: ${a.rollback}`);
    if (a.effects) lines.push(`Effects: ${a.effects}`);
    if (a.decisions?.length) lines.push(`Decisions needed: ${a.decisions.join("; ")}`);
    parts.push(`### Reversibility\n\n${bullets(lines)}`);
  }
  if (promotable) parts.push("Promotion check: this finding meets the evidence bar in `scripts/factory/promotion.ts`. The delivery module decides whether to queue it; the daily publisher applies no queue label.");
  parts.push(`Fingerprint: ${inlineCode(finding.fingerprint)}`);
  parts.push(findingMarker(finding.fingerprint));
  return parts.join("\n\n");
}

export function renderInvalid(invalid) {
  return invalid.map(({ expert, errors }) =>
    `- expert ${inlineCode(expert)} returned invalid output: ${errors.map((e) => sanitizeLine(e, 200)).join("; ")}`).join("\n");
}

export function renderFindingSummary({ expert, finding }) {
  const head = `- **${finding.severity}** ${finding.title} (${inlineCode(expert)}`;
  const tail = `, ${inlineCode(finding.fingerprint)})`;
  const where = finding.evidence.slice(0, 3).map(renderEvidence).filter((e) => !e.includes("\n")).join(", ");
  return `${head}${tail}${where ? ` — ${where}` : ""}`;
}

/** The digest issue body: orchestrator digest, structured results, publisher notes. */
export function renderDigest({ date, digestMarkdown, results, invalid, report }) {
  const sections = [];
  const clean = sanitizeText(digestMarkdown ?? "", BODY_LIMIT - 12000);
  sections.push(clean || "_The orchestrator produced no digest text._");
  if (results.length) {
    const rows = results.map((r) => `| ${inlineCode(r.expert)} | ${r.source} | ${r.status} | ${r.findings.length} |${r.reason ? ` ${r.reason}` : ""}`);
    sections.push(`## Experts\n\n| Expert | Source | Status | Findings |\n|---|---|---|---|\n${rows.map((row) => row.replace(/\n/g, " ")).join("\n")}`);
    const { items } = collectFindings(results);
    if (items.length) sections.push(`## Findings\n\n${items.sort(compareFindings).map(renderFindingSummary).join("\n")}`);
  }
  if (invalid.length) sections.push(`## Invalid expert output\n\n${renderInvalid(invalid)}\n\nThese results were not published.`);
  if (report) {
    const lines = [];
    if (report.filed?.length) lines.push(`Filed: ${report.filed.map((f) => `#${Number(f.number)}`).join(", ")}`);
    if (report.duplicates?.length) lines.push(`Already covered: ${report.duplicates.length}`);
    if (report.deferred?.length) lines.push(`Deferred:\n${report.deferred.map((d) => `  - ${sanitizeLine(String(d.title ?? ""), 120)} — ${sanitizeLine(String(d.reason ?? ""), 120)}`).join("\n")}`);
    if (report.errors?.length) lines.push(`Publishing errors: ${report.errors.length}`);
    if (lines.length) sections.push(`## Publisher\n\n${bullets(lines)}`);
  }
  const marker = digestMarker(date);
  // The marker is what finds this issue again tomorrow's run; it must survive truncation.
  return `${sections.join("\n\n").slice(0, BODY_LIMIT - marker.length - 2)}\n\n${marker}`;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** Preview output: the job summary when there is one, stdout otherwise. */
export function writePreview(markdown, env = process.env) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  else process.stdout.write(`${markdown}\n`);
}

export function writeReport(path, report) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

/** Read a report written by file-issue.mjs; artifact content is untrusted, so only known fields survive. */
export function readReport(path) {
  const text = readTextIfPresent(path);
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text);
    const list = (v) => (Array.isArray(v) ? v.slice(0, 100) : []);
    return {
      filed: list(raw.filed).map((f) => ({ number: Number(f?.number) || 0 })).filter((f) => f.number > 0),
      duplicates: list(raw.duplicates).map(() => ({})),
      deferred: list(raw.deferred).map((d) => ({ title: String(d?.title ?? ""), reason: String(d?.reason ?? "") })),
      errors: list(raw.errors).map(() => ({})),
    };
  } catch {
    return undefined;
  }
}
