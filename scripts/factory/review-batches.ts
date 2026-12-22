/**
 * Deterministic bounded-batch planner for oversized review diffs.
 *
 * The trusted runner partitions the exact `base...head` diff into complete,
 * byte-bounded batches before any model runs. Every changed file and hunk is
 * covered exactly once (renames, binary files and hunks bigger than a batch
 * included — an oversized hunk is split into labelled continuation parts).
 * Batch patch text lives in its own file; the persisted manifest carries only
 * ids, byte sizes, digests and unit coverage, never the patch text.
 *
 * Four CLI commands form one sequence the publication job repeats under its
 * own credential:
 *   plan     <pr.json> <diff.patch> <outdir>
 *   bind     <manifest.json> <head> <binding.json>
 *   collect  <binding.json> <evidence-dir> <collection.json>
 *   validate <manifest.json> <binding.json> <collection.json> <reconcile-dir> <result.json>
 *
 * `bind`/`collect` run on the trusted runner and write outside the model's
 * writable mount. `validate` re-derives the plan from the captured diff and
 * refuses to call a review complete on missing, duplicate, malformed or stale
 * evidence. Nothing here is authority on its own: the publisher signs the
 * exact head only when validation says the batched review is complete.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { diffStats } from "./review-plan.ts";
import { pickLenses } from "./pick-lenses.mjs";
import { patchIdFromDiff } from "./patch-id.ts";

/** Same ceiling the reviewer used to hard-fail on. */
export const BATCH_BYTE_LIMIT = 524_288;
export const MANIFEST_VERSION = 1;
const MAX_BATCHES = 24;
const SHA = /^[a-f0-9]{40}$/;
const VERDICTS = new Set(["approve", "refuse"]);

export interface BatchDescriptor {
  id: string;
  bytes: number;
  sha256: string;
  /** File paths whose changes appear in this batch (coverage, not patch text). */
  units: string[];
}

export interface BatchManifest {
  version: number;
  base: string;
  head: string;
  patchId: string | null;
  diffBytes: number;
  limit: number;
  batched: boolean;
  batchCount: number;
  batches: BatchDescriptor[];
  changedPaths: string[];
  lenses: string[];
}

/** Runner-written: the exact head and batch identities the model cannot forge. */
export interface ReviewBinding {
  base: string;
  head: string;
  patchId: string | null;
  manifestSha256: string;
  batchCount: number;
  batches: Array<{ id: string; bytes: number; sha256: string }>;
}

export interface EvidenceStatus {
  id: string;
  status: "complete" | "missing" | "malformed" | "duplicate";
  attempts: number;
  reasons: string[];
  verdict?: "approve" | "refuse";
}

export interface Collection {
  head: string;
  manifestSha256: string;
  complete: boolean;
  needsRetry: string[];
  extra: string[];
  batches: EvidenceStatus[];
}

export interface BatchResult {
  complete: boolean;
  verdict: "approve" | "refuse";
  reasons: string[];
}

export interface PublicationResult extends BatchResult {
  base?: string;
  head?: string;
}

interface Piece {
  path: string;
  text: string;
}

interface Unit {
  path: string;
  header: string;
  hunks: string[];
}

interface Plan {
  manifest: BatchManifest;
  groups: Piece[][];
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const digest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Stable digest over the canonical manifest, independent of file formatting. */
export const manifestDigest = (manifest: BatchManifest): string => digest(JSON.stringify(manifest));

/** Split text into lines that keep their own trailing newline. */
function lines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") {
      out.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Group a diff into per-file units; a unit's header carries renames/binary lines. */
function parseUnits(diff: string): Unit[] {
  const units: Unit[] = [];
  let current: Unit | null = null;
  for (const line of lines(diff)) {
    if (/^diff --git /.test(line)) {
      if (current) units.push(current);
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line.replace(/\n$/, ""));
      current = {
        path: match ? match[2].replace(/^"|"$/g, "") : "unknown",
        header: line,
        hunks: [],
      };
    } else if (current) {
      if (/^@@ /.test(line)) current.hunks.push(line);
      else if (current.hunks.length) current.hunks[current.hunks.length - 1] += line;
      else current.header += line;
    }
  }
  if (current) units.push(current);
  return units;
}

