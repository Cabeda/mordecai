## Review

**Blocking: off-by-one in `sum`.** `src/sum.js:3` loops while `index <= values.length`,
so the last pass reads `values[values.length]`, which is `undefined`, and `sum([1, 2])`
returns `NaN`.

Fix: use `index < values.length`.
