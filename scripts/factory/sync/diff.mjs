/**
 * Small dependency-free line diff for `mordecai sync`: enough to show a
 * maintainer what a regeneration changes. Not a patch format anyone applies.
 */

/** Split text into lines, ignoring one trailing newline. */
export function splitLines(text) {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Edit script between two line arrays: [{ op: " " | "-" | "+", line }].
 * Common prefix and suffix are trimmed first so the quadratic LCS table only
 * covers the changed middle.
 */
export function lineDiff(oldLines, newLines) {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const a = oldLines.slice(start, oldEnd);
  const b = newLines.slice(start, newEnd);
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ op: " ", line: oldLines[i] });
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ op: " ", line: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ op: "-", line: a[i++] });
    } else {
      ops.push({ op: "+", line: b[j++] });
    }
  }
  while (i < a.length) ops.push({ op: "-", line: a[i++] });
  while (j < b.length) ops.push({ op: "+", line: b[j++] });
  for (let k = oldEnd; k < oldLines.length; k++) ops.push({ op: " ", line: oldLines[k] });
  return ops;
}

/** Added and removed line counts for a pair of texts. */
export function diffStat(oldText, newText) {
  const ops = lineDiff(splitLines(oldText), splitLines(newText));
  return {
    added: ops.filter((entry) => entry.op === "+").length,
    removed: ops.filter((entry) => entry.op === "-").length,
  };
}

/** Unified diff with `context` lines around each change; "" when identical. */
export function unifiedDiff(oldText, newText, { oldLabel = "a", newLabel = "b", context = 3 } = {}) {
  const ops = lineDiff(splitLines(oldText), splitLines(newText));
  if (!ops.some((entry) => entry.op !== " ")) return "";
  const changed = [];
  ops.forEach((entry, index) => {
    if (entry.op !== " ") changed.push(index);
  });
  // Group changes whose context windows touch into one hunk.
  const hunks = [];
  for (const index of changed) {
    const last = hunks[hunks.length - 1];
    if (last && index - last.end <= 2 * context + 1) last.end = index;
    else hunks.push({ start: index, end: index });
  }
  const oldNumber = new Array(ops.length + 1);
  const newNumber = new Array(ops.length + 1);
  let oldLine = 1;
  let newLine = 1;
  ops.forEach((entry, index) => {
    oldNumber[index] = oldLine;
    newNumber[index] = newLine;
    if (entry.op !== "+") oldLine++;
    if (entry.op !== "-") newLine++;
  });
  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const hunk of hunks) {
    const from = Math.max(0, hunk.start - context);
    const to = Math.min(ops.length - 1, hunk.end + context);
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((entry) => entry.op !== "+").length;
    const newCount = slice.filter((entry) => entry.op !== "-").length;
    const oldStart = oldCount === 0 ? oldNumber[from] - 1 : oldNumber[from];
    const newStart = newCount === 0 ? newNumber[from] - 1 : newNumber[from];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const entry of slice) out.push(`${entry.op}${entry.line}`);
  }
  return `${out.join("\n")}\n`;
}
