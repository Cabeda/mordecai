import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EXPERT_RESULT_LIMITS, EXPERT_RESULT_SCHEMA, fromLegacyDailyFinding, legacyDailyToResults, parseExpertResults,
  sanitizeLine, sanitizeText, validateExpertResult,
} from "../scripts/factory/expert-result.mjs";

const finding = (over: Record<string, unknown> = {}) => ({
  id: "f1",
  title: "Race on last spot",
  severity: "high",
  blocking: false,
  evidence: [{ path: "src/a.ts", line: 12, quote: "await accept()" }],
  fingerprint: "qa:src/a.ts:race",
  ...over,
});
const result = (over: Record<string, unknown> = {}) => ({
  expert: "qa",
  source: "builtin",
  input: { kind: "snapshot", head: "abc1234" },
  status: "completed",
  findings: [finding()],
  ...over,
});
const errorsOf = (value: unknown): string[] => {
  const verdict = validateExpertResult(value);
  assert.equal(verdict.ok, false, "expected the document to be rejected");
  return verdict.ok ? [] : verdict.errors;
};

test("schema is exported and names the contract", () => {
  assert.deepEqual(EXPERT_RESULT_SCHEMA.required, ["expert", "source", "input", "status", "findings"]);
  assert.equal(EXPERT_RESULT_SCHEMA.properties.findings.maxItems, 50);
  assert.equal(EXPERT_RESULT_SCHEMA.properties.findings.items.properties.title.maxLength, 200);
});

test("a complete result is accepted and returned normalized", () => {
  const verdict = validateExpertResult(result({
    source: "custom", sourceHash: `sha256:${"a".repeat(64)}`,
    input: { kind: "pullRequest", head: "abc1234", patchId: "def5678" },
    findings: [finding({
      summary: "Two accepts race.",
      evidence: [{ path: "src/a.ts", line: 12 }, { command: "npm test", output: "1 failing" }],
      acceptance: ["A concurrent accept leaves one success"],
      autonomy: { door: "two-way", rollback: "revert", decisions: [] },
      confidence: "high", cost: "S", extra: "dropped",
    })],
  }));
  assert.equal(verdict.ok, true);
  if (verdict.ok) {
    assert.equal(verdict.value.findings[0].extra, undefined);
    assert.equal(verdict.value.findings[0].cost, "S");
  }
});

test("a quiet run (completed, no findings), failed and skipped results are valid", () => {
  assert.equal(validateExpertResult(result({ findings: [] })).ok, true);
  assert.equal(validateExpertResult(result({ status: "failed", reason: "timeout", findings: [] })).ok, true);
  assert.equal(validateExpertResult(result({ status: "skipped", findings: [] })).ok, true);
});

test("structural problems are rejected with the offending path", () => {
  assert.match(errorsOf(null)[0], /expected an object/);
  assert.ok(errorsOf(result({ source: "plugin" })).some((e) => e.startsWith("source:")));
  assert.ok(errorsOf(result({ status: "done" })).some((e) => e.startsWith("status:")));
  assert.ok(errorsOf(result({ input: { kind: "pullRequest" } })).some((e) => e.startsWith("input.head:")));
  assert.ok(errorsOf(result({ source: "custom" })).some((e) => e.startsWith("sourceHash:")));
  assert.ok(errorsOf(result({ findings: [finding({ severity: "P1" })] })).some((e) => e.startsWith("findings[0].severity:")));
  assert.ok(errorsOf(result({ findings: [finding({ blocking: "no" })] })).some((e) => e.startsWith("findings[0].blocking:")));
  assert.ok(errorsOf(result({ findings: [finding({ evidence: [] })] })).some((e) => e.startsWith("findings[0].evidence:")));
  assert.ok(errorsOf(result({ findings: [finding({ fingerprint: "" })] })).some((e) => e.includes("fingerprint")));
  assert.ok(errorsOf(result({ findings: [finding({ confidence: "certain" })] })).some((e) => e.includes("confidence")));
  assert.ok(errorsOf(result({ status: "failed", findings: [finding()] })).some((e) => e.includes("must not carry findings")));
  assert.ok(errorsOf(result({ findings: [finding(), finding({ fingerprint: "other" })] })).some((e) => e.includes("duplicate id")));
});

test("evidence entries carry exactly one of path or command", () => {
  assert.ok(errorsOf(result({ findings: [finding({ evidence: [{ path: "a.ts", command: "ls" }] })] })).some((e) => e.includes("exactly one")));
  assert.ok(errorsOf(result({ findings: [finding({ evidence: [{ line: 3 }] })] })).some((e) => e.includes("exactly one")));
});

test("paths must be repo-relative", () => {
  for (const path of ["/etc/passwd", "../secret", "src/../../x", "src//a.ts", "./a.ts", "src\\a.ts", "C:/x", ""]) {
    assert.ok(errorsOf(result({ findings: [finding({ evidence: [{ path }] })] })).length > 0, `rejects ${JSON.stringify(path)}`);
  }
  assert.ok(errorsOf(result({ findings: [finding({ files: ["../x"] })] })).some((e) => e.includes("files")));
  assert.equal(validateExpertResult(result({ findings: [finding({ evidence: [{ path: "docs/a b.md" }] })] })).ok, true);
});

