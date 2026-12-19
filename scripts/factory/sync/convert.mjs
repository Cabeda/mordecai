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
 * lens, a per-role identity...) is refused with the key path. It never narrows
 * it either: a grant that no enabled module would use (a merger without
 * twoWayDoors, an operator without operations) is written as an explicit
 * `overrides.roles.<role>.permissions`, because workflows gate on the role
 * holding a permission (`role-permissions enabled merger`), not on the module.
 *
 * `equivalenceDifferences` is the second half of the gate: the converted file,
 * normalized, must behave like the legacy file, loaded, on everything the
 * runtime reads. Both halves are pure; the caller decides what a difference means.
 *
 * Dependency-free: the output is the subset factory-yaml.mjs parses, comments
 * left out, one deterministic layout.
 */
import { legacyLogins, resolveRole, triageMode } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { ConfigV1Error, GRANTABLE_SCOPES, MODULE_NAMES, V1_KEYS, legacyKeysOf, modulePermissions, normalizeConfig, notGrantable } from "../modules.mjs";
import { BUILTIN_EXPERTS, RELEASE_DEFAULTS, ROLE_NAMES } from "../release-defaults.mjs";
import { roleEnabled } from "../role-permissions.mjs";

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const json = (value) => JSON.stringify(value);
const LEVEL_RANK = { read: 1, write: 2 };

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

/**
 * A legacy file that cannot be written in version 1. `issues`: [{ path, message }], one per offending key.
 * `hint`: what to do about it when the cause is not in one key (a stray modules: block).
 */
export class ConversionRefused extends Error {
  constructor(issues, hint) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
    this.name = "ConversionRefused";
    this.issues = issues;
    this.hint = hint;
  }
}

const ONE_IDENTITY = "version 1 has one GitHub App identity (master); convert by hand or keep the legacy file";
const STRAY_MODULES_HINT = "remove the modules: block you added, or make it match the legacy keys";

// ---- the YAML subset factory-yaml.mjs parses ----

