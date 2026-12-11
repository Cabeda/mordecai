/**
 * Role permission lattice. The token mint is the only place a workflow's
 * requested scopes are checked against `factory.yaml`; the check must rank
 * levels, not test for the single string "write", or `admin` slips past a
 * `read` profile.
 */
const RANK = { read: 1, write: 2, admin: 3 };

export function permissionExceeds(requested, allowed) {
  if (!(requested in RANK) || !(allowed in RANK)) return true;
  return RANK[requested] > RANK[allowed];
}
