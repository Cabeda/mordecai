import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BATCH_BYTE_LIMIT,
  bindManifest,
  collectEvidence,
  manifestDigest,
  planBatches,
  validateBatches,
  writePlan,
  type BatchManifest,
  type Collection,
  type ReviewBinding,
} from "../scripts/factory/review-batches.ts";

const cli = fileURLToPath(new URL("../scripts/factory/review-batches.ts", import.meta.url));
const publisher = fileURLToPath(new URL("../scripts/factory/review-publication.ts", import.meta.url));
const base = "0".repeat(40);
const head = "1".repeat(40);
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function section(path: string, addedLines: string[]): string {
  const hunkHeader = [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,0 +1,${addedLines.length} @@`,
  ].join("\n") + "\n";
  return hunkHeader + addedLines.map((line) => `+${line}\n`).join("");
}

function fixture(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-batches-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(...args: string[]): void {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(result.status, 0, `${args[0]} failed: ${result.stderr}`);
}

/** Author one plausible, complete evidence set from a trusted binding. */
function evidence(binding: ReviewBinding, dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const batch of binding.batches) {
    writeFileSync(join(dir, `batch-${batch.id}.json`), JSON.stringify({
      batch: batch.id, head: binding.head, bytes: batch.bytes, sha256: batch.sha256,
      verdict: "approve", findings: [],
    }));
    writeFileSync(join(dir, `batch-${batch.id}.md`), `Batch ${batch.id} reviewed the patch with no blockers.\n`);
    writeFileSync(join(dir, `batch-${batch.id}-attempts`), "1");
  }
  writeFileSync(join(dir, "reconcile.json"), JSON.stringify({
    head: binding.head,
    manifestSha256: binding.manifestSha256,
    batches: binding.batches.map((batch) => ({ id: batch.id, verdict: "approve", disposition: "no blockers" })),
    verdict: "approve",
    findings: [],
  }));
  writeFileSync(join(dir, "reconcile.md"), "All batches covered the full head; no blockers.\n");
  return dir;
}

test("a small diff keeps one bounded batch and the single-pass contract", () => {
  const diff = section("src/lib/auth.server.ts", ["old", "new"]);
  const manifest = planBatches(base, head, diff);
  assert.equal(manifest.batched, false);
  assert.equal(manifest.batchCount, 1);
  assert.equal(manifest.batches[0].bytes, bytes(diff));
  assert.deepEqual(manifest.batches[0].units, ["src/lib/auth.server.ts"]);
  assert.deepEqual(manifest.changedPaths, ["src/lib/auth.server.ts"]);
  assert.deepEqual(manifest.lenses, ["security", "architecture"]);
});

test("renames, binary files and hunks are all covered exactly once", () => {
  const diff = [
    "diff --git a/old.ts b/new.ts\n",
    "similarity index 100%\n",
    "rename from old.ts\n",
    "rename to new.ts\n",
    "diff --git a/img.png b/img.png\n",
    "index 1111111..2222222 100644\n",
    "Binary files a/img.png and b/img.png differ\n",
    section("code.ts", ["one", "two"]),
  ].join("");
  const manifest = planBatches(base, head, diff, 4_096);
  assert.equal(manifest.batchCount, 1);
  assert.deepEqual(manifest.batches[0].units.slice().sort(), ["code.ts", "img.png", "new.ts"]);
  assert.ok(manifest.changedPaths.includes("new.ts"));
  assert.ok(manifest.changedPaths.includes("img.png"));
});

test("batches are bounded just below and above the cap", () => {
  const below = section("a.ts", ["y".repeat(3_400)]);
  const belowPlan = planBatches(base, head, below, 4_096);
  assert.equal(belowPlan.batched, false);
  assert.equal(belowPlan.batchCount, 1);
  assert.ok(belowPlan.batches[0].bytes <= 4_096);

  const above = below + section("b.ts", ["z".repeat(1_000)]);
  const abovePlan = planBatches(base, head, above, 4_096);
  assert.equal(abovePlan.batched, true);
  assert.ok(abovePlan.batchCount >= 2);
  assert.ok(abovePlan.batches.every((batch) => batch.bytes <= 4_096));
});

test("one hunk or line larger than a batch is split but fully covered", () => {
  const line = "x".repeat(20_000);
  const diff = section("giant.ts", [line]);
  const manifest = planBatches(base, head, diff, 4_096);
  assert.ok(manifest.batchCount > 1);
  assert.ok(manifest.batches.every((batch) => batch.bytes <= 4_096));
  assert.ok(manifest.batches.every((batch) => batch.units.includes("giant.ts")));
});

test("the 2 MB planner-to-publication path runs as a CLI sequence and keeps descriptors", (context) => {
  const dir = fixture(context);
  const prFile = join(dir, "pr.json");
  const diffFile = join(dir, "diff.patch");
  const diff = [1, 2, 3, 4].map((n) => section(`big${n}.ts`, ["x".repeat(500_000)])).join("");
  assert.ok(bytes(diff) > BATCH_BYTE_LIMIT * 3);
  writeFileSync(prFile, JSON.stringify({ number: 140, headRefOid: head, baseRefOid: base }));
  writeFileSync(diffFile, diff);

  // plan → bind → collect → validate, each an independent Node 24 CLI call.
  run("plan", prFile, diffFile, join(dir, "batches"));
  const manifestText = readFileSync(join(dir, "batches", "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText) as BatchManifest;
  assert.equal(manifest.batched, true);
  assert.ok(manifest.batchCount >= 4);
  assert.ok(bytes(manifestText) <= 32_768);
  assert.ok(!manifestText.includes("x".repeat(1_000)), "manifest must not duplicate patch text");
  const patches = manifest.batches.map((batch) => readFileSync(join(dir, "batches", `${batch.id}.patch`), "utf8"));
  assert.equal(patches.join(""), diff, "the batches cover the exact diff");
  for (let index = 0; index < patches.length; index += 1) {
    assert.equal(bytes(patches[index]), manifest.batches[index].bytes);
    assert.ok(bytes(patches[index]) <= BATCH_BYTE_LIMIT);
  }

  mkdirSync(join(dir, "art"));
  run("bind", join(dir, "batches", "manifest.json"), head, join(dir, "art", "binding.json"));
  const binding = JSON.parse(readFileSync(join(dir, "art", "binding.json"), "utf8")) as ReviewBinding;
  assert.deepEqual(binding.batches, manifest.batches.map(({ id, bytes: size, sha256 }) => ({ id, bytes: size, sha256 })));
  assert.equal(binding.manifestSha256, manifestDigest(manifest));

  const evidenceDir = evidence(binding, join(dir, "art", "evidence"));
  run("collect", join(dir, "art", "binding.json"), evidenceDir, join(dir, "art", "collection.json"));
  const collection = JSON.parse(readFileSync(join(dir, "art", "collection.json"), "utf8")) as Collection;
  assert.equal(collection.complete, true);
  assert.deepEqual(collection.needsRetry, []);
  assert.equal(collection.batches.length, manifest.batchCount);
  assert.ok(collection.batches.every((batch) => batch.attempts === 1));

  run("validate", join(dir, "batches", "manifest.json"), join(dir, "art", "binding.json"),
    join(dir, "art", "collection.json"), evidenceDir, join(dir, "art", "batch-result.json"));
  const result = JSON.parse(readFileSync(join(dir, "art", "batch-result.json"), "utf8"));
  assert.deepEqual(result, { complete: true, verdict: "approve", reasons: [] });

  // An unchanged retry with still-valid evidence produces the same result.
  run("validate", join(dir, "batches", "manifest.json"), join(dir, "art", "binding.json"),
    join(dir, "art", "collection.json"), evidenceDir, join(dir, "art", "retry.json"));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "art", "retry.json"), "utf8")), result);

  const publication = join(dir, "publication.json");
  const verify = (expectedHead: string) => {
    run("verify", expectedHead, join(dir, "batches"), join(dir, "art"), publication);
    return JSON.parse(readFileSync(publication, "utf8"));
  };
  assert.equal(verify(head).complete, false, "missing trusted mode");
  writeFileSync(join(dir, "art", "mode"), "batched\n");
  assert.deepEqual(verify(head), { ...result, base, head });

  const commandLog = join(dir, "gh-commands");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  'pr view') printf '%s\\n' "$TEST_PR";;
  'pr diff') cat "$TEST_DIFF";;
  *) printf '%s\\n' "$*" >> "$TEST_GH_LOG";;
esac
`, { mode: 0o755 });
  const output = join(dir, ".factory-review");
  mkdirSync(output);
  writeFileSync(join(output, "reconcile.md"), readFileSync(join(evidenceDir, "reconcile.md")));
  const publish = (liveBase: string, outcome = "success", comments: Array<{ body: string; author: { login: string }; createdAt: string }> = []) => {
    writeFileSync(commandLog, "");
    writeFileSync(join(output, "agent-outcome"), outcome);
    const application = spawnSync(process.execPath, [publisher], {
      cwd: dir, encoding: "utf8", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_DIFF: diffFile,
        TEST_GH_LOG: commandLog, TEST_PR: JSON.stringify({
          headRefOid: head, baseRefOid: liveBase, state: "OPEN", isDraft: false, isCrossRepository: false,
          comments, reviews: [],
        }),
        PR: "1", EXPECTED_HEAD: head, GITHUB_REPOSITORY: "example/sample", GITHUB_RUN_ID: "2",
        FACTORY_REVIEW_KEY: "test-key-not-for-live-use-00000000", REVIEW_BATCH_RESULT_FILE: publication,
      },
    });
    return { status: application.status, log: readFileSync(commandLog, "utf8") };
  };
  const approval = publish(base);
  assert.equal(approval.status, 0);
  assert.match(approval.log, /factory:verdict:approve/);
  assert.match(approval.log, /conclusion=success/);
  const signedApproval = approval.log.match(/<!-- factory:reviewed:[^>]+-->/)?.[0];
  assert.ok(signedApproval);
  for (const failed of [publish("3".repeat(40)), publish(base, "failure")]) {
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.log, /pr comment|factory:reviewed|conclusion=success/);
    assert.match(failed.log, /output\[title\]=Review did not complete/);
  }

  writeFileSync(publication, JSON.stringify({ ...result, verdict: "refuse", base, head }));
  const refusal = publish(base);
  assert.equal(refusal.status, 0, "the publishing job succeeded");
  assert.match(refusal.log, /factory:verdict:refuse/);
  assert.match(refusal.log, /conclusion=failure/, "the required review check still blocks merge");

  assert.equal(verify("2".repeat(40)).complete, false, "head changed since capture");
  rmSync(join(evidenceDir, `batch-${manifest.batches[0].id}.json`));
  assert.equal(verify(head).complete, false, "publisher recomputes coverage from the evidence");
  const incomplete = publish(base);
  assert.equal(incomplete.status, 1);
  assert.doesNotMatch(incomplete.log, /pr comment|factory:reviewed|conclusion=success/);
  const repeated = publish(base, "failure", [{
    body: `Reviewed.\n\n<!-- factory:verdict:approve -->\n${signedApproval}`,
    author: { login: "mordecai-factory[bot]" },
    createdAt: "2026-12-22T18:14:28Z",
  }]);
  assert.equal(repeated.status, 0);
  assert.match(repeated.log, /conclusion=success/);
  assert.doesNotMatch(repeated.log, /pr comment/);
});

