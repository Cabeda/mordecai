/**
 * The version 1 factory.yaml, as a maintainer writes it. Every key is
 * optional except `version`; a module that is absent is disabled and `{}`
 * enables it with the release's defaults. The loader in
 * scripts/factory/modules.mjs is the authority; these types document its shape.
 * Some keys validate before the runtime that acts on them exists: `mordecai
 * explain` marks each "accepted, not yet active (#NNN)".
 */

export const MODULE_NAMES = ["review", "botPullRequests", "scheduledReview", "triage", "delivery", "merge", "operations"] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];

export type ReviewPublish = "summary" | "comment";
export type ReviewComment = "update" | "new" | "none";
export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type BotAction = "review" | "label" | "merge-when-green";
export type ScheduledPublish = "summary" | "digest" | "issues" | "webhook";
export type TriageMode = "advise" | "handle";
export type ConflictMode = "manual" | "resolve";
export type MergeScope = "bots" | "twoWayDoors";
export type RecoveryMode = "report" | "restart-once";
export type PermissionLevel = "read" | "write" | "none";

export interface DeliveryLimits {
  concurrentChanges?: number;
  concurrentReviews?: number;
  attemptsPerTask?: number;
  issuesPerDay?: number;
  riskLabels?: string[];
}

export interface FactoryConfigV1 {
  version: 1;
  owner?: string;
  model?: { endpoint: string; tokenFrom: string };
  budget?: { monthlyUsd: number; until?: "quota" | "monthly"; onExceed?: "pause" };
  labels?: { finding?: string; digest?: string; ready?: string; blocked?: string };
  runtime?: { repository?: string };
  forge?: { gitlab?: { host?: string; componentPath?: string } };
  inbox?: { mention?: string[] };
  trust?: { autoPromote?: false };
  modules?: {
    review?: {
      publish?: ReviewPublish;
      comment?: ReviewComment;
      /** none, neutral, or the name of a check context. */
      check?: string;
      include?: string[];
      exclude?: string[];
      skip?: { drafts?: boolean; authors?: string[]; labels?: string[] };
      /** opened, ready_for_review, push, manual or label:<name>. */
      trigger?: string[];
      /** off, hourly or a five-field cron. */
      catchUp?: string;
      minSeverity?: Severity;
      maxFindings?: number;
      language?: string;
      limits?: { reviewsPerDay?: number; maxDiffLines?: number };
      /** Built-in experts, or custom ones in .mordecai/experts/<name>.md. */
      experts?: string[];
    };
    botPullRequests?: { authors?: string[]; action?: BotAction };
    scheduledReview?: {
      schedule?: string;
      timezone?: string;
      experts?: string[];
      publish?: ScheduledPublish;
      sink?: { webhook?: string };
      limits?: { maxFindings?: number };
      pauseWhenNoiseAbove?: number;
    };
    triage?: { mode?: TriageMode };
    delivery?: {
      pilot?: boolean;
      repair?: boolean;
      conflicts?: ConflictMode;
      checks?: { required?: string[] };
      limits?: DeliveryLimits;
      generatedPaths?: string[];
      oneWayPaths?: string[];
      reportFactoryDefects?: boolean;
    };
    merge?: { scope?: MergeScope };
    operations?: { url?: string; apps?: string[]; recovery?: RecoveryMode };
  };
  overrides?: {
    roles?: Record<string, { permissions?: Record<string, PermissionLevel> }>;
    limits?: DeliveryLimits;
    legacyLogins?: string[];
    runtime?: {
      opencode?: string;
      browser?: string;
      modelChain?: string[];
      compaction?: { keepTokens?: number; buffer?: string };
    };
  };
}

export interface ConfigIssue {
  path: string;
  message: string;
}