/** Split even one very long line into code-point-safe, byte-bounded fragments. */
function splitLongLine(line: string, budget: number): string[] {
  if (bytes(line) <= budget) return [line];
  const out: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const charBytes = bytes(char);
    if (current && size + charBytes > budget) {
      out.push(current);
      current = char;
      size = charBytes;
    } else {
      current += char;
      size += charBytes;
    }
  }
  if (current) out.push(current);
  return out;
}

function chunkText(path: string, text: string, limit: number): Piece[] {
  const out: Piece[] = [];
  const budget = limit - 64;
  let current = "";
  for (const line of lines(text)) {
    for (const fragment of splitLongLine(line, budget)) {
      if (current && bytes(current + fragment) > budget) {
        out.push({ path, text: current });
        current = "";
      }
      current += fragment;
    }
  }
  if (current) out.push({ path, text: current });
  return out;
}

/** One hunk bigger than a batch becomes labelled, line-bounded continuation parts. */
function splitHunk(unit: Unit, hunk: string, limit: number): Piece[] {
  const hunkLines = lines(hunk);
  const hunkHeader = hunkLines[0] ?? "";
  const part = (number: number) => `@@ batch part ${number} of one oversized hunk: ${unit.path} @@\n`;
  const budget = limit - bytes(unit.header) - bytes(hunkHeader) - bytes(part(MAX_BATCHES)) - 16;
  if (budget < 64) throw new Error(`Batch limit ${limit} is too small for ${unit.path}`);
  const parts: Piece[] = [];
  let current = "";
  const flush = () => {
    if (!current) return;
    parts.push({ path: unit.path, text: unit.header + hunkHeader + part(parts.length + 1) + current });
    current = "";
  };
  for (const line of hunkLines.slice(1)) {
    for (const fragment of splitLongLine(line, budget)) {
      if (current && bytes(current + fragment) > budget) flush();
      current += fragment;
    }
  }
  flush();
  return parts;
}

/** Preserve a whole unit as one piece when it fits; otherwise split safely. */
function piecesFor(unit: Unit, limit: number): Piece[] {
  const whole = unit.header + unit.hunks.join("");
  if (bytes(whole) <= limit) return whole ? [{ path: unit.path, text: whole }] : [];
  if (!unit.hunks.length) return chunkText(unit.path, unit.header, limit);
  const pieces: Piece[] = [];
  let current = unit.header;
  let hasHunks = false;
  for (const hunk of unit.hunks) {
    if (hasHunks && bytes(current + hunk) <= limit) {
      current += hunk;
      continue;
    }
    if (hasHunks) {
      pieces.push({ path: unit.path, text: current });
      current = unit.header;
      hasHunks = false;
    }
    if (bytes(unit.header + hunk) <= limit) {
      current = unit.header + hunk;
      hasHunks = true;
      continue;
    }
    for (const piece of splitHunk(unit, hunk, limit)) pieces.push(piece);
  }
  if (hasHunks) pieces.push({ path: unit.path, text: current });
  return pieces;
}

