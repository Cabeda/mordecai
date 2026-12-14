import { createHash } from "node:crypto";
import { loginKey } from "./verdict-ledger.ts";

/** Recovery evaluates the category alongside the hold and attempt history. */
export type BlockKind = "technical" | "decision" | "unknown";

export function ownerQuestion(raw: string | null | undefined): { question: string; recommendation: string } | null {
  try {
    if (!raw || raw.length > 5000) return null;
    const data = JSON.parse(raw);
    if (!data || [data.question, data.recommendation].some(value => typeof value !== "string" || !value.trim() || value.length > 2000)) return null;
    return { question: data.question.trim(), recommendation: data.recommendation.trim() };
  } catch { return null; }
}

export function blockKind(status: string | null | undefined, outcome: string | null | undefined, question?: string | null): BlockKind {
  if (outcome?.trim() !== "success" || status?.trim() !== "blocked") return "technical";
  return ownerQuestion(question) ? "decision" : "unknown";
}

export function blockNotice(kind: BlockKind, owner: string, rawQuestion?: string | null, facts?: string): string {
  const marker = `<!-- factory:block:${kind} -->`;
  const context = facts?.trim() ? `\n\nState when this hold was posted: ${facts.trim()}` : "";
  if (kind === "decision") {
    const question = ownerQuestion(rawQuestion);
    return `${marker}\n@${owner} the handoff requests owner input. Review its concrete choice and recommendation, record your answer, then comment /factory resume.${question ? `\n\n**Question:** ${question.question}\n\n**Recommendation:** ${question.recommendation}` : ""}${context}`;
  }
  if (kind === "technical") return `${marker}\n**Technical recovery required.** Inspect the linked run and retained work, fix the execution or validation failure, and revalidate within the existing budget. A technical failure does not establish a missing owner decision. Recovery can reassess after a runtime change or authenticated owner resume.${context}`;
  return `${marker}\n@${owner} this hold has not been classified. Inspect its evidence: technical failures need diagnosis and recovery; an owner decision must state a concrete choice and recommendation. The label alone does not establish a missing decision. Existing hold, budget and owner-resume rules still apply.${context}`;
}

/**
 * An unrelated blocker parks the Change instead of escalating it: the factory
 * files (or reuses) an Issue for the blocker, posts this marker, and holds the
 * Change under `factory:blocked`. The picker skips held Changes, and the
 * decisions sweep auto-resumes the Change when the blocker Issue closes.
 */
export function blockedByMarker(issue: number): string {
  return `<!-- factory:blocked-by:#${issue} -->`;
}

export interface BlockedByReport { body?: string | null; author?: string }

/**
 * The most recent blocker Issue a thread names, or null when it was never
 * parked. With a writer set, only the ledger's own park comments count: the
 * marker is public text, and a stranger could otherwise point a held Change at
 * a closed Issue and have the sweep resume it without the owner.
 */
const normLogin = loginKey;

export function latestBlockedBy(
  reports: Array<BlockedByReport | string | null | undefined>,
  writers?: ReadonlySet<string>,
): number | null {
  let found: number | null = null;
  for (const report of reports) {
    const body = typeof report === "string" || report == null ? report : report.body;
    const author = typeof report === "string" || report == null ? undefined : report.author;
    if (writers && ![...writers].some((w) => normLogin(w) === normLogin(author ?? ""))) continue;
    for (const match of body?.matchAll(/<!-- factory:blocked-by:#(\d+) -->/g) ?? []) {
      found = Number(match[1]);
    }
  }
  return found;
}

interface Report { body: string; author: string; createdAt: string }
/** A report is posted immediately before applying its hold. Ignore unrelated generations. */
export function latestBlockReport(reports: Report[], blockedAt: string, publishers: string[]): Report | undefined {
  const since = Date.parse(blockedAt);
  if (!Number.isFinite(since)) return undefined;
  return reports.filter(report => publishers.some((pub) => normLogin(pub) === normLogin(report.author)) &&
    Date.parse(report.createdAt) >= since - 60_000 &&
    /^<!-- factory:block:(technical|decision|unknown) -->\r?\n/.test(report.body))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
}

export function reportedBlockKind(reports: Report[], blockedAt: string, publishers: string[]): BlockKind {
  return (latestBlockReport(reports, blockedAt, publishers)?.body.match(/^<!-- factory:block:(technical|decision|unknown) -->/)?.[1] as BlockKind | undefined) ?? "unknown";
}

export function runtimePin(value = process.env.FACTORY_RUNTIME_SHA || process.env.RUNTIME_SHA || ""): string {
  return /^[a-f0-9]{40}$/.test(value) ? value : "unknown";
}

export function failureFingerprint(message: string): string {
  // Per-run `-delivery-<runId>` branch suffixes must not make the same failure look new.
  const stable = message.replace(/https?:\/\/\S+/g, "<url>").replace(/-delivery-\d+/g, "-delivery-<run>").trim();
  return createHash("sha256").update(stable).digest("hex").slice(0, 16);
}

export function technicalBlockNotice(owner: string, reason: string, revision = runtimePin()): string {
  const notice = blockNotice("technical", owner);
  const marker = `<!-- factory:diagnosis:${revision}:${failureFingerprint(reason)} -->`;
  return notice.replace("\n", `\n${marker}\n`);
}
