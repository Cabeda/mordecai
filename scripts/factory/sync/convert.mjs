/**
 * Legacy -> version 1 conversion, for `mordecai sync --migrate`.
 *
 * A legacy factory.yaml spells out what a repository may do (role permissions,
 * autonomy, limits, lenses, operations...); a version 1 file names the modules
 * it wants and lets the release derive the rest. `convertLegacy` reads what the
 * legacy file says, enables the modules that say it, and writes down only what
 * the modules cannot derive: role permissions that differ (`overrides.roles`)
 * and runtime pins that differ (`overrides.runtime`). It never widens authority:
 * what version 1 cannot say (a permission above the release profile, a custom
 * lens, a per-role identity...) is refused with the key path, and a grant that
 * no enabled module would use is dropped with a warning.
 *
 * `equivalenceDifferences` is the second half of the gate: the converted file,
 * normalized, must behave like the legacy file, loaded, on everything the
 * runtime reads. Both halves are pure; the caller decides what a difference means.
 *
 * Dependency-free: the output is the subset factory-yaml.mjs parses, comments
 * left out, one deterministic layout.
 */
import { triageMode } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { ConfigV1Error, MODULE_NAMES, V1_KEYS, legacyKeysOf, modulePermissions, normalizeConfig } from "../modules.mjs";
import { BUILTIN_EXPERTS, RELEASE_DEFAULTS, ROLE_NAMES } from "../release-defaults.mjs";

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const json = (value) => JSON.stringify(value);
const LEVEL_RANK = { read: 1, write: 2 };
const NEVER_GRANTED = ["administration", "workflows", "secrets"];

/**
 * How `--migrate` treats a parsed factory.yaml / factory.json:
 *   v1          version: 1, no legacy keys: nothing to convert
 *   versionless modules: and no version, no legacy keys: the file only lacks `version: 1`
 *   legacy      the legacy shape
 *   mixed       legacy keys together with a modules: block (with or without version: 1)
 *   other       not a map, or a version this release does not read: the loader reports it
 */
export function classify(raw) {
  if (!isMap(raw)) return "other";
  const hasVersion = Object.hasOwn(raw, "version") && raw.version !== null && raw.version !== 0 && raw.version !== "0";
  if (hasVersion) {
    if (raw.version !== 1) return "other";
    return legacyKeysOf(raw).length > 0 ? "mixed" : "v1";
  }
  if (Object.hasOwn(raw, "modules")) return legacyKeysOf(raw).length > 0 ? "mixed" : "versionless";
  return "legacy";
}

/** A legacy file that cannot be written in version 1. `issues`: [{ path, message }], one per offending key. */
export class ConversionRefused extends Error {
  constructor(issues) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
    this.name = "ConversionRefused";
    this.issues = issues;
  }
}

// ---- the YAML subset factory-yaml.mjs parses ----

/** A plain scalar when that reads back as the same string; otherwise double-quoted (JSON string syntax). */
function scalar(value) {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text = String(value);
  const plain = /^[A-Za-z_@./][A-Za-z0-9_@./()+: -]*$/.test(text) && !/(?:: |:$| #| $)/.test(text) &&
    !/^(?:true|false|null)$/i.test(text) && !/^[\d.+-]+$/.test(text);
  return plain ? text : JSON.stringify(text);
}

const KEY = /^[A-Za-z0-9_-]+$/;

function lines(map, indent) {
  const pad = " ".repeat(indent);
  const out = [];
  for (const [key, value] of Object.entries(map)) {
    if (!KEY.test(key)) throw new Error(`cannot write the key ${JSON.stringify(key)}`);
    if (Array.isArray(value)) {
      const inline = `${pad}${key}: [${value.map(scalar).join(", ")}]`;
      if (inline.length <= 100) out.push(inline);
      else out.push(`${pad}${key}:`, ...value.map((item) => `${pad}  - ${scalar(item)}`));
    } else if (isMap(value)) {
      if (Object.keys(value).length === 0) out.push(`${pad}${key}: {}`);
      else out.push(`${pad}${key}:`, ...lines(value, indent + 2));
    } else {
      out.push(`${pad}${key}: ${scalar(value)}`);
    }
  }
  return out;
}

/** The document as deterministic YAML (keys in the order given, trailing newline). Throws when it would not read back the same. */
export function emitYaml(document) {
  const text = `${lines(document, 0).join("\n")}\n`;
  if (json(parseSimpleYaml(text)) !== json(document)) throw new Error("the converted file does not read back as written");
  return text;
}

// ---- the conversion ----

const sorted = (map) => Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)));
const showPermissions = (permissions) => Object.entries(permissions).map(([scope, level]) => `${scope}:${level}`).join(", ");