/** A plain scalar when that reads back as the same string; otherwise double-quoted (JSON string syntax). */
function scalar(value) {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text = String(value);
  const plain = /^[A-Za-z_@./][A-Za-z0-9_@./()+: -]*$/.test(text) && !/(?:: |:$| #| $)/.test(text) &&
    !/^(?:true|false|null)$/i.test(text) && !/^[\d.+-]+$/.test(text);
  return plain ? text : JSON.stringify(text);
}

/** A value as a note spells it: a string bare, anything else as JSON. */
const scalarText = (value) => (typeof value === "string" ? value : json(value));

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

/**
 * What the legacy keys say, as a version 1 document, plus warnings for what could not be carried.
 * @param {any} legacy the parsed legacy file (a `version` key and a `modules:` block are not read here)
 * @returns {{ document: any, warnings: string[] }}
 */
function plan(legacy) {
  const issues = [];
  const refuse = (path, message) => issues.push({ path, message });
  const warnings = [];
  // What the conversion kept or chose on purpose, said before the dropped identity.
  const notes = [];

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
    if (entry.permissions === undefined || entry.permissions === null) continue;
    if (!isMap(entry.permissions)) {
      refuse(`roles.${role}.permissions`, "expected a map");
      continue;
    }
    for (const [scope, level] of Object.entries(entry.permissions)) {
      const at = `roles.${role}.permissions.${scope}`;
      if (!/^[a-z][a-z_]*$/.test(scope)) refuse(at, "invalid permission scope");
      else if (!GRANTABLE_SCOPES.includes(scope)) refuse(at, `${notGrantable(scope)}; version 1 cannot carry it, keep this file in the legacy shape`);
      else if (!Object.hasOwn(LEVEL_RANK, level)) refuse(at, `version 1 knows read and write, not ${json(level)}`);
      else held[role][scope] = level;
    }
  }
  const nonEmpty = (role) => Object.keys(held[role]).length > 0;

  // Identities: version 1 has one GitHub App identity, `master`. Every other name the file mentions (the default,
  // a role's own, or one it merely declares next to master) is something version 1 cannot say.
  const named = [legacy.identity, ...ROLE_NAMES.map((role) => (isMap(rolesSection[role]) ? rolesSection[role].identity : undefined)), ...(isMap(legacy.identities) ? Object.keys(legacy.identities) : [])];
  for (const name of new Set(named.filter((value) => value !== undefined && value !== null && value !== "master"))) {
    refuse(`identity ${scalarText(name)}`, ONE_IDENTITY);
  }

  // Bot logins an earlier installation acted as: the one identity version 1 has can carry them.
  const legacyLoginList = [];
  if (isMap(legacy.identities)) {
    for (const [name, entry] of Object.entries(legacy.identities)) {
      if (!isMap(entry) || entry.legacyLogins === undefined || entry.legacyLogins === null) continue;
      const at = `identities.${name}.legacyLogins`;
      if (!Array.isArray(entry.legacyLogins)) refuse(at, "expected a list of bot logins");
      else entry.legacyLogins.forEach((login, index) => {
        if (typeof login !== "string" || !/^[\w-]+\[bot\]$/.test(login)) refuse(`${at}[${index}]`, "expected a bot login such as old-factory[bot]");
        else if (name === "master") legacyLoginList.push(login);
      });
    }
  }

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
  for (const key of ["promoteIssues", "mergeTwoWayDoors", "resolveConflicts"]) {
    if (autonomy[key] !== undefined && typeof autonomy[key] !== "boolean") refuse(`autonomy.${key}`, "expected true or false");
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
  const deliverySection = section("delivery", ["requiredChecks", "oneWayPaths"]);
  const requiredChecks = deliverySection.requiredChecks ?? [];
  const oneWayPaths = deliverySection.oneWayPaths ?? [];
  if (!state.delivery && generatedPaths.length > 0) refuse("workspace.generatedPaths", "belongs to delivery, which this file does not enable (roles.implementer has no permissions)");
  if (!state.delivery && requiredChecks.length > 0) refuse("delivery.requiredChecks", "belongs to delivery, which this file does not enable (roles.implementer has no permissions)");
  if (!state.delivery && oneWayPaths.length > 0) refuse("delivery.oneWayPaths", "belongs to delivery, which this file does not enable (roles.implementer has no permissions)");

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
    if (oneWayPaths.length > 0) delivery.oneWayPaths = [...oneWayPaths];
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
      // No enabled module gives this role anything. Dropping the grant would switch off what the workflows gate on
      // (factory-automerge.yml asks `role-permissions enabled merger`), so it is written down: up to the release profile.
      const permissions = {};
      for (const [scope, have] of Object.entries(held[role])) {
        const release = RELEASE_DEFAULTS.roles[role].permissions[scope];
        const at = `roles.${role}.permissions.${scope}`;
        if (release !== undefined && LEVEL_RANK[have] > LEVEL_RANK[release]) {
          refuse(at, `${have} is above the ${release} the release profile gives ${role}, and version 1 cannot raise a permission`);
        } else permissions[scope] = have; // a scope no release profile carries is an explicit owner grant, as for any role
      }
      if (Object.keys(permissions).length > 0) {
        entry.permissions = sorted(permissions);
        notes.push(`kept roles.${role} as an override: no enabled module needs it, and workflows gate on it`);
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
  if (legacyLoginList.length > 0) overrides.legacyLogins = [...new Set(legacyLoginList)];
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

  // Every module setting the file writes down that is not the release's own: the legacy behaviour the default would change.
  const differing = (path, value, release) => {
    if (json(value) === json(release)) return;
    notes.push(`${path}: ${scalarText(value)} (legacy behaviour; ${release === undefined ? "the release sets no default" : `the release default is ${scalarText(release)}`})`);
  };
  if (state.dailyReview) differing("dailyReview.publish", modules.dailyReview.publish, RELEASE_DEFAULTS.modules.dailyReview.publish);
  if (state.delivery) {
    for (const key of ["intake", "merge", "conflicts"]) differing(`delivery.${key}`, modules.delivery[key], RELEASE_DEFAULTS.modules.delivery[key]);
    for (const [key, value] of Object.entries(modules.delivery.limits ?? {})) differing(`delivery.limits.${key}`, value, RELEASE_DEFAULTS.modules.delivery.limits[key]);
    differing("delivery.checks.required", modules.delivery.checks?.required ?? [], RELEASE_DEFAULTS.modules.delivery.checks.required);
    differing("delivery.generatedPaths", modules.delivery.generatedPaths ?? [], RELEASE_DEFAULTS.modules.delivery.generatedPaths);
    differing("delivery.oneWayPaths", modules.delivery.oneWayPaths ?? [], RELEASE_DEFAULTS.modules.delivery.oneWayPaths);
  }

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
  warnings.unshift(...notes);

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
      generatedPaths: view.generatedPaths, oneWayPaths: view.oneWayPaths, limits: view.limits,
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
  const checkStray = (modules) => {
    try {
      return normalizeConfig({ version: 1, modules });
    } catch (error) {
      if (error instanceof ConfigV1Error) throw new ConversionRefused(error.issues, STRAY_MODULES_HINT);
      throw error;
    }
  };

  if (Object.hasOwn(rawLegacy, "modules")) {
    const stray = checkStray(rawLegacy.modules);
    const limitKeys = V1_KEYS.limits;
    const conflicts = strayConflicts(stray.modules, generated.modules, limitKeys);
    if (conflicts.length > 0) {
      throw new ConversionRefused(conflicts.map((line) => {
        const at = line.indexOf(": ");
        return { path: line.slice(0, at), message: line.slice(at + 2) };
      }), STRAY_MODULES_HINT);
    }
    // Keep the author's block as written; the roles derived from the same modules are unchanged.
    document.modules = rawLegacy.modules ?? {};
    check(document);
  }
  return { yaml: emitYaml(document), warnings };
}

// ---- the equivalence gate ----

/** The login the shipped examples declare; it is not any App's. */
const EXAMPLE_LOGIN = "your-app[bot]";
const same = (a, b) => json(a ?? null) === json(b ?? null);
const resolved = (config, role) => {
  try {
    return resolveRole(config, role);
  } catch {
    return undefined;
  }
};
const loginOf = (config, role) => resolved(config, role)?.login;

/**
 * The identity a role holds in the file as written (its own, else the file's default `raw.identity ?? "master"`) and the
 * login that identity declares before FACTORY_APP_SLUG (undefined when it declares none). With no role, the default identity.
 */
function declaredLogin(raw, role) {
  const entry = role !== undefined && isMap(raw.roles) ? raw.roles[role] : undefined;
  const identity = (isMap(entry) ? entry.identity : undefined) ?? raw.identity ?? "master";
  const login = isMap(raw.identities) && isMap(raw.identities[identity]) ? raw.identities[identity].login : undefined;
  return { identity, login: typeof login === "string" ? login : undefined };
}

/** The login the file's default identity declares (`identities[raw.identity ?? "master"].login`), or undefined. */
export function declaredDefaultLogin(raw) {
  return isMap(raw) ? declaredLogin(raw, undefined).login : undefined;
}

/**
 * Where the login the legacy file DECLARES is not the login the converted file resolves to under the current
 * environment; null when every role the file defines agrees. Version 1 has no identity key: the login comes from
 * FACTORY_APP_SLUG, so a slug that does not spell the file's own login makes the converted file act as another bot
 * (the legacy file loaded under that same slug would be changed the same way, which hides it: that is why the
 * declared login is read from the file, never from the loaded config).
 * Only roles the file defines are compared (a file with no roles: its default identity); one that differs is enough to refuse.
 * @param {any} raw the parsed legacy file (never a config the environment was applied to)
 * @param {any} converted `applyFactoryEnvOverrides(normalizeConfig(...), env)`
 * @returns {string | null} the refusal text, ready to print
 */
export function loginRefusal(raw, converted) {
  const roles = isMap(raw.roles) ? Object.keys(raw.roles).filter((role) => ROLE_NAMES.includes(role)) : [];
  // A file that defines no role still declares who it is: its default identity's login is compared with the one login version 1 has.
  const compared = roles.length > 0
    ? roles.map((role) => [role, loginOf(converted, role)])
    : [[undefined, converted?.identities?.[converted?.identity]?.login]];
  const slugSet = converted?.sources?.["identities.master.login"] === "env";
  for (const [role, login] of compared) {
    const declared = declaredLogin(raw, role);
    if (declared.login === undefined) {
      // A file that defines roles but gives their identity no login says nothing about who it is: version 1 cannot be told apart from another bot.
      if (roles.length > 0) {
        return `identities.${declared.identity}.login is not declared; version 1 takes the login from FACTORY_APP_SLUG. ` +
          "Set FACTORY_APP_SLUG to your App slug and run again";
      }
      continue;
    }
    if (declared.login === login) continue;
    // The shipped example's login belongs to no App: no slug is worth suggesting for it.
    if (declared.login === EXAMPLE_LOGIN) {
      return `identities.${declared.identity}.login is the example placeholder ${EXAMPLE_LOGIN}; replace it with your App's login first`;
    }
    const slug = declared.login.replace(/\[bot\]$/, "");
    const set = slugSet && typeof login === "string" ? `FACTORY_APP_SLUG=${login.replace(/\[bot\]$/, "")} does not match identities.${declared.identity}.login ${declared.login}. Version 1 takes the login from FACTORY_APP_SLUG. ` : "";
    return set + (set ? "" : `identities.${declared.identity}.login is ${declared.login}; version 1 takes the login from FACTORY_APP_SLUG. `) +
      `Run again with FACTORY_APP_SLUG=${slug} (and set the repository variable: gh variable set FACTORY_APP_SLUG --body ${slug})`;
  }
  return null;
}

/**
 * Where the converted file, normalized, does not behave like the legacy file, loaded.
 * `differences` are real: the converted file would do something else. `defaults` exist only because the legacy file
 * omits a key that version 1 fills with the release's value (a limit, the model chain, a runtime pin); a maintainer
 * accepts them with `--accept-defaults`.
 * Compared: per role, what it holds, whether it is enabled (role-permissions semantics) and the bot login it resolves
 * to; which modules are enabled; autonomy (promoteIssues included), limits, lenses, generated paths, operations, owner, required checks and runtime.
 * @param {any} legacy `legacyConfigFrom` of the legacy file, with the environment the migration runs in
 * @param {any} converted `normalizeConfig` of the converted file, with the same environment applied
 * @returns {{ differences: string[], defaults: string[] }}
 */
export function equivalenceReport(legacy, converted) {
  const differences = [];
  const defaults = [];
  const compare = (path, a, b, into = differences) => {
    if (!same(a, b)) into.push(`${path}: legacy ${a === undefined ? "none" : json(a)}, converted ${b === undefined ? "none" : json(b)}`);
  };

  for (const role of ROLE_NAMES) {
    compare(`roles.${role}.permissions`, sorted(legacy.roles?.[role]?.permissions ?? {}), sorted(converted.roles[role].permissions));
    compare(`roles.${role}.enabled`, roleEnabled(legacy, role), roleEnabled(converted, role));
    compare(`roles.${role}.model`, legacy.roles?.[role]?.model, converted.roles[role].model);
    const [was, now] = [resolved(legacy, role), resolved(converted, role)];
    if (was !== undefined) compare(`roles.${role}.identity`, was.identity, now?.identity);
    // A role the legacy file defines whose identity declares no login resolves none: the converted one still acts as someone.
    if (was !== undefined || Object.hasOwn(legacy.roles ?? {}, role)) compare(`roles.${role}.login`, was?.login, now?.login);
  }

  for (const name of MODULE_NAMES) compare(`modules.${name}.enabled`, legacy.modules?.[name]?.enabled === true, converted.modules[name].enabled === true);

  compare("autonomy.triageMode", triageMode(legacy), triageMode(converted));
  compare("autonomy.promoteIssues", legacy.autonomy?.promoteIssues === true, converted.autonomy.promoteIssues);
  compare("autonomy.mergeTwoWayDoors", Boolean(legacy.autonomy?.mergeTwoWayDoors), converted.autonomy.mergeTwoWayDoors);
  compare("autonomy.resolveConflicts", Boolean(legacy.autonomy?.resolveConflicts), converted.autonomy.resolveConflicts);

  for (const key of V1_KEYS.limits) {
    const [was, now] = [legacy.limits?.[key], converted.limits?.[key]];
    if (key === "riskLabels") compare("limits.riskLabels", was ?? [], now ?? []);
    else if (was !== undefined) compare(`limits.${key}`, was, now);
    else if (now !== undefined) compare(`limits.${key}`, was, now, defaults);
  }

  compare("experts.lenses", legacy.experts?.lenses ?? [], converted.experts.lenses);
  // Version 1 always runs the release's orchestrator prompt: a legacy file that names none (with lenses to run) gets it as a default; one that names another differs.
  if ((legacy.experts?.lenses ?? []).length > 0) {
    const prompt = legacy.experts?.orchestratorPrompt;
    compare("experts.orchestratorPrompt", prompt, converted.experts.orchestratorPrompt, prompt === undefined ? defaults : differences);
  }
  compare("workspace.generatedPaths", legacy.workspace?.generatedPaths ?? [], converted.workspace.generatedPaths);
  compare("operations", isMap(legacy.operations)
    ? { url: legacy.operations.url, apps: legacy.operations.apps ?? [], recovery: legacy.operations.recovery ?? RELEASE_DEFAULTS.modules.operations.recovery }
    : undefined, converted.operations);
  compare("owner", legacy.owner, converted.owner);
  compare("delivery.requiredChecks", legacy.delivery?.requiredChecks ?? [], converted.delivery.requiredChecks);
  compare("delivery.oneWayPaths", legacy.delivery?.oneWayPaths ?? [], converted.delivery.oneWayPaths ?? []);
  compare("identities.legacyLogins", legacyLogins(legacy), legacyLogins(converted));

  // A runtime key the legacy file states must come out the same (a real difference otherwise, even with --accept-defaults);
  // one it omits is filled in with the release's value: a default the maintainer accepts.
  const runtimeKey = (path, was, now) => compare(`runtime.${path}`, was, now, was === undefined ? defaults : differences);
  for (const key of ["opencode", "browser"]) runtimeKey(key, legacy.runtime?.[key], converted.runtime[key]);
  // A legacy file with no model chain runs on whatever the environment says; version 1 writes the release's chain.
  runtimeKey("modelChain", legacy.runtime?.modelChain, converted.runtime.modelChain);
  for (const key of V1_KEYS.compaction) runtimeKey(`compaction.${key}`, legacy.runtime?.compaction?.[key], converted.runtime.compaction[key]);
  return { differences, defaults };
}

/** Every difference, real and release default, in one list. */
export function equivalenceDifferences(legacy, converted) {
  const { differences, defaults } = equivalenceReport(legacy, converted);
  return [...differences, ...defaults];
}
