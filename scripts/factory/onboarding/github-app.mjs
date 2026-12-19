import { createSign, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { MODULE_NAMES, appPermissions } from "../modules.mjs";
import { canonicalRepository } from "../repository.mjs";

export const APP_PERMISSIONS = {
  actions: "read",
  checks: "write",
  contents: "write",
  issues: "write",
  pull_requests: "write",
};

const slugPattern = /^[a-z0-9][a-z0-9-]*$/i;
const github = "https://github.com";

const HOMEPAGE = `${github}/${canonicalRepository()}`;

/**
 * Official URL-parameter registration template: a pre-filled "new app" form.
 * Simpler than the manifest handshake for a one-off registration — the user
 * submits, then downloads the PEM by hand. See GitHub's "Registering a
 * GitHub App using URL parameters" guide.
 */
/** @param {string} name @param {Record<string, string>} [permissions] */
export function registrationUrl(name, permissions = APP_PERMISSIONS) {
  if (!name || name.length > 34) throw new Error("Choose a GitHub App name of up to 34 characters");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slugPattern.test(slug)) throw new Error("Choose a GitHub App name of up to 34 characters");
  const params = new URLSearchParams({
    name: slug, url: HOMEPAGE, public: "false", webhook_active: "false",
  });
  for (const [permission, level] of Object.entries(requiredPermissions(permissions))) params.set(permission, level);
  return `${github}/settings/apps/new?${params}`;
}

export function installUrl(slug) {
  if (!slugPattern.test(slug)) throw new Error("Invalid App slug");
  return `${github}/apps/${slug}/installations/new`;
}

/** @param {string} name @param {string} callback @param {Record<string, string>} [permissions] */
export function buildManifest(name, callback, permissions = APP_PERMISSIONS) {
  if (!name || name.length > 34) throw new Error("Choose a GitHub App name of up to 34 characters");
  const url = new URL(callback);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/callback" || !url.port) {
    throw new Error("The callback must use the installer's loopback listener");
  }
  const homepage = HOMEPAGE;
  return {
    name, url: homepage, redirect_url: url.href,
    // GitHub requires hook_attributes.url whenever hook_attributes is present,
    // even with the webhook inactive; omitting it yields: Error "url" wasn't supplied.
    hook_attributes: { active: false, url: homepage }, public: false,
    default_permissions: { ...requiredPermissions(permissions) }, default_events: [],
  };
}

export function verifyRegistration(params, expected) {
  const values = params.getAll("state");
  const state = values[0] ?? "";
  const codes = params.getAll("code");
  const code = codes[0] ?? "";
  if (values.length !== 1 || codes.length !== 1 || !/^[a-f0-9]{64}$/.test(state) ||
      !/^[a-f0-9]{64}$/.test(expected) || !timingSafeEqual(Buffer.from(state), Buffer.from(expected)) ||
      !/^[\w-]{8,300}$/.test(code)) throw new Error("Invalid registration callback");
  return code;
}

/** The private key could not sign: it is not the PEM GitHub generated for the App. */
export class AppKeyError extends Error {}

/** api.github.com could not be reached (no answer at all, as opposed to an HTTP error). */
export class GitHubUnreachableError extends Error {}

export function appJwt(id, pem, now = Math.floor(Date.now() / 1000)) {
  if (!/^\d+$/.test(String(id))) throw new Error("Use the numeric GitHub App ID");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: "RS256", typ: "JWT" });
  const body = encode({ iat: now - 60, exp: now + 540, iss: String(id) });
  const payload = `${head}.${body}`;
  let signature;
  try {
    signature = createSign("RSA-SHA256").update(payload).sign(pem).toString("base64url");
  } catch (error) {
    throw new AppKeyError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  return `${payload}.${signature}`;
}