/** Why a role that nothing enables holds nothing in version 1, for the warning. */
function whyLatent(role, state) {
  if (role === "orchestrator") return "experts.lenses is empty, so dailyReview is not enabled";
  if (role === "operator") return "there is no operations: block, so operations is not enabled";
  if (role === "merger" && state.delivery) return "autonomy.mergeTwoWayDoors is not true";
  return "roles.implementer has no permissions, so delivery is not enabled";
}

const MODULE_OF_ROLE = {
  orchestrator: "dailyReview", operator: "operations", merger: "delivery with merge: twoWayDoors",
};

/**
 * What the legacy keys say, as a version 1 document, plus warnings for what could not be carried.
 * @param {any} legacy the parsed legacy file (a `version` key and a `modules:` block are not read here)
 * @returns {{ document: any, warnings: string[] }}
 */
function plan(legacy) {
  const issues = [];
  const refuse = (path, message) => issues.push({ path, message });
  const warnings = [];

  const allowedTop = ["identity", "identities", "roles", "autonomy", "limits", "runtime", "workspace", "delivery", "operations", "experts", "owner", "version", "modules"];
  for (const key of Object.keys(legacy)) {
    if (allowedTop.includes(key)) continue;
    if (key === "feedback") refuse(key, "version 1 has no feedback settings; remove the key, or keep this file in the legacy shape");
    else if (key === "overrides" || key === "tools") refuse(key, "a version 1 section cannot be mixed with legacy keys; merge it by hand");
    else refuse(key, "not a key version 1 can express; remove it, or keep this file in the legacy shape");
  }
  const section = (key, allowed) => {
    const value = legacy[key];
    if (value === undefined || value === null) return {};
    if (!isMap(value)) {
      refuse(key, "expected a map");
      return {};
    }
    for (const name of Object.keys(value)) {
      if (!allowed.includes(name)) refuse(`${key}.${name}`, `not a key version 1 can express (known: ${allowed.join(", ")})`);
    }
    return value;
  };

  // Roles: what each holds, and what that enables.
  const rolesSection = section("roles", ROLE_NAMES);
  const topIdentity = legacy.identity ?? "master";
  const held = {};
  for (const role of ROLE_NAMES) {
    const entry = rolesSection[role];
    held[role] = {};
    if (entry === undefined || entry === null) continue;
    if (!isMap(entry)) {
      refuse(`roles.${role}`, "expected a map");
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!["permissions", "identity", "model"].includes(key)) refuse(`roles.${role}.${key}`, "not a key version 1 can express (known: permissions, identity, model)");
    }
    if (entry.identity !== undefined && entry.identity !== topIdentity) {
      refuse(`roles.${role}.identity`, `version 1 has one bot login for every role (FACTORY_APP_SLUG); ${role} uses the identity ${JSON.stringify(entry.identity)}`);
    }
    if (entry.permissions === undefined || entry.permissions === null) continue;
    if (!isMap(entry.permissions)) {
      refuse(`roles.${role}.permissions`, "expected a map");
      continue;
    }
    for (const [scope, level] of Object.entries(entry.permissions)) {
      const at = `roles.${role}.permissions.${scope}`;
      if (NEVER_GRANTED.includes(scope)) refuse(at, `${scope} can never be granted from factory.yaml`);
      else if (!/^[a-z][a-z_]*$/.test(scope)) refuse(at, "invalid permission scope");
      else if (!Object.hasOwn(LEVEL_RANK, level)) refuse(at, `version 1 knows read and write, not ${json(level)}`);
      else held[role][scope] = level;
    }
  }
  const nonEmpty = (role) => Object.keys(held[role]).length > 0;

  // Modules: what the legacy file switches on.
  const lensesRaw = isMap(legacy.experts) ? legacy.experts.lenses : undefined;
  const expertsSection = section("experts", ["orchestratorPrompt", "lenses"]);
  if (expertsSection.orchestratorPrompt !== undefined && expertsSection.orchestratorPrompt !== RELEASE_DEFAULTS.experts.orchestratorPrompt) {
    refuse("experts.orchestratorPrompt", `version 1 always uses ${RELEASE_DEFAULTS.experts.orchestratorPrompt}; this file sets ${json(expertsSection.orchestratorPrompt)}`);
  }
  let lenses = [];
  if (lensesRaw !== undefined && lensesRaw !== null) {
    if (!Array.isArray(lensesRaw)) refuse("experts.lenses", "expected a list");
    else {
      lenses = lensesRaw;
      lensesRaw.forEach((lens, index) => {
        if (!BUILTIN_EXPERTS.includes(lens)) refuse(`experts.lenses[${index}]`, `${json(lens)} is not a built-in expert (${BUILTIN_EXPERTS.join(", ")}); version 1 runs custom experts only when they are defined under experts`);
      });
    }
  }
  const state = {
    pullRequestReview: nonEmpty("reviewer"),
    dailyReview: lenses.length > 0,
    delivery: nonEmpty("implementer"),
    operations: isMap(legacy.operations),
  };

  // Autonomy, limits, workspace, delivery.
  const autonomy = section("autonomy", ["triageMode", "promoteIssues", "mergeTwoWayDoors", "resolveConflicts"]);
  let intake = "off";
  try {
    intake = triageMode({ autonomy });
  } catch (error) {
    refuse("autonomy.triageMode", error instanceof Error ? error.message : String(error));
  }
  const merge = autonomy.mergeTwoWayDoors === true ? "twoWayDoors" : "manual";
  const conflicts = autonomy.resolveConflicts === true ? "resolve" : "manual";
  if (!state.delivery) {
    for (const [path, value, fallback] of [["autonomy.triageMode", intake, "off"], ["autonomy.mergeTwoWayDoors", merge, "manual"], ["autonomy.resolveConflicts", conflicts, "manual"]]) {
      if (value !== fallback) refuse(path, `${json(value)} needs delivery, which version 1 enables from permissions on roles.implementer; this file gives it none`);
    }
  }
  const limits = section("limits", V1_KEYS.limits);
  const workspace = section("workspace", ["generatedPaths"]);
  const generatedPaths = workspace.generatedPaths ?? [];
  const deliverySection = section("delivery", ["requiredChecks"]);
  const requiredChecks = deliverySection.requiredChecks ?? [];
  if (!state.delivery && generatedPaths.length > 0) refuse("workspace.generatedPaths", "belongs to delivery, which this file does not enable (roles.implementer has no permissions)");
  if (!state.delivery && requiredChecks.length > 0) refuse("delivery.requiredChecks", "belongs to delivery, which this file does not enable (roles.implementer has no permissions)");

  const operations = section("operations", V1_KEYS.operations);
  const runtime = section("runtime", V1_KEYS.runtime);
  const compaction = isMap(runtime.compaction) ? runtime.compaction : {};
  if (runtime.compaction !== undefined && !isMap(runtime.compaction)) refuse("runtime.compaction", "expected a map");
  for (const name of Object.keys(compaction)) {
    if (!V1_KEYS.compaction.includes(name)) refuse(`runtime.compaction.${name}`, `not a key version 1 can express (known: ${V1_KEYS.compaction.join(", ")})`);
  }

  // The modules.
  const modules = {};
  if (state.pullRequestReview) modules.pullRequestReview = {};
  if (state.dailyReview) modules.dailyReview = { experts: [...lenses], publish: "issue" };
  if (state.delivery) {
    const delivery = { intake, merge, conflicts };
    if (requiredChecks.length > 0) delivery.checks = { required: [...requiredChecks] };
    const kept = Object.fromEntries(V1_KEYS.limits.filter((key) => Object.hasOwn(limits, key)).map((key) => [key, limits[key]]));
    if (Object.keys(kept).length > 0) delivery.limits = kept;
    if (generatedPaths.length > 0) delivery.generatedPaths = [...generatedPaths];
    modules.delivery = delivery;
  }
  if (state.operations) {
    modules.operations = Object.fromEntries(V1_KEYS.operations.filter((key) => Object.hasOwn(operations, key)).map((key) => [key, operations[key]]));
  }

  // Overrides: only what the modules do not derive.
  const derived = modulePermissions({
    pullRequestReview: { enabled: state.pullRequestReview },
    dailyReview: { enabled: state.dailyReview, publish: "issue" },
    delivery: { enabled: state.delivery, merge },
    operations: { enabled: state.operations },
  });
  const roleOverrides = {};
  for (const role of ROLE_NAMES) {
    const derivedHere = derived[role];
    const entry = {};
    const model = isMap(rolesSection[role]) ? rolesSection[role].model : undefined;
    if (model !== undefined) entry.model = model;
    if (Object.keys(derivedHere).length === 0) {
      if (nonEmpty(role)) {
        warnings.push(`roles.${role} grants ${showPermissions(held[role])}, but ${whyLatent(role, state)}; version 1 grants ${role} only with ${MODULE_OF_ROLE[role] ?? "delivery"}, so the grant is dropped`);
      }
    } else {
      const permissions = {};
      for (const scope of new Set([...Object.keys(derivedHere), ...Object.keys(held[role])])) {
        const want = derivedHere[scope];
        const have = held[role][scope];
        if (have === want) continue;
        if (have === undefined) permissions[scope] = "none";
        else if (want === undefined) permissions[scope] = have; // a scope no release profile carries: an explicit owner grant
        else if (LEVEL_RANK[have] < LEVEL_RANK[want]) permissions[scope] = have;
        else refuse(`roles.${role}.permissions.${scope}`, `${have} is above the ${want} the release profile gives ${role}, and version 1 cannot raise a permission`);
      }
      if (Object.keys(permissions).length > 0) entry.permissions = sorted(permissions);
    }
    if (Object.keys(entry).length > 0) roleOverrides[role] = entry;
  }

  const overrides = {};
  if (Object.keys(roleOverrides).length > 0) overrides.roles = roleOverrides;
  if (!state.delivery && Object.keys(limits).length > 0) overrides.limits = Object.fromEntries(V1_KEYS.limits.filter((key) => Object.hasOwn(limits, key)).map((key) => [key, limits[key]]));
  const runtimeOverrides = {};
  for (const key of ["opencode", "browser"]) {
    if (runtime[key] !== undefined && runtime[key] !== RELEASE_DEFAULTS.runtime[key]) runtimeOverrides[key] = runtime[key];
  }
  if (runtime.modelChain !== undefined && json(runtime.modelChain) !== json(RELEASE_DEFAULTS.runtime.modelChain)) runtimeOverrides.modelChain = runtime.modelChain;
  const compactionOverrides = {};
  for (const key of V1_KEYS.compaction) {
    if (compaction[key] !== undefined && compaction[key] !== RELEASE_DEFAULTS.runtime.compaction[key]) compactionOverrides[key] = compaction[key];
  }
  if (Object.keys(compactionOverrides).length > 0) runtimeOverrides.compaction = compactionOverrides;
  if (Object.keys(runtimeOverrides).length > 0) overrides.runtime = runtimeOverrides;

  // What goes: the bot login. version 1 takes it from FACTORY_APP_SLUG.
  if (isMap(legacy.identities)) {
    for (const [name, entry] of Object.entries(legacy.identities)) {
      const login = isMap(entry) ? entry.login : undefined;
      if (typeof login !== "string") continue;
      const slug = login.replace(/\[bot\]$/, "");
      warnings.push(`identities.${name}.login ${login} is dropped: version 1 has no identity key, and FACTORY_APP_SLUG provides the bot login (set it to ${slug})`);
    }
  } else if (legacy.identity !== undefined) {
    warnings.push(`identity ${json(legacy.identity)} is dropped: version 1 has no identity key, and FACTORY_APP_SLUG provides the bot login`);
  }

  if (issues.length > 0) throw new ConversionRefused(issues);

  const document = { version: 1 };
  if (legacy.owner !== undefined && legacy.owner !== null) document.owner = legacy.owner;
  document.modules = modules;
  if (Object.keys(overrides).length > 0) document.overrides = overrides;
  return { document, warnings };
}