function buildPlan(base: string, head: string, diff: string, limit: number): Plan {
  if (!SHA.test(base) || !SHA.test(head)) throw new Error("Expected immutable base and head commits");
  if (!Number.isInteger(limit) || limit < 4_096) throw new Error("Invalid batch byte limit");
  const pieces: Piece[] = [];
  for (const unit of parseUnits(diff)) {
    for (const piece of piecesFor(unit, limit)) {
      if (bytes(piece.text) > limit) throw new Error(`Oversized batch piece for ${piece.path}`);
      pieces.push(piece);
    }
  }
  if (!pieces.length) pieces.push({ path: "(empty)", text: "" });

  const groups: Piece[][] = [];
  let group: Piece[] = [];
  let groupBytes = 0;
  for (const piece of pieces) {
    const size = bytes(piece.text);
    if (group.length && groupBytes + size > limit) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(piece);
    groupBytes += size;
  }
  if (group.length) groups.push(group);
  if (groups.length > MAX_BATCHES) throw new Error(`Too many batches (over ${MAX_BATCHES})`);

  const batches: BatchDescriptor[] = groups.map((piecesInGroup, index) => {
    const text = piecesInGroup.map((piece) => piece.text).join("");
    return {
      id: `b${String(index + 1).padStart(4, "0")}`,
      bytes: bytes(text),
      sha256: digest(text),
      units: [...new Set(piecesInGroup.map((piece) => piece.path))],
    };
  });
  const { changedPaths } = diffStats(diff);
  const manifest: BatchManifest = {
    version: MANIFEST_VERSION,
    base,
    head,
    patchId: patchIdFromDiff(diff),
    diffBytes: bytes(diff),
    limit,
    batched: bytes(diff) > limit || batches.length > 1,
    batchCount: batches.length,
    batches,
    changedPaths,
    lenses: pickLenses(changedPaths),
  };
  return { manifest, groups };
}

export function planBatches(
  base: string,
  head: string,
  diff: string,
  limit: number = BATCH_BYTE_LIMIT,
): BatchManifest {
  return buildPlan(base, head, diff, limit).manifest;
}

/** Persist one bounded manifest plus a patch file per batch (never patch text in JSON). */
export function writePlan(
  base: string,
  head: string,
  prText: string,
  diff: string,
  outDir: string,
  limit: number = BATCH_BYTE_LIMIT,
): BatchManifest {
  const { manifest, groups } = buildPlan(base, head, diff, limit);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "pr.json"), prText);
  writeFileSync(join(outDir, "diff.patch"), diff);
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (let index = 0; index < groups.length; index += 1) {
    const text = groups[index].map((piece) => piece.text).join("");
    if (bytes(text) > limit) throw new Error(`Batch ${manifest.batches[index].id} exceeds ${limit} bytes`);
    writeFileSync(join(outDir, `${manifest.batches[index].id}.patch`), text);
  }
  return manifest;
}

export function bindManifest(manifest: BatchManifest, head: string): ReviewBinding {
  if (manifest.head !== head) throw new Error("Binding head does not match the planned head");
  return {
    base: manifest.base,
    head: manifest.head,
    patchId: manifest.patchId,
    manifestSha256: manifestDigest(manifest),
    batchCount: manifest.batchCount,
    batches: manifest.batches.map(({ id, bytes: size, sha256 }) => ({ id, bytes: size, sha256 })),
  };
}

