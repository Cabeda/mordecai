/**
 * Deliver what the Factory agent produced, under a token minted now.
 *
 * An App token lives 60 minutes; the agent step may run 110. Minting it in the
 * agent's job (#937) meant every long run finished, died on `git push` with
 * `Bad credentials`, and still reported success. So the agent only commits and
 * writes `.factory-handoff/`; this runs later, with a fresh token.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLOSING_KEYWORD } from "../check-pr-closing-keyword.mjs";
import { publicationNotice } from "./owner-publication.ts";
import { blockKind, blockNotice, technicalBlockNotice, type BlockKind } from "./block-report.ts";
import { changesetMarker } from "./changeset.ts";
import { blockedLabel, loadConfig } from "./config.mjs";
import { reportDefect, upstreamFeedbackEnabled, type ReportKind } from "./upstream-report.ts";
import { requireRepository } from "./repository.mjs";

export type Status = "review" | "blocked";

export interface Handoff {
  status: Status;
  branch: string | null;
  title: string;
}

/** `factory/<issue>-<slug>` only: the bundle carries history, so an unchecked
 *  name here could push onto main or a human branch. */
const DELIVERABLE_BRANCH = /^factory\/\d{1,6}-[a-z0-9][a-z0-9-]*$/;

export function isDeliverableBranch(branch: string | null | undefined): branch is string {
  return typeof branch === "string" && DELIVERABLE_BRANCH.test(branch);
}

/** Only an explicit `review` ships; a missing file is a run that never reached
 *  its handoff. */
export function parseStatus(raw: string | null | undefined): Status {
  return raw?.trim() === "review" ? "review" : "blocked";
}

export function titleFor(raw: string | null | undefined, issue: number): string {
  const title = raw?.trim();
  return title ? title : `factory: work Issue #${issue}`;
}

/**
 * What a handoff may do. A Blocked run still pushes its branch: the commit that
 * reproduces the defect is the expensive part, and a run killed before its
 * Handoff has no `status` at all — discarding it made the "a killed run keeps
 * its work" claim false. Only `review` opens a Change.
 */
export interface DeliveryPlan {
  push: boolean;
  openChange: boolean;
}

/** A slice body must not close its parent: drop closing-keyword lines, say so. */
export function sliceBody(body: string, issue: number): string {
  // One definition of "closing keyword" (the check module's), applied per
  // line: any line carrying a canonical form (Closes/Fixed/Resolved: ...)
  // goes, so no variant can close the parent when the slice merges.
  const stripped = body.split("\n").filter((line) => !CLOSING_KEYWORD.test(line)).join("\n").trimEnd();
  return `${stripped}\n\nSlice of #${issue} (\`no-issue\`): this Change does not close the Issue; remaining scope stays there.\n`;
}

export function deliveryPlan(
  status: Status,
  branch: string | null,
  hasBundle: boolean,
  sliceShip = false,
  explicitBlocked = false,
): DeliveryPlan {
  if (!isDeliverableBranch(branch) || !hasBundle) return { push: false, openChange: false };
  // Slice policy (owner decision): on an Issue labelled `no-issue`, an
  // explicitly-blocked green first slice still opens its Change — the
  // parent Issue stays open for the remaining slices. The explicit flag
  // matters: parseStatus collapses missing/crashed handoffs to "blocked",
  // and those must never open a Change. Without the label, only an
  // explicit review opens a Change, as before.
  return { push: true, openChange: status === "review" || (sliceShip && explicitBlocked && status === "blocked") };
}

/**
 * A red Gate 1 preserves the branch but opens no Change, so the Fixer (which
 * only works on Changes) never sees it. A draft Change fixes that: drafts stay
 * out of admission, review and merge, and the Fix loop repairs any factory
 * branch whose checks are red. An owner decision is not repaired by a machine,
 * and a Gate failure reports kind "unknown" (the workflow downgrades the
 * handoff), so only a decision hold is excluded - not anything but "technical".
 */
export function opensRepairDraft(gateFailed: boolean, kind: BlockKind, hasBody: boolean, existingChange: string): boolean {
  return gateFailed && kind !== "decision" && hasBody && existingChange.length === 0;
}