/** The keys of each module the conversion has an opinion on: a stray modules: block must agree on them. */
function opinions(name, modules) {
  const view = modules[name];
  if (name === "dailyReview") return { experts: view.experts, publish: view.publish };
  if (name === "delivery") {
    return {
      intake: view.intake, merge: view.merge, conflicts: view.conflicts, requiredChecks: view.requiredChecks,
      generatedPaths: view.generatedPaths, limits: view.limits,
    };
  }
  if (name === "operations") return { url: view.url, apps: view.apps, recovery: view.recovery };
  return {};
}

/** Where a stray modules: block and the legacy keys disagree, as `modules.<module>.<key>` lines. */
function strayConflicts(strayModules, generatedModules, limitKeys) {
  const conflicts = [];
  for (const name of MODULE_NAMES) {
    const stray = strayModules[name];
    const generated = generatedModules[name];
    if (stray.enabled !== generated.enabled) {
      conflicts.push(`modules.${name}: ${stray.enabled ? "the modules: block enables it, but the legacy keys do not" : "the legacy keys enable it, but the modules: block does not"}`);
      continue;
    }
    if (!generated.enabled) continue;
    const [a, b] = [opinions(name, strayModules), opinions(name, generatedModules)];
    for (const key of Object.keys(b)) {
      if (key === "limits") {
        for (const limit of limitKeys) {
          if (json(a.limits?.[limit]) !== json(b.limits?.[limit])) {
            conflicts.push(`modules.delivery.limits.${limit}: the modules: block says ${json(a.limits?.[limit])}, the legacy keys say ${json(b.limits?.[limit])}`);
          }
        }
      } else if (json(a[key]) !== json(b[key])) {
        conflicts.push(`modules.${name}.${key}: the modules: block says ${json(a[key])}, the legacy keys say ${json(b[key])}`);
      }
    }
  }
  return conflicts;
}

