/** Labels the daily publisher puts on the issues it files. No imports: `mordecai explain` reads them. */
export const EXPLORED_LABEL = "factory:explored";
// The digest is a report, not work: it must never carry a queue label
// (`next-issue.ts` reads `factory:explored` as fixer work).
export const DIGEST_LABEL = "factory:digest";
