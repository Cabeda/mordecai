/**
 * Role permission lattice. The token mint is the only place a workflow's
 * requested scopes are checked against `factory.yaml`; the check must rank
 * levels, not test for the single string "write", or `admin` slips past a
 * `read` profile.
 *
 * CLI (for workflows): `role-permissions.mjs enabled <role>` writes
 * `enabled=true|false` to $GITHUB_OUTPUT (and prints it), so a job can skip,
 * not fail, the work of a role whose module factory.yaml leaves disabled.
 */
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RANK = { read: 1, write: 2, admin: 3 };

export function permissionExceeds(requested, allowed) {
  if (!(requested in RANK) || !(allowed in RANK)) return true;
  return RANK[requested] > RANK[allowed];
}

/**
 * The module that gives each role its permissions (modules.mjs
 * `modulePermissions`; a test pins the two together). Used only to tell the
 * maintainer what to enable.
 */
export const ROLE_MODULE = Object.freeze({
  orchestrator: "dailyReview",
  implementer: "delivery",
  repairer: "delivery",
  integrator: "delivery",
  reviewer: "pullRequestReview",
  merger: "delivery (with merge: twoWayDoors)",
  janitor: "delivery",
  operator: "operations",
  sweeper: "delivery",
});

const isEmpty = (permissions) =>
  !permissions || typeof permissions !== "object" || Object.keys(permissions).length === 0;

/** True when factory.yaml grants the role at least one scope. */
export function roleEnabled(config, role) {
  return !isEmpty(config?.roles?.[role]?.permissions);
}

function disabledMessage(role) {
  const module = Object.hasOwn(ROLE_MODULE, role) ? ROLE_MODULE[role] : undefined;
  return module
    ? `Role ${role} has no permissions: it is disabled by factory.yaml modules. Enable modules.${module} to use it.`
    : `Role ${role} has no permissions in factory.yaml.`;
}

/**
 * The exact permission map to request for `role`, or a thrown Error.
 *
 * Fails closed on an empty request: an installation token created with no
 * `permissions` (or `{}`) carries every permission the installation has, so
 * "nothing requested" must never reach the API. A role whose profile is empty
 * (a module factory.yaml does not enable) is refused with the module to enable.
 */
export function mintPermissions(role, requested, allowed) {
  if (isEmpty(allowed) || Array.isArray(allowed)) throw new Error(disabledMessage(role));
  // `undefined` = the job asked for nothing specific: the role's profile.
  const permissions = requested === undefined ? allowed : requested;
  if (isEmpty(permissions) || Array.isArray(permissions)) {
    throw new Error(`Refusing to mint a token for role ${role} with no permissions: an empty request means every installation permission.`);
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (!Object.hasOwn(allowed, scope) || permissionExceeds(level, allowed[scope])) {
      throw new Error(`Permission ${scope}:${level} exceeds role profile`);
    }
  }
  return permissions;
}

async function main(argv) {
  const [mode, role] = argv;
  if (mode !== "enabled" || !role) {
    console.error("usage: role-permissions.mjs enabled <role>");
    return 2;
  }
  const { loadConfig } = await import("./config.mjs");
  const enabled = roleEnabled(loadConfig(), role);
  if (!enabled) console.log(`::notice title=Role ${role}::${disabledMessage(role)}`);
  const line = `enabled=${enabled}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  process.stdout.write(line);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; },
  );
}
