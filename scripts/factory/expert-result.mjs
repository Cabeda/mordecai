/**
 * The one expert contract (docs/reference/expert-contract.md).
 *
 * Built-in and custom experts return an `ExpertResult` JSON document. This
 * module is the only place that decides whether a document is acceptable and
 * what text may reach a publisher. Model output is untrusted: validation is
 * dependency-free and strict, and every free-text field is sanitized before it
 * is returned, so a renderer can interpolate `value` without further cleaning.
 *
 * Also maps the daily skill's historical finding shape (`role`, `P0`-`P3`,
 * string evidence) onto the contract so old orchestrator output still validates.
 */
import { createHash } from "node:crypto";

export const EXPERT_RESULT_LIMITS = Object.freeze({
  findings: 50,
  title: 200,
  summary: 4000,
  quote: 1000,
  evidence: 20,
  command: 1000,
  output: 4000,
  path: 500,
  listItem: 500,
  listItems: 20,
  files: 50,
  details: 20,
  detailLabel: 40,
  detailText: 2000,
  note: 4000,
});

const L = EXPERT_RESULT_LIMITS;
export const SEVERITIES = Object.freeze(["critical", "high", "medium", "low", "info"]);
export const STATUSES = Object.freeze(["completed", "failed", "skipped"]);

const ID = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$";
const REF = "^[A-Za-z0-9._/-]{1,200}$";
const HASH = "^(sha256:)?[0-9a-f]{64}$";

const stringList = (maxItems, maxLength) => ({
  type: "array", maxItems, items: { type: "string", minLength: 1, maxLength },
});

/** JSON Schema (2020-12) for ExpertResult. `validateExpertResult` enforces the same rules and more (see docs). */
export const EXPERT_RESULT_SCHEMA = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://github.com/Cabeda/mordecai/schemas/expert-result.json",
  title: "ExpertResult",
  type: "object",
  required: ["expert", "source", "input", "status", "findings"],
  properties: {
    expert: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
    source: { enum: ["builtin", "custom"] },
    sourceHash: { type: "string", pattern: HASH },
    input: {
      type: "object",
      required: ["kind", "head"],
      properties: {
        kind: { enum: ["pullRequest", "snapshot"] },
        head: { type: "string", pattern: REF },
        patchId: { type: "string", pattern: REF },
      },
    },
    status: { enum: [...STATUSES] },
    reason: { type: "string", maxLength: 1000 },
    notes: { type: "string", maxLength: L.note },
    findings: {
      type: "array",
      maxItems: L.findings,
      items: {
        type: "object",
        required: ["id", "title", "severity", "blocking", "evidence", "fingerprint"],
        properties: {
          id: { type: "string", pattern: ID },
          title: { type: "string", minLength: 1, maxLength: L.title },
          severity: { enum: [...SEVERITIES] },
          blocking: { type: "boolean" },
          summary: { type: "string", maxLength: L.summary },
          evidence: {
            type: "array", minItems: 1, maxItems: L.evidence,
            items: {
              oneOf: [
                {
                  type: "object", required: ["path"], additionalProperties: false,
                  properties: {
                    path: { type: "string", minLength: 1, maxLength: L.path, description: "Repo-relative; no `..`, no leading `/`." },
                    line: { type: "integer", minimum: 1 },
                    quote: { type: "string", maxLength: L.quote },
                  },
                },
                {
                  type: "object", required: ["command"], additionalProperties: false,
                  properties: {
                    command: { type: "string", minLength: 1, maxLength: L.command },
                    output: { type: "string", maxLength: L.output },
                  },
                },
              ],
            },
          },
          acceptance: stringList(L.listItems, L.listItem),
          fingerprint: { type: "string", minLength: 1, maxLength: 200 },
          autonomy: {
            type: "object", required: ["door"],
            properties: {
              door: { enum: ["one-way", "two-way"] },
              rollback: { type: "string", maxLength: 1000 },
              effects: { type: "string", maxLength: 1000 },
              decisions: stringList(L.listItems, L.listItem),
            },
          },
          confidence: { enum: ["high", "medium", "low"] },
          cost: { enum: ["S", "M", "L"] },
          files: { ...stringList(L.files, L.path), description: "Repo-relative paths a fix would touch." },
          repro: stringList(L.listItems, L.listItem),
          details: {
            type: "array", maxItems: L.details,
            items: {
              type: "object", required: ["label", "text"],
              properties: {
                label: { type: "string", minLength: 1, maxLength: L.detailLabel },
                text: { type: "string", minLength: 1, maxLength: L.detailText },
              },
            },
          },
        },
      },
    },
  },
  if: { properties: { source: { const: "custom" } } },
  then: { required: ["sourceHash"] },
});

