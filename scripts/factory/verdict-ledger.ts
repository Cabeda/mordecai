/**
 * The signed-verdict ledger: every question a caller asks about review
 * verdicts on a Change, answered in one place.
 *
 *   - latestSignedVerdict: the newest verified review naming a head
 *   - coversHead:          does that verdict cover this head (exact or
 *                          same-diff patch-id carry-over)?
 *   - carriedVerdict:      latest verdict, fetching the current patch-id
 *                          only when a carry-over could apply
 *   - lastReviewedHead:    the head the latest signed verdict named
 *
 * Pure cores accept an injected verifier + reviewer login (tests); the
 * production defaults read the signing key from the environment
 * (FACTORY_REVIEW_KEY, falling back to FACTORY_APP_KEY — both names carry
 * the same secret in the publish/picker jobs) and resolve the configured
 * reviewer identity once per process. Merge *policy* stays with callers:
 * this module answers facts, gates (approve-only, refuse+findings) stay
 * caller-side.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { roleLogin } from "./config.mjs";

/**
 * Current marker carries the diff's stable patch-id between head and
 * signature, so a merge-only head with the same diff can inherit the verdict
 * (see `decideFactoryMerge`). Legacy two-part markers still match, with the
 * patch-id group absent.
 */
export const REVIEWED_MARKER = /<!-- factory:reviewed:([0-9a-f]{7,40}):(?:([0-9a-f]{40}):)?([0-9a-f]{64}) -->/;
/** Legacy two-part marker, accepted only so an old comment cannot crash a run. */
const UNSIGNED_MARKER = /<!-- factory:reviewed:([0-9a-f]{7,40}) -->/;
export const VERDICT_MARKER = /<!-- factory:verdict:(approve|refuse) -->/;

export interface ReviewRecord {
  head: string;
  /** Stable patch-id of the reviewed diff; null on legacy head-only markers. */
  patchId: string | null;
  signature: string | null;
  verdict: "approve" | "refuse" | null;
  /** The entry's body, so a caller can read the findings marker. */
  body: string;
}

/**
 * A signature covers the head **and** the verdict. Covering only the head let a
 * refusal's signature be replayed with an `approve` marker — same head, same
 * bytes, opposite decision. When the marker carries a patch-id the signature
 * covers that too, which is what makes carrying the verdict onto a merge-only
 * head sound: the verdict is bound to the diff, not just to a dead head SHA.
 */
export type SignatureCheck = (
  head: string,
  verdict: string,
  signature: string,
  patchId?: string | null,
) => boolean;

/** The exact bytes both the Reviewer's job and the Merge job sign. */
export function signedMessage(head: string, verdict: string, patchId?: string | null): string {
  return patchId ? `${head}|${patchId}|${verdict}` : `${head}|${verdict}`;
}

