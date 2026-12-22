#!/usr/bin/env node
/**
 * A recording `gh` for the E2 journeys. The eval runner puts a `gh` wrapper
 * for this file first on PATH, so the real entrypoints run unchanged against
 * state kept in a JSON file ($FAKE_GH_STATE) while every call is appended to
 * $FAKE_GH_LOG as one JSON line ({ argv, body? }).
 *
 * It answers only what the journeys use and exits 1 on anything else, so an
 * entrypoint that starts making a new call fails the journey instead of
 * passing silently:
 *
 *   gh pr view N --repo R --json F,...        those fields of the `pr` object of the state (R must be state.repo)
 *   gh pr diff N --repo R                     state.diff
 *   gh pr comment N --repo R --body TEXT | --body-file FILE   appends a comment by state.commentAuthor
 *                                             (a comment with no body fails, like gh; view and comment fail for any N other than state.pr.number: the stub holds one pull request)
 *   gh api --method POST repos/R/check-runs -f k=v ...   records a check run
 *   gh api [--paginate [--slurp]] repos/R/issues?...   issues of the state (state filter, default open; paging, at most 100 per page). Like gh:
 *                                             without --paginate one page (page/per_page, default 30); with it
 *                                             every page from `page` on, printed one array per page, or with
 *                                             --slurp as one array of the page arrays. --slurp alone is an error.
 *   gh api --method POST|PATCH repos/R/issues[/N] --input FILE   creates or edits an issue
 *
 * Writes are attributed to $FAKE_GH_AUTHOR.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const stateFile = process.env.FAKE_GH_STATE;
const logFile = process.env.FAKE_GH_LOG;
if (!stateFile || !logFile) {
  console.error("stub gh: FAKE_GH_STATE and FAKE_GH_LOG are required");
  process.exit(1);
}
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const argv = process.argv.slice(2);

const VALUE_FLAGS = new Set(["--method", "--input", "-f", "-F", "--repo", "--body", "--body-file", "--json", "--jq", "-H", "--header", "-X"]);
const positional = [];
const options = {};
const fields = {};
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (VALUE_FLAGS.has(arg)) {
    const value = argv[++index];
    if (arg === "-f" || arg === "-F") {
      const at = value.indexOf("=");
      fields[value.slice(0, at)] = value.slice(at + 1);
    } else options[arg] = value;
  } else if (arg.startsWith("--")) options[arg] = true;
  else positional.push(arg);
}

const call = { argv };
if (options["--input"]) call.body = JSON.parse(readFileSync(options["--input"], "utf8"));
appendFileSync(logFile, `${JSON.stringify(call)}\n`);

const out = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
const author = process.env.FAKE_GH_AUTHOR ?? "someone";
const now = () => new Date(Date.UTC(2026, 11, 17, 10, 0, state.tick = (state.tick ?? 0) + 1)).toISOString();

const [group, action] = positional;
// The state holds one pull request. Asking after another is a mistake in the entrypoint, not an empty answer.
if (group === "pr" && (action === "view" || action === "comment") && Number(positional[2]) !== state.pr?.number) {
  console.error(`stub gh: pull request #${positional[2]} not found (the state has #${state.pr?.number})`);
  process.exit(1);
}
if (group === "pr" && action === "view") {
  // Like gh: --repo must name the repository the state describes, and --json
  // projects the pull request onto the fields asked for (an unknown field is an error).
  const number = positional[2];
  if (!/^\d+$/.test(number ?? "")) {
    console.error(`stub gh: pr view needs a pull request number, got ${JSON.stringify(number)}`);
    process.exit(1);
  }
  if (state.repo !== undefined && options["--repo"] !== state.repo) {
    console.error(`stub gh: pr view --repo ${options["--repo"]} does not match ${state.repo}`);
    process.exit(1);
  }
  if (typeof options["--json"] !== "string" || options["--json"] === "") {
    console.error("stub gh: pr view needs --json FIELDS");
    process.exit(1);
  }
  const wanted = options["--json"].split(",");
  const unknown = wanted.filter((field) => !Object.hasOwn(state.pr, field));
  if (unknown.length) {
    console.error(`stub gh: Unknown JSON field: ${unknown.map((field) => JSON.stringify(field)).join(", ")}`);
    process.exit(1);
  }
  out(Object.fromEntries(wanted.map((field) => [field, state.pr[field]])));
} else if (group === "pr" && action === "diff") {
  process.stdout.write(state.diff ?? "");
} else if (group === "pr" && action === "comment") {
  // Like gh: the text comes from --body or --body-file (never both, never neither; a file may be empty only when --body-file says so).
  const inline = options["--body"];
  const file = options["--body-file"];
  if ((typeof inline !== "string" && typeof file !== "string") || (typeof inline === "string" && typeof file === "string")) {
    console.error("stub gh: pr comment needs --body TEXT or --body-file FILE");
    process.exit(1);
  }
  let body;
  try {
    body = typeof file === "string" ? readFileSync(file === "-" ? 0 : file, "utf8") : inline;
  } catch (error) {
    console.error(`stub gh: cannot read ${file}: ${error.message}`);
    process.exit(1);
  }
  state.pr.comments.push({ author: { login: state.commentAuthor }, body, createdAt: now() });
  save();
} else if (group === "api") {
  const method = options["--method"] ?? "GET";
  const route = positional[1];
  if (!route) {
    console.error("stub gh: api without a route");
    process.exit(1);
  }
  if (options["--slurp"] && !options["--paginate"]) {
    console.error("the `--paginate` option is required when using `--slurp`");
    process.exit(1);
  }
  if (method === "POST" && /^repos\/[^/]+\/[^/]+\/check-runs$/.test(route)) {
    state.checkRuns = [...(state.checkRuns ?? []), fields];
    save();
    out({ id: state.checkRuns.length });
  } else if (method === "POST" && /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/.test(route)) {
    if (Number(route.split("/").at(-2)) !== state.pr.number || fields.event !== "APPROVE" ||
        fields.commit_id !== state.pr.headRefOid || author === state.pr.author?.login || state.rejectApproval) {
      console.error("stub gh: formal approval rejected");
      process.exit(1);
    }
    state.pr.reviews.push({
      author: { login: author }, body: fields.body, state: "APPROVED",
      commit: { oid: fields.commit_id }, submittedAt: now(),
    });
    save();
    out({ state: "APPROVED" });
  } else if (method === "GET" && /^repos\/[^/]+\/[^/]+\/issues\?/.test(route)) {
    const url = new URL(`https://stub/${route}`);
    // Like GitHub: no state means open, and a page holds at most 100.
    const want = url.searchParams.get("state") ?? "open";
    const first = Number(url.searchParams.get("page") ?? 1);
    const per = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
    const rows = (state.issues ?? []).filter((issue) => want === "all" || issue.state === want);
    const pages = [];
    for (let page = first; ; page += 1) {
      const chunk = rows.slice((page - 1) * per, page * per);
      pages.push(chunk);
      if (!options["--paginate"] || chunk.length < per) break;
    }
    if (options["--slurp"]) out(pages);
    else for (const chunk of pages) out(chunk);
  } else if (method === "POST" && /^repos\/[^/]+\/[^/]+\/issues$/.test(route)) {
    state.next = state.next ?? 100;
    const number = state.next++;
    state.issues = [...(state.issues ?? []), {
      number, state: "open", title: call.body.title, body: call.body.body,
      labels: (call.body.labels ?? []).map((name) => ({ name })), user: { login: author }, closed_at: null,
    }];
    save();
    out({ number });
  } else if (method === "PATCH" && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(route)) {
    const number = Number(route.split("/").at(-1));
    Object.assign(state.issues.find((issue) => issue.number === number), call.body);
    save();
    out({ number });
  } else {
    console.error(`stub gh: unexpected api call: ${method} ${route}`);
    process.exit(1);
  }
} else {
  console.error(`stub gh: unexpected call: gh ${argv.join(" ")}`);
  process.exit(1);
}
