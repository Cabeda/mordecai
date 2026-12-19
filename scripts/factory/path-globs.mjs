/**
 * Repository path globs a repository declares in factory.yaml
 * (`modules.delivery.oneWayPaths`, legacy `delivery.oneWayPaths`).
 *
 * Syntax, tested against a repository-relative path with `/` separators:
 *   `*`   any characters except `/`
 *   `**`  any characters including `/` (`**` followed by `/` also matches zero directories)
 *   `?`   one character except `/`
 *   a trailing `/` matches everything under that directory
 *   anything else is literal and case-sensitive
 * Dependency-free: factory jobs run with no install.
 */

const MAX_GLOB_LENGTH = 200;

/** @returns {string | null} what is wrong with a path glob, or null when it is acceptable. */
export function pathGlobProblem(value) {
  if (typeof value !== "string" || value.trim() === "") return "expected a non-empty string";
  if (value.length > MAX_GLOB_LENGTH) return `longer than ${MAX_GLOB_LENGTH} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\\]/.test(value)) return "contains a control or backslash character";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.startsWith("~")) return "must not be absolute";
  if (value.split("/").includes("..")) return "must not contain '..'";
  return null;
}

/** @param {string} glob a glob accepted by pathGlobProblem */
export function pathGlobToRegExp(glob) {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      if (glob[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(glob.endsWith("/") ? `^${source}.*$` : `^${source}$`);
}

/** The one-way rules a list of globs describes. Throws on a glob pathGlobProblem rejects. */
export function oneWayRules(globs) {
  return (globs ?? []).map((glob) => {
    const problem = pathGlobProblem(glob);
    if (problem) throw new Error(`Invalid oneWayPaths entry ${JSON.stringify(glob)}: ${problem}`);
    return { match: pathGlobToRegExp(glob), why: "a one-way path declared in factory.yaml" };
  });
}