test("missing, duplicate and malformed batch evidence needs a retry and cannot approve", (context) => {
  const dir = fixture(context);
  const diff = section("a.ts", ["a".repeat(2_500)]) + section("b.ts", ["b".repeat(2_500)]);
  const manifest = writePlan(base, head, JSON.stringify({ number: 1, headRefOid: head, baseRefOid: base }), diff, join(dir, "plan"), 4_096);
  assert.equal(manifest.batchCount, 2);
  const binding = bindManifest(manifest, head);

  const missing = join(dir, "missing");
  mkdirSync(missing);
  writeFileSync(join(missing, `batch-${manifest.batches[0].id}.json`), JSON.stringify({
    batch: manifest.batches[0].id, head, bytes: manifest.batches[0].bytes,
    sha256: manifest.batches[0].sha256, verdict: "approve", findings: [],
  }));
  writeFileSync(join(missing, `batch-${manifest.batches[0].id}.md`), "first batch reviewed\n");
  const missingCollection = collectEvidence(binding, missing);
  assert.equal(missingCollection.complete, false);
  assert.deepEqual(missingCollection.needsRetry, [manifest.batches[1].id]);

  const good = evidence(binding, join(dir, "good"));
  // An extra file claims a batch already accounted for under its canonical name.
  writeFileSync(join(good, "batch-b9999.json"), JSON.stringify({
    batch: manifest.batches[1].id, head, bytes: manifest.batches[1].bytes,
    sha256: manifest.batches[1].sha256, verdict: "refuse", findings: [],
  }));
  const duplicate = collectEvidence(binding, good);
  assert.equal(duplicate.complete, false);
  assert.deepEqual(duplicate.extra, ["b9999"]);

  const malformed = evidence(binding, join(dir, "malformed"));
  writeFileSync(join(malformed, `batch-${manifest.batches[0].id}.json`), "{not json");
  const malformedCollection = collectEvidence(binding, malformed);
  assert.equal(malformedCollection.complete, false);
  assert.equal(malformedCollection.batches[0].status, "malformed");

  const wrongHead = evidence(binding, join(dir, "wrong-head"));
  writeFileSync(join(wrongHead, `batch-${manifest.batches[0].id}.json`), JSON.stringify({
    batch: manifest.batches[0].id, head: "f".repeat(40), bytes: manifest.batches[0].bytes,
    sha256: manifest.batches[0].sha256, verdict: "approve", findings: [],
  }));
  assert.equal(collectEvidence(binding, wrongHead).batches[0].status, "malformed");
});