// ---------------------------------------------------------------------------
// Sanitizing
// ---------------------------------------------------------------------------

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
// Keeps \n and \t. Bidi overrides, zero-width and BOM characters are dropped too.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const ZWSP = "\u200b";

/**
 * Make untrusted text safe to publish: no hidden HTML comments (so no forged
 * `<!-- factory:... -->` markers), no terminal escapes or control characters,
 * and no live @-mentions. Then cap the length (the result never exceeds it).
 * @param {unknown} s
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeText(s, maxLength = L.summary) {
  let t = typeof s === "string" ? s : s === undefined || s === null ? "" : String(s);
  t = t.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(CONTROL, "");
  // Removing one comment can splice its neighbours into a new one: repeat.
  let previous;
  do {
    previous = t;
    t = t.replace(/<!--[\s\S]*?--!?>/g, "").replace(/<!--/g, "");
  } while (t !== previous);
  t = t.replace(/@(?=[A-Za-z0-9_])/g, `@${ZWSP}`);
  if (t.length > maxLength) {
    let cut = Math.max(0, maxLength - 1);
    const code = t.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // do not split a surrogate pair
    t = `${t.slice(0, cut)}…`;
  }
  return t.trim();
}

/**
 * Single-line variant for titles and labels.
 * @param {unknown} s
 * @param {number} maxLength
 * @returns {string}
 */
export function sanitizeLine(s, maxLength) {
  return sanitizeText(s, maxLength * 4).replace(/\s+/g, " ").trim().slice(0, maxLength);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Repo-relative, forward-slash, no `..`, no leading `/`, no drive letters. */
export function isSafeRepoPath(path) {
  return typeof path === "string" && path.length > 0 && path.length <= L.path &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f\\]/.test(path) && !path.startsWith("/") && !/^[A-Za-z]:/.test(path) &&
    !path.split("/").some((part) => part === "" || part === "." || part === "..");
}

/**
 * @param {unknown} value
 * @returns {{ ok: true, value: any } | { ok: false, errors: string[] }}
 */
