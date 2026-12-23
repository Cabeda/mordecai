/**
 * Does a GitHub workflow file accept `workflow_call`? Only a real trigger counts: a key of the `on:` block
 * (map form), an entry of `on: [a, b]` / a `- item` list, or the scalar `on: workflow_call`. A comment,
 * a job named workflow_call, or the word inside a string never does.
 */

const stripComment = (line) => line.replace(/(^|\s)#.*$/, "$1").replace(/\s+$/, "");
const unquote = (text) => text.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
const indentOf = (line) => line.length - line.trimStart().length;

/** Splits `a, b: {c, d}, e` on the commas that are not inside brackets or braces. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const character of text) {
    if ("[{".includes(character)) depth += 1;
    if ("]}".includes(character)) depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += character;
  }
  if (current.trim() !== "") parts.push(current);
  return parts;
}

/** The text of a flow collection that starts at `first` and may continue on the next lines. */
function flowText(first, following) {
  const open = first[0];
  const close = open === "[" ? "]" : "}";
  let text = first;
  let depth = 0;
  const count = (value) => {
    for (const character of value) {
      if (character === open) depth += 1;
      if (character === close) depth -= 1;
    }
  };
  count(first);
  for (const line of following) {
    if (depth <= 0) break;
    text += ` ${line.trim()}`;
    count(line);
  }
  return text.slice(1, text.lastIndexOf(close) < 0 ? undefined : text.lastIndexOf(close));
}

/** The names under the top-level `on:` key of a workflow file, in file order. */
export function workflowTriggers(source) {
  const lines = String(source).split(/\r?\n/).map(stripComment);
  const start = lines.findIndex((line) => /^(?:on|"on"|'on')\s*:/.test(line));
  if (start < 0) return [];
  const rest = lines[start].slice(lines[start].indexOf(":") + 1).trim();
  if (rest.startsWith("[")) return splitTopLevel(flowText(rest, lines.slice(start + 1))).map(unquote).filter(Boolean);
  if (rest.startsWith("{")) {
    return splitTopLevel(flowText(rest, lines.slice(start + 1)))
      .map((entry) => unquote(entry.split(":")[0]))
      .filter(Boolean);
  }
  if (rest !== "") return [unquote(rest)];

  const names = [];
  let base;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    const indent = indentOf(line);
    if (indent === 0) break;
    base ??= indent;
    if (indent !== base) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) names.push(unquote(item[1]));
    else {
      const key = /^\s*("[^"]*"|'[^']*'|[^\s:][^:]*?)\s*:(?:\s|$)/.exec(line);
      if (key) names.push(unquote(key[1]));
    }
  }
  return names;
}

export const acceptsWorkflowCall = (source) => workflowTriggers(source).includes("workflow_call");
