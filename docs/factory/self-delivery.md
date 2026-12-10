# Mordecai self-delivery

The default-branch workflow orchestrates the bootstrap. Every delivery and
review job checks out the same owner-selected 40-character
`FACTORY_RUNTIME_SHA`. The issue candidate starts at the workflow's
default-branch commit. It never replaces the runtime checkout.

- **Implementation** runs in a container with a read-only runtime mount and
  issue snapshot. The model container receives provider credentials only.
- **Validation** inspects the bounded bundle and runs the pinned gate against
  that candidate in a fresh container without network or credentials.
- **Publication** rechecks the owner offer, default branch and validated head
  before minting the App token. Workflow proposals stay in the run artifact.
- **Review** reads the candidate Git objects. A separate job signs the exact
  commit with `FACTORY_REVIEW_KEY` and posts an App-sourced check.

Configure `factory-model` and `factory-publish` to allow only the default branch.
Give the App access to the selected repository and the permissions used by the
role profiles. Keep its private key and the review key in `factory-publish`
and provider keys in `factory-model`. Use a repository-specific review key.
Main requires a PR, source-bound checks, and owner-controlled updates through
a separate update ruleset with no App bypass.

Leave `FACTORY_PAUSED=true` through setup. Leave `FACTORY_AUTOMERGE` and
`FACTORY_AUXILIARY` unset. Set `FACTORY_PILOT_ISSUE` to the low-risk issue before
activation. An owner-applied `ready-for-agent` label is an offer. The setup
workflow must pass before the owner offers work. A successful pilot has an App
PR, its exact-head CI and Factory Review check, and a manual merge.

To roll back, pause, cancel any in-flight factory runs, then select the previous
known-good trusted SHA. Run setup again before resuming. Changes to trusted
workflow or pin management require an owner-reviewed PR. Restore a workflow
with a reviewed revert when needed.

## Deterministic validation

Run `bash scripts/factory/gate.sh` with Node.js 24 and Git. The command runs
tests with local repositories, a simulated GitHub endpoint, and synthetic
handoffs. The suite exercises the same admission, budget, publication, repair
generation, and merge decisions used by the workflows. It also reproduces a
partial publication, then checks that a retry finishes the existing PR.

Each admitted model attempt reserves a ledger entry before inference. A crashed
attempt consumes its issue and UTC-day slots. An authenticated owner
`/factory resume` resets the issue counter. The daily limit still applies.