export function validateExpertResult(value) {
  /** @type {string[]} */
  const errors = [];
  const fail = (path, message) => { errors.push(`${path}: ${message}`); };
  if (!isObject(value)) return { ok: false, errors: ["$: expected an object"] };

  const oneOf = (path, v, allowed, required = true) => {
    if (v === undefined && !required) return undefined;
    if (!allowed.includes(v)) { fail(path, `expected one of ${allowed.join("|")}`); return undefined; }
    return v;
  };
  const token = (path, v, pattern, required = true) => {
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string" || !new RegExp(pattern).test(v)) { fail(path, `expected a string matching ${pattern}`); return undefined; }
    return v;
  };
  const text = (path, v, max, { required = false, line = false } = {}) => {
    if (v === undefined) { if (required) fail(path, "required"); return undefined; }
    if (typeof v !== "string") { fail(path, "expected a string"); return undefined; }
    if (v.length > max) { fail(path, `longer than ${max} characters`); return undefined; }
    const clean = line ? sanitizeLine(v, max) : sanitizeText(v, max);
    if (required && clean === "") { fail(path, "empty after sanitization"); return undefined; }
    return clean;
  };
  const list = (path, v, maxItems, maxLength) => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) { fail(path, "expected an array"); return undefined; }
    if (v.length > maxItems) { fail(path, `more than ${maxItems} items`); return undefined; }
    const out = v.map((item, i) => text(`${path}[${i}]`, item, maxLength, { required: true, line: true }));
    return out.every((item) => item !== undefined) ? out : undefined;
  };

  const out = {};
  out.expert = token("expert", value.expert, "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
  out.source = oneOf("source", value.source, ["builtin", "custom"]);
  out.sourceHash = token("sourceHash", value.sourceHash, HASH, false);
  if (out.source === "custom" && value.sourceHash === undefined) fail("sourceHash", "required for custom experts");
  out.status = oneOf("status", value.status, STATUSES);
  out.reason = text("reason", value.reason, 1000);
  out.notes = text("notes", value.notes, L.note);

  if (!isObject(value.input)) fail("input", "expected an object");
  else {
    out.input = {
      kind: oneOf("input.kind", value.input.kind, ["pullRequest", "snapshot"]),
      head: token("input.head", value.input.head, REF),
    };
    const patchId = token("input.patchId", value.input.patchId, REF, false);
    if (patchId !== undefined) out.input.patchId = patchId;
  }

  out.findings = [];
  if (!Array.isArray(value.findings)) fail("findings", "expected an array");
  else if (value.findings.length > L.findings) fail("findings", `more than ${L.findings} findings`);
  else {
    const ids = new Set();
    const fingerprints = new Set();
    value.findings.forEach((raw, i) => {
      const at = `findings[${i}]`;
      if (!isObject(raw)) { fail(at, "expected an object"); return; }
      const finding = {};
      finding.id = token(`${at}.id`, raw.id, ID);
      if (finding.id !== undefined) {
        if (ids.has(finding.id)) fail(`${at}.id`, "duplicate id");
        ids.add(finding.id);
      }
      finding.title = text(`${at}.title`, raw.title, L.title, { required: true, line: true });
      finding.severity = oneOf(`${at}.severity`, raw.severity, SEVERITIES);
      if (typeof raw.blocking !== "boolean") fail(`${at}.blocking`, "expected a boolean");
      else finding.blocking = raw.blocking;
      const summary = text(`${at}.summary`, raw.summary, L.summary);
      if (summary !== undefined) finding.summary = summary;

      if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) fail(`${at}.evidence`, "expected at least one evidence entry");
      else if (raw.evidence.length > L.evidence) fail(`${at}.evidence`, `more than ${L.evidence} entries`);
      else {
        finding.evidence = raw.evidence.map((entry, j) => {
          const ep = `${at}.evidence[${j}]`;
          if (!isObject(entry)) { fail(ep, "expected an object"); return undefined; }
          const hasPath = entry.path !== undefined;
          const hasCommand = entry.command !== undefined;
          if (hasPath === hasCommand) { fail(ep, "expected exactly one of path or command"); return undefined; }
          if (hasPath) {
            if (!isSafeRepoPath(entry.path)) { fail(`${ep}.path`, "must be repo-relative with no `..`, no leading `/`"); return undefined; }
            const item = { path: entry.path };
            if (entry.line !== undefined) {
              if (!Number.isInteger(entry.line) || entry.line < 1 || entry.line > 10_000_000) fail(`${ep}.line`, "expected a positive integer");
              else item.line = entry.line;
            }
            const quote = text(`${ep}.quote`, entry.quote, L.quote);
            if (quote !== undefined) item.quote = quote;
            return item;
          }
          const command = text(`${ep}.command`, entry.command, L.command, { required: true, line: true });
          const item = { command };
          const output = text(`${ep}.output`, entry.output, L.output);
          if (output !== undefined) item.output = output;
          return item;
        });
      }

      const acceptance = list(`${at}.acceptance`, raw.acceptance, L.listItems, L.listItem);
      if (acceptance !== undefined) finding.acceptance = acceptance;
      const fingerprint = raw.fingerprint;
      // eslint-disable-next-line no-control-regex
      if (typeof fingerprint !== "string" || !/^[^\u0000-\u001f\u007f<>]{1,200}$/.test(fingerprint) || fingerprint.trim() === "") {
        fail(`${at}.fingerprint`, "expected 1-200 printable characters without < or >");
      } else {
        finding.fingerprint = fingerprint;
        if (fingerprints.has(fingerprint)) fail(`${at}.fingerprint`, "duplicate fingerprint");
        fingerprints.add(fingerprint);
      }

      if (raw.autonomy !== undefined) {
        if (!isObject(raw.autonomy)) fail(`${at}.autonomy`, "expected an object");
        else {
          const autonomy = { door: oneOf(`${at}.autonomy.door`, raw.autonomy.door, ["one-way", "two-way"]) };
          const rollback = text(`${at}.autonomy.rollback`, raw.autonomy.rollback, 1000);
          if (rollback !== undefined) autonomy.rollback = rollback;
          const effects = text(`${at}.autonomy.effects`, raw.autonomy.effects, 1000);
          if (effects !== undefined) autonomy.effects = effects;
          const decisions = list(`${at}.autonomy.decisions`, raw.autonomy.decisions, L.listItems, L.listItem);
          if (decisions !== undefined) autonomy.decisions = decisions;
          finding.autonomy = autonomy;
        }
      }
      const confidence = oneOf(`${at}.confidence`, raw.confidence, ["high", "medium", "low"], false);
      if (confidence !== undefined) finding.confidence = confidence;
      const cost = oneOf(`${at}.cost`, raw.cost, ["S", "M", "L"], false);
      if (cost !== undefined) finding.cost = cost;

      if (raw.files !== undefined) {
        if (!Array.isArray(raw.files) || raw.files.length > L.files) fail(`${at}.files`, `expected an array of at most ${L.files} paths`);
        else if (!raw.files.every(isSafeRepoPath)) fail(`${at}.files`, "every path must be repo-relative with no `..`, no leading `/`");
        else finding.files = [...raw.files];
      }
      const repro = list(`${at}.repro`, raw.repro, L.listItems, L.listItem);
      if (repro !== undefined) finding.repro = repro;
      if (raw.details !== undefined) {
        if (!Array.isArray(raw.details) || raw.details.length > L.details) fail(`${at}.details`, `expected an array of at most ${L.details} entries`);
        else {
          finding.details = raw.details.map((entry, j) => {
            if (!isObject(entry)) { fail(`${at}.details[${j}]`, "expected an object"); return undefined; }
            const label = text(`${at}.details[${j}].label`, entry.label, L.detailLabel, { required: true, line: true });
            const body = text(`${at}.details[${j}].text`, entry.text, L.detailText, { required: true });
            return label === undefined || body === undefined ? undefined : { label, text: body };
          }).filter((entry) => entry !== undefined);
        }
      }
      out.findings.push(finding);
    });
  }

  if ((out.status === "failed" || out.status === "skipped") && Array.isArray(value.findings) && value.findings.length > 0) {
    fail("findings", `a ${out.status} result must not carry findings`);
  }
  if (errors.length > 0) return { ok: false, errors };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------
