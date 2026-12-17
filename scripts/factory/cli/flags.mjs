/**
 * Helpers shared by the command-line parsers: the flag a mistyped one most likely meant.
 */

/** Edit distance between two strings. */
export function distance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length];
}

/**
 * The line that names the declared flag closest to `unknown` (edit distance at most 2), or "" when none is near.
 * `unknown` and `declared` are spelled with their leading dashes (`--dry-ru`); a value (`--flag=value`) is ignored.
 * @param {string} unknown
 * @param {Iterable<string>} declared
 */
export function didYouMean(unknown, declared) {
  const flag = String(unknown).split("=")[0].toLowerCase();
  if (!flag.startsWith("--")) return "";
  const near = [...new Set(declared)]
    .map((name) => ({ name, d: distance(flag, name) }))
    .filter(({ d }) => d <= 2 && d > 0)
    .sort((a, b) => a.d - b.d)[0];
  return near ? `Did you mean ${near.name}?` : "";
}

/** The flag named by node:util parseArgs's "Unknown option '--x'" error, or undefined for any other parse error. */
export function unknownOptionOf(error) {
  return error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? /Unknown option '([^']+)'/.exec(error.message)?.[1] : undefined;
}

/** The message for a parseArgs error: the cause alone (never node's hint about `--`), then the suggestion on its own line. */
export function parseErrorMessage(error, declared) {
  const unknown = unknownOptionOf(error);
  const message = String(error?.message ?? error).split(". To specify")[0];
  const suggestion = unknown === undefined ? "" : didYouMean(unknown, declared);
  return suggestion ? `${message}\n${suggestion}` : message;
}
