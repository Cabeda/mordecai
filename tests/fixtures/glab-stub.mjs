#!/usr/bin/env node
// A stateful stand-in for `glab api` against one GitLab project. Tests copy it
// to `<bin>/glab` and put that directory first on PATH, so no test reaches a
// network. State lives in the JSON file named by GLAB_STUB_STATE:
//   { project, labels: [name], clock, nextId, calls: [argv],
//     issues: [item], mrs: [item] }
// where an item is a raw GitLab payload (`iid`, `id`, `state`, `labels`, plus
// MR fields) with extra `notes` and `events` arrays holding raw notes and
// resource_label_events. Every invocation's argv is appended to `calls`.
// `failures: [{ contains, code, message? }]` makes matching requests fail.
import { readFileSync, writeFileSync } from "node:fs";

const stateFile = process.env.GLAB_STUB_STATE;
if (!stateFile) throw new Error("Missing glab stub state");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const argv = process.argv.slice(2);
state.calls ??= [];
state.calls.push(argv);
const save = () => writeFileSync(stateFile, JSON.stringify(state));

const fail = (code, message) => {
  save();
  console.log(JSON.stringify({ message }));
  console.error(`glab: ${message} (HTTP ${code})`);
  process.exit(1);
};
const ok = (body) => {
  save();
  console.log(JSON.stringify(body));
  process.exit(0);
};

if (argv[0] !== "api") fail(400, `unsupported command ${argv[0]}`);
let method = "GET";
let endpoint;
const fields = {};
for (let i = 1; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--method") method = argv[++i];
  else if (arg === "--raw-field") {
    const pair = argv[++i];
    const at = pair.indexOf("=");
    fields[pair.slice(0, at)] = pair.slice(at + 1);
  } else if (arg.startsWith("--")) fail(400, `unsupported flag ${arg}`);
  else if (endpoint === undefined) endpoint = arg;
  else fail(400, "more than one endpoint");
}
if (endpoint === undefined) fail(400, "no endpoint");
// `failures: [{ contains, code }]` makes any request whose "METHOD endpoint" contains the text fail.
for (const failure of state.failures ?? []) {
  if (`${method} ${endpoint}`.includes(failure.contains)) fail(failure.code, failure.message ?? "injected failure");
}

// Timestamps leave in the instance's +02:00 offset, so adapters must normalise.
const stamp = () => {
  state.clock = (state.clock ?? 0) + 1;
  return new Date(Date.UTC(2026, 0, 3, 11, 0, state.clock) + 2 * 3600 * 1000).toISOString().replace("Z", "+02:00");
};
const id = () => {
  state.nextId = (state.nextId ?? 1000) + 1;
  return state.nextId;
};

const url = new URL(endpoint, "https://gitlab.invalid/");
const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
if (parts[0] !== "projects" || parts[1] !== state.project) fail(404, "404 Project Not Found");
const [, , collection, rawIid, sub] = parts;
const page = (rows) => {
  const per = Number(url.searchParams.get("per_page") ?? 20);
  const at = Number(url.searchParams.get("page") ?? 1);
  return rows.slice((at - 1) * per, at * per);
};
const strip = ({ notes, events, ...payload }) => payload;

if (collection === "labels" && rawIid === undefined) {
  if (method !== "POST") fail(405, "405 Method Not Allowed");
  if (!fields.name) fail(400, "name is missing");
  if (state.labels.includes(fields.name)) fail(409, "Label already exists");
  state.labels.push(fields.name);
  ok({ id: id(), name: fields.name, color: fields.color });
}

const pool = collection === "issues" ? state.issues : collection === "merge_requests" ? state.mrs : undefined;
if (!pool) fail(404, "404 Not Found");

if (rawIid === undefined) {
  if (method !== "GET") fail(405, "405 Method Not Allowed");
  const wanted = (url.searchParams.get("labels") ?? "").split(",").filter(Boolean);
  const stateParam = url.searchParams.get("state");
  const rows = pool.filter(item => (!stateParam || item.state === stateParam) && wanted.every(label => item.labels.includes(label)));
  ok(page(rows.map(strip)));
}

const item = pool.find(candidate => String(candidate.iid) === rawIid);
if (!item) fail(404, "404 Not found");

if (sub === undefined) {
  if (method === "GET") ok(strip(item));
  if (method !== "PUT") fail(405, "405 Method Not Allowed");
  const split = (value) => (value ?? "").split(",").filter(Boolean);
  for (const label of split(fields.add_labels)) {
    if (!state.labels.includes(label)) state.labels.push(label); // GitLab creates unknown labels on add
    if (!item.labels.includes(label)) {
      item.labels.push(label);
      item.events.push({ id: id(), action: "add", label: { name: label }, created_at: stamp() });
    }
  }
  for (const label of split(fields.remove_labels)) {
    if (item.labels.includes(label)) {
      item.labels = item.labels.filter(existing => existing !== label);
      item.events.push({ id: id(), action: "remove", label: { name: label }, created_at: stamp() });
    }
  }
  ok(strip(item));
}
if (sub === "notes") {
  if (method === "POST") {
    if (!fields.body?.trim()) fail(400, "body is empty");
    const note = { id: id(), body: fields.body, author: { username: "bot-user" }, system: false, created_at: stamp() };
    item.notes.push(note);
    ok(note);
  }
  if (method !== "GET") fail(405, "405 Method Not Allowed");
  const rows = [...item.notes].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  ok(page(url.searchParams.get("sort") === "asc" ? rows : rows.reverse())); // GitLab's default is newest first
}
if (sub === "resource_label_events" && method === "GET") ok(page(item.events));
fail(404, "404 Not Found");
