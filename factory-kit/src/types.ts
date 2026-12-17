/**
 * The version 1 factory.yaml, as a maintainer writes it. Every key is
 * optional except `version`; a module that is absent is disabled and `{}`
 * enables it with the release's defaults. The loader in
 * scripts/factory/modules.mjs is the authority; these types document its shape.
 */

export const MODULE_NAMES = ["pullRequestReview", "dailyReview", "delivery", "operations"] as const;
export type ModuleName = (typeof MODULE_NAMES)[number];

export type PublishMode = "preview" | "digest" | "issue";
export type IntakeMode = "off" | "advise" | "handle";
export type MergeMode = "manual" | "twoWayDoors";
export type ConflictMode = "manual" | "resolve";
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
  modules?: {
    pullRequestReview?: { skills?: string[] };
    dailyReview?: { schedule?: string; timezone?: string; experts?: string[]; publish?: PublishMode };
    delivery?: {
      intake?: IntakeMode;
      merge?: MergeMode;
      conflicts?: ConflictMode;
      checks?: { required?: string[] };
      limits?: DeliveryLimits;
      generatedPaths?: string[];
    };
    operations?: { url?: string; apps?: string[]; recovery?: RecoveryMode };
  };
  /** Custom experts; built-in experts need no entry. */
  experts?: Record<string, { instructions: string; tools?: string[] }>;
  tools?: Record<string, { type: "mcp"; url: string; tokenFrom: string }>;
  overrides?: {
    roles?: Record<string, { model?: string; permissions?: Record<string, PermissionLevel> }>;
    limits?: DeliveryLimits;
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