/**
 * One sentence on how the agent step ended, for the Blocked comment.
 *
 * Both workflows run the agent with `continue-on-error`, so a step that died in
 * a second looks the same as one that ran its whole budget: nine Issues were
 * Blocked with "run ended without a deliverable Change" and nothing to say
 * which. The workflow writes `steps.<agent>.outcome` — the real result, which
 * `continue-on-error` does not rewrite — to `.factory-handoff/agent-outcome`.
 * It is a pointer to the run log, not a diagnosis: the action's own error text
 * is not available to a later job.
 */
export function describeAgentOutcome(raw: string | null | undefined, hasHandoff = false): string {
  switch (raw?.trim()) {
    case "success":
      return hasHandoff
        ? "The agent step finished and wrote its handoff."
        : "The agent step finished but left no handoff.";
    case "failure":
      return "The agent step **failed** — the action's error is in the run log.";
    case "cancelled":
      return "The agent step was **cancelled** — it hit its time budget or the run was stopped.";
    case "skipped":
      return "The agent step was **skipped** — an earlier step did not finish.";
    default:
      return "";
  }
}

/** The note for a Blocked run whose branch was pushed but not opened as a Change. */
export function preservedNote(branch: string, raw: string | null | undefined): string {
  return [
    `**Blocked.** No Change was opened, but the work is preserved on \`${branch}\`.`,
    describeAgentOutcome(raw, true),
  ]
    .filter(Boolean)
    .join(" ");
}