/**
 * The version 1 file a legacy one converts to.
 *
 * A stray `modules:` block is kept when it agrees with the conversion (same enabled modules, same value for every
 * key the legacy keys have an opinion on; its other keys, a schedule say, are the author's own). When it disagrees,
 * the conflicting module keys are the refusal.
 *
 * @param {any} rawLegacy the parsed file (`version` and `modules:` may be present)
 * @returns {{ yaml: string, warnings: string[] }}
 * @throws {ConversionRefused} naming each key path that version 1 cannot carry
 */
export function convertLegacy(rawLegacy) {
  if (!isMap(rawLegacy)) throw new ConversionRefused([{ path: "(file)", message: "expected a map of settings" }]);
  const { document, warnings } = plan(rawLegacy);
  const check = (candidate) => {
    try {
      return normalizeConfig(candidate);
    } catch (error) {
      if (error instanceof ConfigV1Error) throw new ConversionRefused(error.issues);
      throw error;
    }
  };
  const generated = check(document);

  if (Object.hasOwn(rawLegacy, "modules")) {
    const stray = check({ version: 1, modules: rawLegacy.modules });
    const limitKeys = V1_KEYS.limits;
    const conflicts = strayConflicts(stray.modules, generated.modules, limitKeys);
    if (conflicts.length > 0) {
      throw new ConversionRefused(conflicts.map((line) => {
        const at = line.indexOf(": ");
        return { path: line.slice(0, at), message: line.slice(at + 2) };
      }));
    }
    // Keep the author's block as written; the roles derived from the same modules are unchanged.
    document.modules = rawLegacy.modules ?? {};
    check(document);
  }
  return { yaml: emitYaml(document), warnings };
}