test("a stale head, a changed manifest and a partial reconciliation stay incomplete", (context) => {
  const dir = fixture(context);
  const diff = section("a.ts", ["a".repeat(2_500)]) + section("b.ts", ["b".repeat(2_500)]);
  const manifest = writePlan(base, head, JSON.stringify({ number: 1, headRefOid: head, baseRefOid: base }), diff, join(dir, "plan"), 4_096);
  const binding = bindManifest(manifest, head);
  const good = evidence(binding, join(dir, "good"));
  const collection = collectEvidence(binding, good);
  assert.equal(collection.complete, true);

  assert.equal(validateBatches(manifest, binding, collection, good).complete, true);

  // A head update during aggregation: reconciliation still names the old head.
  const newHead = "2".repeat(40);
  const updated = { ...manifest, head: newHead };
  const stale = validateBatches(updated, bindManifest(updated, newHead), { ...collection, head: newHead }, good);
  assert.equal(stale.complete, false);
  assert.ok(stale.reasons.some((reason) => /reconciliation is stale/.test(reason)));

  // Recomputed plan no longer matches the runner-bound manifest digest.
  const changedPlan = { ...manifest, diffBytes: manifest.diffBytes + 1 };
  assert.equal(validateBatches(changedPlan, binding, collection, good).complete, false);

  // A reconciliation that omits one batch is not a complete review.
  const partial = join(dir, "partial");
  mkdirSync(partial);
  const reconcile = JSON.parse(readFileSync(join(good, "reconcile.json"), "utf8")) as Record<string, unknown>;
  reconcile.batches = (reconcile.batches as unknown[]).slice(0, -1);
  writeFileSync(join(partial, "reconcile.json"), JSON.stringify(reconcile));
  writeFileSync(join(partial, "reconcile.md"), "Only one batch accounted for.\n");
  const partialResult = validateBatches(manifest, binding, collection, partial);
  assert.equal(partialResult.complete, false);
  assert.ok(partialResult.reasons.some((reason) => /exactly once/.test(reason)));
});

test("binding refuses a head other than the planned one", () => {
  const manifest = planBatches(base, head, section("a.ts", ["one"]), 4_096);
  assert.throws(() => bindManifest(manifest, "f".repeat(40)), /does not match/);
});
