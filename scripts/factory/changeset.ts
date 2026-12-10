/**
 * Changeset identity (handoff P1.1, lite): stable per issue+base, revision =
 * head. Stamped into the delivered PR body by deliver.ts so every revision of
 * an issue's work links back to one changeset regardless of branch suffix or
 * title churn. The signed review marker already binds the exact head SHA;
 * this binds the lineage (which issue, branched from which base).
 */
export interface Changeset {
  /** Stable across repairs of the same attempt lineage. */
  id: string;
  /** Immutable per revision: id + "@" + head. */
  revision: string;
}

const short = (sha: string) => sha.trim().slice(0, 7);

export function changesetFor(issue: number, baseSha: string, headSha: string): Changeset {
  const id = `${issue}@${short(baseSha)}`;
  return { id, revision: `${id}@${short(headSha)}` };
}

export function changesetMarker(issue: number, baseSha: string, headSha: string): string {
  return `<!-- factory:changeset:${changesetFor(issue, baseSha, headSha).revision} -->`;
}

export function parseChangeset(body: string): string | null {
  const match = /<!-- factory:changeset:([^\s]+) -->/.exec(body);
  return match ? match[1] : null;
}