/** Read model-written batch reports, but judge them only against runner-bound data. */
export function collectEvidence(binding: ReviewBinding, evidenceDir: string): Collection {
  const files = readdirSync(evidenceDir).filter((name) => /^batch-b\d{4,}\.json$/i.test(name));
  const byId = new Map<string, string[]>();
  for (const name of files) {
    const id = /^batch-(b\d{4,})\.json$/i.exec(name)?.[1] ?? name;
    const group = byId.get(id) ?? [];
    group.push(name);
    byId.set(id, group);
  }
  const batches: EvidenceStatus[] = binding.batches.map((bound) => {
    const candidates = byId.get(bound.id) ?? [];
    const recordedAttempts = readOptional(join(evidenceDir, `batch-${bound.id}-attempts`));
    const attempts = /^[12]$/.test(recordedAttempts) ? Number(recordedAttempts) : 0;
    if (candidates.length > 1) {
      return { id: bound.id, status: "duplicate", attempts, reasons: ["multiple reports for one batch"] };
    }
    if (!candidates.length) {
      return { id: bound.id, status: "missing", attempts, reasons: ["no batch report"] };
    }
    const reasons: string[] = [];
    let evidence: Record<string, unknown> = {};
    try {
      const report = JSON.parse(readFileSync(join(evidenceDir, candidates[0]), "utf8"));
      if (report === null || typeof report !== "object" || Array.isArray(report)) throw new Error("Expected an object");
      evidence = report as Record<string, unknown>;
    } catch {
      reasons.push("malformed JSON");
    }
    if (evidence.batch !== bound.id) reasons.push("wrong batch id");
    if (evidence.head !== binding.head) reasons.push("head mismatch");
    if (evidence.bytes !== bound.bytes) reasons.push("byte size mismatch");
    if (evidence.sha256 !== bound.sha256) reasons.push("digest mismatch");
    const verdict = evidence.verdict === "approve" || evidence.verdict === "refuse" ? evidence.verdict : undefined;
    if (!verdict) reasons.push("invalid verdict");
    if (!Array.isArray(evidence.findings)) reasons.push("findings must be an array");
    const summary = join(evidenceDir, `batch-${bound.id}.md`);
    let hasSummary = false;
    try {
      hasSummary = readFileSync(summary, "utf8").trim().length > 0;
    } catch {
      hasSummary = false;
    }
    if (!hasSummary) reasons.push("missing batch summary");
    return {
      id: bound.id,
      status: reasons.length ? "malformed" : "complete",
      attempts,
      reasons,
      verdict,
    };
  });
  const bound = new Set(binding.batches.map((batch) => batch.id));
  const extra = [...byId.keys()].filter((id) => !bound.has(id)).sort();
  const needsRetry = batches.filter((status) => status.status !== "complete").map((status) => status.id);
  return {
    head: binding.head,
    manifestSha256: binding.manifestSha256,
    complete: needsRetry.length === 0 && extra.length === 0 && batches.length === binding.batchCount,
    needsRetry,
    extra,
    batches,
  };
}

/** Re-derive the plan and require complete, current, reconciled evidence. */
export function validateBatches(
  manifest: BatchManifest,
  binding: ReviewBinding,
  collection: Collection,
  reconcileDir: string,
): BatchResult {
  const reasons: string[] = [];
  if (manifestDigest(manifest) !== binding.manifestSha256) reasons.push("manifest changed since binding");
  if (manifest.base !== binding.base || manifest.head !== binding.head) {
    reasons.push("recomputed base or head does not match the binding");
  }
  if (manifest.batchCount !== binding.batchCount) reasons.push("batch count changed since binding");
  const byId = new Map(manifest.batches.map((batch) => [batch.id, batch]));
  for (const bound of binding.batches) {
    const batch = byId.get(bound.id);
    if (!batch || batch.bytes !== bound.bytes || batch.sha256 !== bound.sha256) {
      reasons.push(`batch ${bound.id} changed since binding`);
    }
  }
  if (collection.head !== binding.head || collection.manifestSha256 !== binding.manifestSha256) {
    reasons.push("collection is stale");
  }
  if (!collection.complete) {
    reasons.push("batch evidence is incomplete");
    for (const status of collection.batches) {
      if (status.status !== "complete") reasons.push(`batch ${status.id} ${status.status}: ${status.reasons.join("; ")}`);
    }
    for (const id of collection.extra) reasons.push(`unexpected batch evidence: ${id}`);
  }

  let reconcile: Record<string, unknown> | null = null;
  try {
    reconcile = JSON.parse(readFileSync(join(reconcileDir, "reconcile.json"), "utf8")) as Record<string, unknown>;
  } catch {
    reasons.push("missing or malformed reconciliation");
  }
  let reconcileBody = "";
  try {
    reconcileBody = readFileSync(join(reconcileDir, "reconcile.md"), "utf8").trim();
  } catch {
    reconcileBody = "";
  }
  if (!reconcileBody) reasons.push("empty reconciliation summary");
  if (reconcile) {
    if (reconcile.head !== binding.head) reasons.push("reconciliation is stale");
    if (reconcile.manifestSha256 !== binding.manifestSha256) reasons.push("reconciliation names another manifest");
    if (!VERDICTS.has(String(reconcile.verdict))) reasons.push("invalid reconciliation verdict");
    if (!Array.isArray(reconcile.findings)) reasons.push("reconciliation findings must be an array");
    const reported = Array.isArray(reconcile.batches) ? reconcile.batches : [];
    const ids = reported.map((entry) => (entry as { id?: unknown })?.id);
    if (ids.length !== binding.batchCount || new Set(ids).size !== ids.length) {
      reasons.push("reconciliation does not cover each batch exactly once");
    }
    for (const batch of collection.batches) {
      const entry = reported.find((item) => (item as { id?: unknown })?.id === batch.id) as
        | { verdict?: unknown; disposition?: unknown }
        | undefined;
      if (!entry || entry.verdict !== batch.verdict || typeof entry.disposition !== "string" || !entry.disposition.trim()) {
        reasons.push(`reconciliation did not account for ${batch.id}`);
      }
    }
  }
  return {
    complete: reasons.length === 0,
    verdict: !reasons.length && reconcile?.verdict === "approve" ? "approve" : "refuse",
    reasons,
  };
}