test("caps are enforced", () => {
  const { findings, title, summary, quote, evidence } = EXPERT_RESULT_LIMITS;
  const many = Array.from({ length: findings + 1 }, (_, i) => finding({ id: `f${i}`, fingerprint: `fp${i}` }));
  assert.ok(errorsOf(result({ findings: many })).some((e) => e.includes(`${findings} findings`)));
  const fifty = Array.from({ length: findings }, (_, i) => finding({ id: `f${i}`, fingerprint: `fp${i}` }));
  assert.equal(validateExpertResult(result({ findings: fifty })).ok, true);
  assert.ok(errorsOf(result({ findings: [finding({ title: "x".repeat(title + 1) })] })).some((e) => e.includes("title")));
  assert.ok(errorsOf(result({ findings: [finding({ summary: "x".repeat(summary + 1) })] })).some((e) => e.includes("summary")));
  assert.ok(errorsOf(result({ findings: [finding({ evidence: [{ path: "a.ts", quote: "x".repeat(quote + 1) }] })] })).some((e) => e.includes("quote")));
  const tooMuch = Array.from({ length: evidence + 1 }, (_, i) => ({ path: `a${i}.ts` }));
  assert.ok(errorsOf(result({ findings: [finding({ evidence: tooMuch })] })).some((e) => e.includes("evidence")));
});

test("sanitizeText strips factory markers and any other HTML comment", () => {
  assert.equal(sanitizeText("a <!-- factory:reviewed:abc --> b", 100), "a  b");
  assert.equal(sanitizeText("x<!-- note -->y", 100), "xy");
  assert.equal(sanitizeText("x<!--\nfactory:daily-finding:00\n-->y", 100), "xy");
  // Removing the inner comment must not splice a new one together.
  assert.doesNotMatch(sanitizeText("<!<!---->-- factory:x -->", 100), /<!--/);
  assert.doesNotMatch(sanitizeText("<<!--!-- factory:x -->", 100), /<!--/);
  assert.doesNotMatch(sanitizeText("<!-\u001b[0m- factory:x -->", 100), /<!--/);
  assert.doesNotMatch(sanitizeText("<!-\u0000- factory:x -->", 100), /<!--/);
  // An unterminated comment cannot swallow the text that follows it.
  assert.doesNotMatch(sanitizeText("<!-- factory:x never closed", 100), /<!--/);
});

test("sanitizeText removes comments until none are left, whatever the splicing", () => {
  assert.equal(sanitizeText("<!<!----", 100), "");
  assert.equal(sanitizeText("x<!<!----y", 100), "xy");
  // Deterministic fuzz (mulberry32): no input over this alphabet may leave an opener behind.
  let seed = 0x9e3779b9;
  const next = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = ["<", "!", "-", ">", " ", "a"];
  for (let i = 0; i < 2000; i += 1) {
    const length = 1 + Math.floor(next() * 24);
    let input = "";
    for (let j = 0; j < length; j += 1) input += alphabet[Math.floor(next() * alphabet.length)];
    assert.doesNotMatch(sanitizeText(input, 200), /<!--/, JSON.stringify(input));
  }
});

test("sanitizeText and sanitizeLine neutralize a mention that starts with a digit", () => {
  assert.equal(sanitizeText("ping @1234user", 100), "ping @\u200b1234user");
  assert.equal(sanitizeLine("ping @1234user", 100), "ping @\u200b1234user");
  assert.equal(sanitizeText("@_x", 100), "@\u200b_x");
});

test("sanitizeText strips ANSI and control characters but keeps newlines", () => {
  assert.equal(sanitizeText("\u001b[31mred\u001b[0m\u0007 ok\nline2\u0000", 100), "red ok\nline2");
  assert.equal(sanitizeText("a\u202eb\u200bc", 100), "abc");
});

test("sanitizeText neutralizes user and team mentions", () => {
  const out = sanitizeText("ping @Cabeda and @org/team, mail a@b.io", 200);
  assert.doesNotMatch(out, /@(?=[A-Za-z])/);
  assert.match(out, /@\u200bCabeda/);
  assert.match(out, /@\u200borg\/team/);
});

test("sanitizeText caps the length, mentions included", () => {
  assert.equal(sanitizeText("x".repeat(500), 100).length, 100);
  assert.ok(sanitizeText("@a".repeat(300), 100).length <= 100);
  assert.equal(sanitizeText("short", 100), "short");
  assert.equal(sanitizeText(undefined as unknown as string, 10), "");
});