/** One verifier for the gate and both pickers: HMAC over head[|patchId]|verdict. */
export function signedVerifier(key: string): SignatureCheck {
  return (head, verdict, signature, patchId) => {
    if (!key) return false;
    const expected = createHmac("sha256", key).update(signedMessage(head, verdict, patchId)).digest("hex");
    if (signature.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
  };
}

/** Production verifier from the environment (review key, else App key). */
export function defaultVerifier(): SignatureCheck {
  return signedVerifier(process.env.FACTORY_REVIEW_KEY || process.env.FACTORY_APP_KEY || "");
}

let cachedReviewerLogin: string | null = null;
/** Configured reviewer login, sans `[bot]`, resolved once per process. */
export function reviewerLoginOnce(): string {
  if (cachedReviewerLogin === null) {
    // String(): roleLogin comes from a .mjs module, so its value is
    // implicitly `any` and would defeat the null-narrowing below.
    cachedReviewerLogin = String(roleLogin("reviewer")).replace(/\[bot\]$/, "");
  }
  return cachedReviewerLogin;
}

export interface ReviewEntry {
  author: string;
  body: string;
  createdAt: string;
}

/**
 * Canonical key for a writer login across gh/REST spellings: App bots appear
 * as `app/<slug>` in gh JSON and `<slug>[bot]` in REST; the Actions bot as
 * bare `github-actions` in gh JSON and `github-actions[bot]` in REST. Those
 * forms map to the `[bot]` spelling. A bare slug stays bare, so a human who
 * registers an App's slug never matches the App's writer entries; `app/` and
 * `[bot]` spellings cannot be registered by humans at all.
 */
/**
 * A factory command counts when it appears as its own line in the comment
 * (line-trimmed equality). Prose around it is fine; prose mentioning it
 * mid-sentence is not a command. One semantics for every parser, so a
 * command the human can see posted is a command the factory acts on.
 */
export function isFactoryCommand(body: string | null | undefined, command: string): boolean {
  return (body ?? "").split(/\r?\n/).some((line) => line.trim() === command);
}

export function loginKey(login: string): string {
  if (login === "github-actions") return "github-actions[bot]";
  if (login.startsWith("app/")) return `${login.slice(4)}[bot]`;
  return login;
}

/** The last of a marker that may be quoted earlier in the same body. */
function lastMatch(re: RegExp, body: string): string | null {
  const all = [...body.matchAll(new RegExp(re.source, "g"))];
  return all.at(-1)?.[1] ?? null;
}

export interface LatestOptions {
  /**null = accept unsigned markers (legacy planning reads only); undefined = default env verifier. */
  verify?: SignatureCheck | null;
  /** Reviewer login (sans `[bot]`) entries must match; defaults to the configured reviewer. */
  reviewerLogin?: string;
}

/**
 * The newest review by the factory App that names a head.
 *
 * Author-scoped because the marker was unauthenticated: any GitHub user could
 * comment `verdict:approve` and the gate would merge. Sorted by time because
 * comments and formal reviews arrive in two lists and concatenating them puts a
 * newer comment *before* an older review. Last marker wins because the prompt
 * hands the agent both literals and a review may quote the one it rejected.
 */
export function latestSignedVerdict(
  entries: ReviewEntry[],
  opts: LatestOptions = {},
): ReviewRecord | null {
  const verify = opts.verify === undefined ? defaultVerifier() : opts.verify;
  const wanted = (opts.reviewerLogin ?? reviewerLoginOnce()).replace(/\[bot\]$/, "");
  const ordered = [...entries].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const entry = ordered[i];
    if ((entry.author ?? "").replace(/^app\//, "").replace(/\[bot\]$/, "") !== wanted) continue;
    const signed = [...(entry.body ?? "").matchAll(new RegExp(REVIEWED_MARKER.source, "g"))].at(-1);
    const unsigned = UNSIGNED_MARKER.test(entry.body ?? "");
    if (!signed && !unsigned) continue;
    const head = signed?.[1] ?? UNSIGNED_MARKER.exec(entry.body ?? "")?.[1] ?? "";
    const patchId = signed?.[2] ?? null;
    const signature = signed?.[3] ?? null;
    const verdict = lastMatch(VERDICT_MARKER, entry.body ?? "") as ReviewRecord["verdict"];

    // When a verifier is supplied, an unsigned marker — or one whose signature
    // does not cover this head **and** this verdict — is not a review at all.
    if (verify && (!signature || !verdict || !verify(head, verdict, signature, patchId))) continue;
    return { head, patchId, signature, verdict: verdict ?? null, body: entry.body ?? "" };
  }
  return null;
}

/** Does this verdict cover `head` — exact head, or same diff via patch-id? */
export function coversHead(
  verdict: ReviewRecord | null,
  head: string,
  headPatchId?: string | null,
): boolean {
  return verdict !== null && (
    head.startsWith(verdict.head)
    || Boolean(headPatchId && verdict.patchId && verdict.patchId === headPatchId)
  );
}

/**
 * The latest signed verdict if it covers `head`, fetching the current
 * patch-id only when a carry-over could apply (latest names another head
 * and carries a patch-id). The fetcher is injected so the predicate stays
 * pure; production callers pass `() => currentPatchId(repo, pr)`.
 */
export function carriedVerdict(
  entries: ReviewEntry[],
  head: string,
  fetchPatchId: () => string | null | undefined,
  opts: LatestOptions = {},
): ReviewRecord | null {
  const latest = latestSignedVerdict(entries, opts);
  if (!latest) return null;
  if (coversHead(latest, head)) return latest;
  if (!latest.patchId) return null;
  const patchId = fetchPatchId();
  return patchId && patchId === latest.patchId ? latest : null;
}

/** The head the latest signed verdict named, or null when never reviewed. */
export function lastReviewedHead(entries: ReviewEntry[], opts: LatestOptions = {}): string | null {
  return latestSignedVerdict(entries, opts)?.head ?? null;
}

/** Normalise `gh pr view --json comments,reviews` into one time-ordered list. */
export function reviewEntries(raw: {
  comments?: Array<{ body?: string; createdAt?: string; author?: { login?: string } | null }>;
  reviews?: Array<{ body?: string; submittedAt?: string; createdAt?: string; author?: { login?: string } | null }>;
}): ReviewEntry[] {
  const entries: ReviewEntry[] = [
    ...(raw.comments ?? []).map((c) => ({
      author: c.author?.login ?? "",
      body: c.body ?? "",
      createdAt: c.createdAt ?? "",
    })),
    ...(raw.reviews ?? []).map((r) => ({
      author: r.author?.login ?? "",
      body: r.body ?? "",
      createdAt: r.submittedAt ?? r.createdAt ?? "",
    })),
  ];
  return entries.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