function readOptional(file: string): string {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Recompute the manifest and collection outside the review workspaces. */
export function verifyPublication(head: string, context: string, artifact: string): PublicationResult {
  const incomplete = (reason: string): PublicationResult => ({ complete: false, verdict: "refuse", reasons: [reason] });
  try {
    if (readOptional(join(artifact, "mode")).trim() !== "batched") return incomplete("missing runner-bound batch mode");
    const capture = JSON.parse(readFileSync(join(context, "pr.json"), "utf8"));
    if (capture.headRefOid !== head) return incomplete("captured head differs from the publication head");
    const manifest = planBatches(capture.baseRefOid, head, readFileSync(join(context, "diff.patch"), "utf8"));
    if (!manifest.batched) return incomplete("the capture does not require batch review");
    const binding = bindManifest(manifest, head);
    if (JSON.stringify(binding) !== JSON.stringify(JSON.parse(readFileSync(join(artifact, "binding.json"), "utf8")))) {
      return incomplete("recomputed plan differs from the runner binding");
    }
    const evidence = join(artifact, "evidence");
    const collection = collectEvidence(binding, evidence);
    return { ...validateBatches(manifest, binding, collection, evidence), base: manifest.base, head };
  } catch {
    return incomplete("missing or malformed runner-bound batch evidence");
  }
}

function main(): void {
  const [command, ...args] = process.argv.slice(2);
  if (command === "plan" && args.length === 3) {
    const [prFile, diffFile, outDir] = args;
    const prText = readFileSync(prFile, "utf8");
    const pr = JSON.parse(prText) as { baseRefOid: string; headRefOid: string };
    if (!SHA.test(pr.baseRefOid) || !SHA.test(pr.headRefOid)) throw new Error("PR capture is missing base/head");
    writePlan(pr.baseRefOid, pr.headRefOid, prText, readFileSync(diffFile, "utf8"), outDir);
  } else if (command === "bind" && args.length === 3) {
    const [manifestFile, head, outFile] = args;
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as BatchManifest;
    writeFileSync(outFile, `${JSON.stringify(bindManifest(manifest, head), null, 2)}\n`);
  } else if (command === "collect" && args.length === 3) {
    const [bindingFile, evidenceDir, outFile] = args;
    const binding = JSON.parse(readFileSync(bindingFile, "utf8")) as ReviewBinding;
    writeFileSync(outFile, `${JSON.stringify(collectEvidence(binding, evidenceDir), null, 2)}\n`);
  } else if (command === "validate" && args.length === 5) {
    const [manifestFile, bindingFile, collectionFile, reconcileDir, outFile] = args;
    const result = validateBatches(
      JSON.parse(readFileSync(manifestFile, "utf8")) as BatchManifest,
      JSON.parse(readFileSync(bindingFile, "utf8")) as ReviewBinding,
      JSON.parse(readFileSync(collectionFile, "utf8")) as Collection,
      reconcileDir,
    );
    writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  } else if (command === "verify" && args.length === 4) {
    const [head, context, artifact, outFile] = args;
    writeFileSync(outFile, `${JSON.stringify(verifyPublication(head, context, artifact))}\n`);
  } else {
    throw new Error("Usage: review-batches.ts plan|bind|collect|validate|verify ...");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