test("validation sanitizes every text field it returns", () => {
  const verdict = validateExpertResult(result({
    notes: "see <!-- factory:x --> @team",
    findings: [finding({
      title: "Bad <!-- factory:reviewed:1 -->title\nsecond line",
      summary: "cc @Cabeda",
      evidence: [{ path: "a.ts", quote: "<!-- factory:y -->quote" }, { command: "echo \u001b[31mhi", output: "@owner" }],
      acceptance: ["do <!-- hidden --> it"],
    })],
  }));
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  const dump = JSON.stringify(verdict.value);
  assert.doesNotMatch(dump, /<!--/);
  assert.doesNotMatch(dump, /@(?=[A-Za-z])/);
  assert.equal(verdict.value.findings[0].title, "Bad title second line");
});

test("a field that sanitizes to nothing is rejected where text is required", () => {
  assert.ok(errorsOf(result({ findings: [finding({ title: "<!-- factory:x -->" })] })).some((e) => e.includes("empty after sanitization")));
});

const legacy = (over: Record<string, unknown> = {}) => ({
  role: "qa", severity: "P1", confidence: "high", cost: "S", pillar: "simple-to-run",
  title: "Keep the February game in month-end feeds",
  summary: "A monthly series anchored on the 31st skips February.",
  whyNow: "The recurrence path now schedules it.",
  evidence: ["src/lib/calendar.ts:95 — serialization must match recurrence"],
  repro: ["Subscribe to a January 31 monthly series"],
  acceptance: ["A regression test expands January 31 to February 28"],
  tradeoffs: "Calendar clients differ.",
  blastRadius: "Calendar serialization.",
  files: ["src/lib/calendar.ts"],
  autonomy: { door: "two-way", rollback: "Revert", effects: "none", decisions: [] },
  fingerprint: "qa:src/lib/calendar.ts:month-end",
  ...over,
});

test("legacy daily finding maps field by field", () => {
  const mapped = fromLegacyDailyFinding(legacy());
  assert.equal(mapped.severity, "high");
  assert.equal(mapped.blocking, false);
  assert.deepEqual(mapped.evidence, [{ path: "src/lib/calendar.ts", line: 95, quote: "serialization must match recurrence" }]);
  assert.deepEqual(mapped.files, ["src/lib/calendar.ts"]);
  assert.ok(mapped.details.some((d: { label: string }) => d.label === "Trade-offs"));
  assert.equal(mapped.fingerprint, "qa:src/lib/calendar.ts:month-end");
  assert.equal(fromLegacyDailyFinding(legacy({ severity: "P0" })).severity, "critical");
  assert.equal(fromLegacyDailyFinding(legacy({ severity: "P3" })).severity, "low");
  assert.deepEqual(
    fromLegacyDailyFinding(legacy({ evidence: ["measured p95 3.2s", "src/a.ts"] })).evidence,
    [{ command: "observation", output: "measured p95 3.2s" }, { path: "src/a.ts" }],
  );
});

test("legacy output (object, array and results wrapper) validates through parseExpertResults", () => {
  const legacyObject = { findings: [legacy(), legacy({ role: "ux", fingerprint: "ux:a" })], notes: "checked X" };
  const fromObject = parseExpertResults(legacyObject, { head: "abc1234" });
  assert.deepEqual(fromObject.invalid, []);
  assert.deepEqual(fromObject.results.map((r: { expert: string }) => r.expert).sort(), ["qa", "ux"]);
  assert.equal(fromObject.results[0].input.head, "abc1234");

  const fromArray = parseExpertResults([legacy()], { head: "abc1234" });
  assert.equal(fromArray.results.length, 1);

  const wrapped = parseExpertResults({ results: [result(), result({ expert: "ux", findings: [] })] });
  assert.equal(wrapped.results.length, 2);

  const mixed = parseExpertResults([result(), legacy({ role: "sre", fingerprint: "sre:a" })], { head: "abc1234" });
  assert.deepEqual(mixed.results.map((r: { expert: string }) => r.expert).sort(), ["qa", "sre"]);
});

test("legacy mapping invents nothing: a finding without a fingerprint is invalid", () => {
  const { fingerprint: _drop, ...noFingerprint } = legacy();
  const parsed = parseExpertResults({ findings: [noFingerprint] });
  assert.equal(parsed.results.length, 0);
  assert.equal(parsed.invalid[0].expert, "qa");
  assert.ok(parsed.invalid[0].errors.some((e: string) => e.includes("fingerprint")));
});

test("parseExpertResults reports each invalid result and keeps the valid ones", () => {
  const parsed = parseExpertResults({ results: [result(), result({ expert: "security", status: "bogus" }), "nope"] });
  assert.equal(parsed.results.length, 1);
  assert.deepEqual(parsed.invalid.map((i: { expert: string }) => i.expert), ["security", "unknown"]);
  assert.equal(parseExpertResults("text").invalid.length, 1);
});

test("legacyDailyToResults groups by role", () => {
  const results = legacyDailyToResults([legacy(), legacy({ fingerprint: "qa:2" }), legacy({ role: "ux", fingerprint: "ux:1" })]);
  assert.equal(results.length, 2);
  assert.equal(results.find((r) => r.expert === "qa")?.findings.length, 2);
});