/** The note for a Gate-1 failure whose branch was opened as a draft for the Fixer. */
export function draftNote(branch: string, url: string, raw: string | null | undefined): string {
  return [
    `**Blocked.** Gate 1 did not validate the candidate. The work on \`${branch}\` is preserved and was opened as a **draft Change** for the Fix loop to repair: ${url}`,
    "It stays out of review and merge until you mark it ready.",
    describeAgentOutcome(raw, true),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Slice stripping + changeset stamp for a newly created Change body. The
 * reviewable Change and the repair draft both go through it, so a draft can
 * never close its parent Issue or lose its provenance marker.
 */
function prepareBody(bodyFile: string, branch: string, stripClosing: boolean, issue: number): void {
  // Slice shipping: a blocked slice must not close its parent Issue. Strip any
  // closing-keyword line and say so in the body, so the Change merges as a
  // slice, not as completion.
  if (stripClosing) {
    writeFileSync(bodyFile, sliceBody(readFileSync(bodyFile, "utf8"), issue));
  }
  // Changeset stamp (P1.1 lite) on creation only: stable issue+base lineage,
  // revision = head at push. Best-effort: a missing sha never blocks delivery.
  try {
    const headSha = run("git", ["rev-parse", branch]).trim();
    const baseSha = run("git", ["rev-parse", "origin/main"]).trim();
    const marker = changesetMarker(issue, baseSha, headSha);
    const body = readFileSync(bodyFile, "utf8");
    if (!body.includes("factory:changeset:")) {
      writeFileSync(bodyFile, `${body.trimEnd()}\n\n${marker}\n`);
    }
  } catch {
    // Provenance is additive evidence, not a delivery gate.
  }
}

function read(dir: string, file: string): string | null {
  const full = path.join(dir, file);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

export function readHandoff(dir: string): Handoff {
  return {
    status: parseStatus(read(dir, "status")),
    branch: read(dir, "branch")?.trim() ?? null,
    title: read(dir, "title")?.trim() ?? "",
  };
}

/**
 * Reports come only from failures the runtime itself owns: delivery could not
 * push, open or label the Change. An agent that failed, timed out or chose not
 * to deliver is the model's outcome and is never a Mordecai defect.
 */
function run(command: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: env ? { ...process.env, ...env } : process.env,
  });
}

function main(): number {
  const repo = requireRepository();
  const issue = Number(process.env.ISSUE ?? "");
  const runUrl = process.env.RUN_URL ?? "";
  const dir = process.env.HANDOFF_DIR ?? ".factory-handoff";

  if (!Number.isInteger(issue) || issue <= 0) {
    console.error(`No Issue number to deliver for (ISSUE="${process.env.ISSUE ?? ""}").`);
    return 1;
  }

  const handoff = readHandoff(dir);
  const summary = read(dir, "comment.md")?.trim() ?? "";
  const bundle = path.join(dir, "change.bundle");
  const bodyFile = path.join(dir, "pr-body.md");
  const agentOutcome = read(dir, "agent-outcome");
  const agentNote = describeAgentOutcome(agentOutcome);
  const gh = (args: string[]) => run("gh", args);

  /** A terminal report the Issue can always receive, even when delivery fails. */
  const comment = (body: string) => {
    try {
      gh(["issue", "comment", String(issue), "--repo", repo, "--body", body]);
    } catch {
      // The run is already ending; a failed courtesy comment must not mask why.
    }
  };

  /**
   * Opt-in, never fatal. The policy is resolved once: a broken config must not
   * fail delivery, and the block notice must survive it too.
   */
  let config: any = null;
  try {
    config = loadConfig();
  } catch {
    config = null;
  }
  const owner = config?.owner ?? process.env.FACTORY_OWNER ?? "owner";

  const upstream = (kind: ReportKind): string | null => {
    if (!upstreamFeedbackEnabled(config)) return null;
    const result = reportDefect(kind, {
      enabled: true,
      facts: { run: runUrl, workflow: process.env.GITHUB_WORKFLOW ?? "", step: "deliver" },
    });
    return result.url ?? null;
  };

  const blocked = (why: string, kind: BlockKind = "technical", defectKind?: ReportKind, notice?: string): number => {
    const report = defectKind ? upstream(defectKind) : null;
    comment([
      notice ?? (kind === "technical" ? technicalBlockNotice(owner, defectKind ?? why) :
        blockNotice(kind, owner, read(dir, "owner-question.json"))),
      summary,
      why,
      report ? `Factory feedback: ${report}` : "",
      runUrl ? `Run: ${runUrl}` : "",
    ].filter(Boolean).join("\n\n"));
    try {
      gh(["issue", "edit", String(issue), "--repo", repo, "--add-label", blockedLabel()]);
    } catch {
      console.error("Could not label the Issue blocked.");
    }
    return 0;
  };

  const publicationFile = process.env.OWNER_PUBLICATION_FILE;
  if (publicationFile && existsSync(publicationFile)) {
    const { head, protectedPaths } = JSON.parse(readFileSync(publicationFile, "utf8"));
    const { GITHUB_RUN_ID, HANDOFF_ATTEMPT, BASE_SHA, RUNTIME_SHA } = process.env;
    const runtimeRepository = process.env.MORDECAI_RUNTIME_REPOSITORY ?? repo;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(runtimeRepository) ||
        !/^[a-f0-9]{40}$/.test(RUNTIME_SHA ?? "")) {
      return blocked("Owner publication requires a trusted runtime repository and SHA.", "technical");
    }
    const command = `npx --yes --package github:${runtimeRepository}#${RUNTIME_SHA} mordecai publish-bundle ${repo} ${GITHUB_RUN_ID} ${HANDOFF_ATTEMPT} ${issue} ${BASE_SHA} ${head}`;
    const notice = `<!-- factory:block:decision -->\n@${owner} the validated head is \`${head}\`.\n\n`;
    return blocked("", "decision", undefined, notice + publicationNotice(protectedPaths, command));
  }

  // No status and no agent-outcome: the factory job never packaged a handoff
  // (declined re-check, or killed before upload), so this run carries no
  // evidence about the Issue — only about the run. Release the lease it took
  // and leave the Issue ready for the next heartbeat instead of spending its
  // budget on a Blocked label (#57). A run whose agent actually ran always
  // uploads at least the outcome file.
  if (read(dir, "status") === null && agentOutcome === null) {
    try {
      // Resolve beside this module: delivery runs from the repository root in
      // the workflow, but nothing guarantees that of its callers.
      const admission = fileURLToPath(new URL("./admission.ts", import.meta.url));
      run(process.execPath, [admission, "--release", String(issue)]);
    } catch {
      console.error("Could not release the lease; it expires with its TTL.");
    }
    console.log("No handoff evidence: the agent never ran in this run; released the lease, leaving the Issue ready.");
    return 0;
  }

  // Slice policy opt-in lives on the Issue's labels, read best-effort: a
  // failed read must not change delivery behaviour.
  let sliceShip = false;
  let noIssueSlice = false;
  try {
    const labels = JSON.parse(gh(["api", `repos/${repo}/issues/${issue}`, "--jq", "[.labels[].name]"]));
    sliceShip = Array.isArray(labels) && labels.includes("no-issue");
    noIssueSlice = sliceShip;
  } catch { /* default: no slice shipping */ }

  const explicitBlocked = read(dir, "status")?.trim() === "blocked";
  // Provenance: a Bind-downgraded handoff (Gate 1 did not validate) also
  // reads explicit-blocked, but it is NOT a green slice. The consumer's
  // Bind step drops a `validation-failed` marker beside the handoff on
  // downgrade; its presence withdraws slice shipping for this run.
  if (existsSync(path.join(dir, "validation-failed"))) sliceShip = false;
  const plan = deliveryPlan(handoff.status, handoff.branch, existsSync(bundle), sliceShip, explicitBlocked);
  if (!plan.push || !isDeliverableBranch(handoff.branch)) {
    return blocked(
      ["**Blocked.** The run ended without a deliverable Change.", agentNote].filter(Boolean).join(" "),
      blockKind(read(dir, "status"), agentOutcome, read(dir, "owner-question.json")),
    );
  }

  let branch = handoff.branch;
  let deliveryNote = "";
  const openChange = (head: string) => gh([
    "pr", "list", "--repo", repo, "--head", head, "--state", "open",
    "--json", "number", "--jq", ".[0].number",
  ]).trim();

  try {
    // `gh` holds the App token; this teaches git to borrow it without writing
    // the token into .git/config or onto a command line.
    gh(["auth", "setup-git"]);
    // The bundle records the local branch name, not HEAD.
    run("git", ["fetch", bundle, `+refs/heads/${handoff.branch}:refs/heads/${handoff.branch}`]);
    try {
      run("git", ["push", "--porcelain", "origin", branch]);
    } catch (error) {
      // Rebuilt work starts on main, so a preserved historical branch can
      // diverge. Never overwrite it or fork an existing open Change. Other
      // failures (credentials, hooks, network) are not branch collisions.
      const output = error && typeof error === "object" && "stdout" in error
        ? String(error.stdout) : "";
      const runId = process.env.GITHUB_RUN_ID ?? "";
      if (!/^!\t[^\n]*\t\[rejected\] \((non-fast-forward|fetch first)\)$/m.test(output)
        || !/^\d+$/.test(runId) || openChange(branch)) throw error;
      const preserved = branch;
      branch = `${branch}-delivery-${runId}`;
      run("git", ["branch", branch, preserved]);
      run("git", ["push", "origin", branch]);
      deliveryNote = `Historical branch \`${preserved}\` preserved; delivered on \`${branch}\`.`;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(`**Delivery failed.** ${message}`, "technical", "delivery-failed");
  }

  if (!plan.openChange) {
    const kind = blockKind(read(dir, "status"), agentOutcome, read(dir, "owner-question.json"));
    if (opensRepairDraft(existsSync(path.join(dir, "validation-failed")), kind, existsSync(bodyFile), openChange(branch))) {
      try {
        prepareBody(bodyFile, branch, noIssueSlice, issue);
        const prUrl = gh([
          "pr", "create", "--draft", "--repo", repo, "--base", "main", "--head", branch,
          "--title", handoff.title || `factory: repair ${branch}`,
          "--body-file", bodyFile,
        ]).trim();
        return blocked(draftNote(branch, prUrl, agentOutcome), kind);
      } catch {
        // A draft is a courtesy; the blocked report must still land.
      }
    }
    return blocked(preservedNote(branch, agentOutcome), kind);
  }
  if (!existsSync(bodyFile)) {
    return blocked(
      `**Blocked.** The handoff had no Change body, so there is no Change to open. Work is on \`${branch}\`.`,
      "technical",
    );
  }

  try {

    const existing = openChange(branch);
    if (!existing) prepareBody(bodyFile, branch, sliceShip && handoff.status === "blocked", issue);

    const prUrl = existing
      ? gh(["pr", "view", existing, "--repo", repo, "--json", "url", "--jq", ".url"]).trim()
      : gh([
          "pr", "create", "--repo", repo, "--base", "main", "--head", branch,
          "--title", titleFor(handoff.title, issue), "--body-file", bodyFile,
        ]).trim();

    gh(["pr", "edit", prUrl, "--repo", repo, "--add-label",
      sliceShip && handoff.status === "blocked" ? "factory:review,no-issue" : "factory:review"]);
    comment([summary, deliveryNote, `Change: ${prUrl}`, runUrl ? `Run: ${runUrl}` : ""].filter(Boolean).join("\n\n"));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const report = upstream("delivery-failed");
    comment([summary, `**Delivery failed.** ${message}`, report ? `Factory feedback: ${report}` : "",
      runUrl ? `Run: ${runUrl}` : ""]
      .filter(Boolean)
      .join("\n\n"));
    throw error;
  }
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