export async function appApi(path, token, method = "GET") {
  let response;
  try {
    response = await fetch(`https://api.github.com/${path}`, {
      redirect: "error", method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const cause = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error);
    throw new GitHubUnreachableError(`Could not reach api.github.com to check the App installation: ${cause}`, { cause: error });
  }
  if (!response.ok) throw new Error(`GitHub App API returned HTTP ${response.status}`);
  return response.json();
}

export function verifySharedApp(repos, approved) {
  if (repos.length < 2) return;
  const owners = new Set(repos.map((repo) => repo.split("/")[0].toLowerCase()));
  if (owners.size !== 1 || !approved) {
    throw new Error("Shared App enrollment requires one repository owner and --share-app-key. Use separate Apps for separate owners.");
  }
}

const LEVEL_RANK = { read: 1, write: 2, admin: 3 };

/**
 * A permission set from either a `{ scope: level }` map or a modules view
 * (what `appPermissions` reads), so callers can pass whichever they hold.
 */
/** @param {any} [input] @returns {Record<string, string>} */
export function requiredPermissions(input = APP_PERMISSIONS) {
  if (input && MODULE_NAMES.some((name) => Object.hasOwn(input, name))) return appPermissions(input);
  return input;
}

/** Permissions the installation lacks (missing, or granted at a lower level). */
/** @param {Record<string, string>} required @param {Record<string, string> | null | undefined} actual */
export function permissionShortfalls(required, actual) {
  return Object.entries(required).filter(([scope, level]) =>
    (LEVEL_RANK[actual?.[scope]] ?? 0) < (LEVEL_RANK[level] ?? Infinity)).map(([scope, level]) => `${scope}:${level}`);
}

/** Permissions granted beyond what the modules need; `metadata` is always present and ignored. */
/** @param {Record<string, string>} required @param {Record<string, string> | null | undefined} actual */
export function permissionExtras(required, actual) {
  return Object.entries(actual ?? {}).filter(([scope, level]) =>
    scope !== "metadata" && (LEVEL_RANK[level] ?? 0) > (LEVEL_RANK[required[scope]] ?? 0)).map(([scope, level]) => `${scope}:${level}`);
}

/**
 * Blocking problems with an installation. It must grant at least `required`
 * (default: the full legacy set); extra permissions are a warning only, see
 * `installationWarnings`.
 * @param {any} app @param {any} installation @param {string} repo @param {any} [required] a permission map or a modules view
 */
export function installationProblems(app, installation, repo, required = APP_PERMISSIONS) {
  const problems = [];
  if (installation.app_id !== app.id || installation.suspended_at ||
      installation.repository_selection !== "selected" ||
      installation.account?.login?.toLowerCase() !== repo.split("/")[0].toLowerCase()) {
    problems.push("Install the App on the repository owner account using Only select repositories");
  }
  for (const shortfall of permissionShortfalls(requiredPermissions(required), installation.permissions)) {
    problems.push(`The installation requires ${shortfall}`);
  }
  for (const permission of ["administration", "workflows"]) {
    if (app.permissions?.[permission] || installation.permissions?.[permission]) {
      problems.push(`Use an App without the ${permission} permission`);
    }
  }
  return problems;
}

/** @param {any} app @param {any} installation @param {any} [required] */
export function installationWarnings(app, installation, required = APP_PERMISSIONS) {
  const extras = permissionExtras(requiredPermissions(required), installation.permissions)
    .filter((entry) => !/^(administration|workflows):/.test(entry));
  return extras.length ? [`The installation grants more than the enabled modules need (${extras.join(", ")}); consider lowering it`] : [];
}

/** @param {{ name: string, organization?: string, keyFile: string, permissions?: Record<string, string> }} options */
export async function registerApp({ name, organization, keyFile, permissions = APP_PERMISSIONS }) {
  if (organization && !slugPattern.test(organization)) throw new Error("Invalid organization name");
  const endpoint = organization ? `${github}/organizations/${organization}/settings/apps/new` : `${github}/settings/apps/new`;
  const state = randomBytes(32).toString("hex");
  let complete;
  let fail;
  const result = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  let origin;
  let consumed = false;
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'none'; form-action https://github.com; frame-ancestors 'none'");
    if (request.method !== "GET" || request.headers.host !== new URL(origin).host) {
      response.writeHead(400).end("Invalid request");
      return;
    }
    const url = new URL(request.url, origin);
    if (url.pathname === "/") {
      const manifest = escape(JSON.stringify(buildManifest(name, `${origin}/callback`, permissions)));
      response.end(`<!doctype html><meta charset="utf-8"><title>Register Mordecai</title>
        <form action="${endpoint}?state=${state}" method="post"><input type="hidden" name="manifest" value="${manifest}">
        <button>Continue to GitHub</button></form>`);
      return;
    }
    if (url.pathname !== "/callback" || consumed) {
      response.writeHead(404).end("Registration expired");
      return;
    }
    let code;
    try { code = verifyRegistration(url.searchParams, state); }
    catch {
      response.writeHead(400).end("Invalid registration callback");
      return;
    }
    consumed = true;
    try {
      const app = await appApi(`app-manifests/${encodeURIComponent(code)}/conversions`, undefined, "POST");
      const url = installUrl(app.slug);
      if (!Number.isSafeInteger(app.id) || typeof app.pem !== "string") throw new Error("GitHub did not return valid App credentials");
      writeFileSync(keyFile, app.pem, { mode: 0o600, flag: "wx" });
      response.end(`<!doctype html><meta charset="utf-8"><title>Install Mordecai</title>
        <a href="${url}">Install the App and select repositories</a>`);
      complete({ id: app.id, slug: app.slug, url });
    } catch (error) {
      response.writeHead(500).end("Registration failed. Check the local installer.");
      fail(error);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  console.log(`Open ${origin} to register the App on GitHub.`);
  const timer = setTimeout(() => fail(new Error("Local registration expired after ten minutes")), 600_000);
  try { return await result; }
  finally { clearTimeout(timer); server.close(); server.closeIdleConnections(); }
}