// ---- the equivalence gate ----

const same = (a, b) => json(a ?? null) === json(b ?? null);

/**
 * Where the converted file, normalized, does not behave like the legacy file, loaded. Empty when it does.
 * Compared: role permissions (a role that no enabled module uses holds nothing in version 1: that drop is the
 * conversion's warning, not a difference), autonomy, limits, lenses, generated paths, operations, owner, required
 * checks and runtime. A value the legacy file does not state is not compared, except where version 1 would add
 * a release default to a limit that delivery enforces.
 * @param {any} legacy `loadConfig` of the legacy file (no environment overrides)
 * @param {any} converted `normalizeConfig` of the converted file
 * @returns {string[]}
 */
export function equivalenceDifferences(legacy, converted) {
  const differences = [];
  const compare = (path, a, b) => {
    if (!same(a, b)) differences.push(`${path}: legacy ${a === undefined ? "none" : json(a)}, converted ${b === undefined ? "none" : json(b)}`);
  };

  const derived = modulePermissions(converted.modules);
  for (const role of ROLE_NAMES) {
    const held = legacy.roles?.[role]?.permissions ?? {};
    const expected = Object.keys(derived[role]).length === 0 ? {} : held;
    compare(`roles.${role}.permissions`, sorted(expected), sorted(converted.roles[role].permissions));
    compare(`roles.${role}.model`, legacy.roles?.[role]?.model, converted.roles[role].model);
  }

  compare("autonomy.triageMode", triageMode(legacy), triageMode(converted));
  compare("autonomy.mergeTwoWayDoors", legacy.autonomy?.mergeTwoWayDoors === true, converted.autonomy.mergeTwoWayDoors);
  compare("autonomy.resolveConflicts", legacy.autonomy?.resolveConflicts === true, converted.autonomy.resolveConflicts);

  for (const key of V1_KEYS.limits) {
    const [was, now] = [legacy.limits?.[key], converted.limits?.[key]];
    if (key === "riskLabels") compare("limits.riskLabels", was ?? [], now ?? []);
    else if (was !== undefined) compare(`limits.${key}`, was, now);
    else if (converted.modules.delivery.enabled && now !== undefined) compare(`limits.${key}`, was, now);
  }

  compare("experts.lenses", legacy.experts?.lenses ?? [], converted.experts.lenses);
  compare("workspace.generatedPaths", legacy.workspace?.generatedPaths ?? [], converted.workspace.generatedPaths);
  compare("operations", isMap(legacy.operations)
    ? { url: legacy.operations.url, apps: legacy.operations.apps ?? [], recovery: legacy.operations.recovery ?? RELEASE_DEFAULTS.modules.operations.recovery }
    : undefined, converted.operations);
  compare("owner", legacy.owner, converted.owner);
  compare("delivery.requiredChecks", legacy.delivery?.requiredChecks ?? [], converted.delivery.requiredChecks);

  for (const key of ["opencode", "browser", "modelChain"]) {
    if (legacy.runtime?.[key] !== undefined) compare(`runtime.${key}`, legacy.runtime[key], converted.runtime[key]);
  }
  for (const key of V1_KEYS.compaction) {
    if (legacy.runtime?.compaction?.[key] !== undefined) compare(`runtime.compaction.${key}`, legacy.runtime.compaction[key], converted.runtime.compaction[key]);
  }
  return differences;
}