// Legacy daily finding mapping
// ---------------------------------------------------------------------------

const LEGACY_SEVERITY = { P0: "critical", P1: "high", P2: "medium", P3: "low" };
const LEGACY_DETAILS = [
  ["pillar", "Pillar"], ["whyNow", "Why now"], ["tradeoffs", "Trade-offs"], ["blastRadius", "Blast radius"],
  ["measurement", "Measurement"], ["research", "Research"], ["prototype", "Prototype"],
];

const asList = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]);

/** `src/a.ts:42 — why` → path evidence; anything else → an observation. */
function legacyEvidence(entry) {
  const raw = String(entry ?? "").trim();
  const located = /^([\w@.+~/-]+\.[\w-]+|[\w@.+~/-]+\/[\w@.+~/-]+):(\d+)(?:[:\-–—]\d+)?\s*(?:[—–:-]+\s*)?([\s\S]*)$/.exec(raw);
  if (located && isSafeRepoPath(located[1])) {
    const item = { path: located[1], line: Number(located[2]) };
    if (located[3]) item.quote = located[3];
    return item;
  }
  if (isSafeRepoPath(raw) && !/\s/.test(raw) && /\.[\w-]+$/.test(raw)) return { path: raw };
  return { command: "observation", output: raw };
}

/**
 * Map one entry of the daily skill's historical `findings[]` to an
 * ExpertResult finding. Nothing is invented: a legacy entry without a
 * fingerprint or evidence stays invalid and is rejected by the validator.
 * `role` is carried by the caller (see `legacyDailyToResults`).
 * @param {unknown} legacy
 * @returns {Record<string, any>}
 */
export function fromLegacyDailyFinding(legacy) {
  const f = isObject(legacy) ? legacy : {};
  const fingerprint = typeof f.fingerprint === "string" ? f.fingerprint : undefined;
  const role = typeof f.role === "string" ? f.role : "daily";
  /** @type {Record<string, any>} */
  const out = {
    id: fingerprint ? `${role}-${createHash("sha256").update(fingerprint).digest("hex").slice(0, 12)}` : undefined,
    title: f.title,
    severity: LEGACY_SEVERITY[f.severity] ?? f.severity,
    blocking: f.blocking === true,
    evidence: asList(f.evidence).map(legacyEvidence),
    fingerprint,
  };
  if (f.summary !== undefined) out.summary = f.summary;
  const acceptance = asList(f.acceptance);
  if (acceptance.length) out.acceptance = acceptance;
  if (isObject(f.autonomy)) out.autonomy = { ...f.autonomy };
  if (f.confidence !== undefined) out.confidence = f.confidence;
  if (f.cost !== undefined) out.cost = f.cost;
  if (Array.isArray(f.files) && f.files.length) out.files = f.files;
  const repro = asList(f.repro);
  if (repro.length) out.repro = repro;
  const details = [];
  for (const [key, label] of LEGACY_DETAILS) {
    for (const item of asList(f[key])) if (String(item).trim()) details.push({ label, text: String(item) });
  }
  if (details.length) out.details = details;
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/**
 * Group legacy findings into one completed ExpertResult per role.
 * @param {unknown[]} findings
 * @param {{ head?: string, notes?: string }} [options]
 * @returns {Record<string, any>[]}
 */
export function legacyDailyToResults(findings, { head = "unknown", notes } = {}) {
  const byRole = new Map();
  for (const legacy of findings) {
    const role = isObject(legacy) && typeof legacy.role === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(legacy.role)
      ? legacy.role : "daily";
    if (!byRole.has(role)) byRole.set(role, []);
    byRole.get(role).push(fromLegacyDailyFinding(legacy));
  }
  return [...byRole].map(([expert, list]) => ({
    expert, source: "builtin", input: { kind: "snapshot", head }, status: "completed", findings: list,
    ...(notes ? { notes } : {}),
  }));
}

const looksLikeResult = (v) => isObject(v) && v.expert !== undefined && v.status !== undefined && "findings" in v;

/**
 * Accept the orchestrator's `findings.json` in any supported shape:
 *   { results: ExpertResult[] } | ExpertResult[] | legacy findings[] | { findings: legacy[], notes? }
 * and return every valid result plus a report of each invalid one.
 * @returns {{ results: any[], invalid: { expert: string, errors: string[] }[] }}
 */
export function parseExpertResults(payload, { head = "unknown" } = {}) {
  let candidates;
  if (Array.isArray(payload)) {
    const legacy = payload.filter((item) => !looksLikeResult(item));
    candidates = [...payload.filter(looksLikeResult), ...legacyDailyToResults(legacy, { head })];
  } else if (isObject(payload) && Array.isArray(payload.results)) {
    candidates = payload.results;
  } else if (isObject(payload) && Array.isArray(payload.findings)) {
    const notes = typeof payload.notes === "string" ? payload.notes : undefined;
    candidates = looksLikeResult(payload) ? [payload] : legacyDailyToResults(payload.findings, { head, notes });
  } else {
    return { results: [], invalid: [{ expert: "findings.json", errors: ["$: expected { results: [...] }, an array, or { findings: [...] }"] }] };
  }
  const results = [];
  const invalid = [];
  for (const candidate of candidates) {
    const verdict = validateExpertResult(candidate);
    if (verdict.ok) results.push(verdict.value);
    else {
      const name = isObject(candidate) && typeof candidate.expert === "string" ? sanitizeLine(candidate.expert, 64) : "";
      invalid.push({ expert: name || "unknown", errors: verdict.errors.slice(0, 5).map((e) => sanitizeLine(e, 300)) });
    }
  }
  return { results, invalid };
}
