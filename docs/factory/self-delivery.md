# Mordecai self-delivery

> For new installs use `mordecai init`; this page documents the legacy copied-workflow install and the self-delivery runbook. See the [README](../../README.md) and [Deliver your first issue](../tutorials/deliver-your-first-issue.md).

The default-branch workflow orchestrates the bootstrap. Every delivery and
review job checks out the same owner-selected 40-character
`FACTORY_RUNTIME_SHA`. The issue candidate starts at the workflow's
default-branch commit. It never replaces the runtime checkout.

- **Implementation** runs in a container with a read-only runtime mount and
  issue snapshot. The model can edit candidate files. A separate container
  without credentials creates the commit and bundle.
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

## Verifying the Factory Review check

Do not count a green check named `Factory Review` until you have confirmed that
its run for the pull request's current head came from the enrolled reviewer
App. In GitHub's PR view, the newest commit is the current head and following
the `Factory Review` check's **Details** link opens that run; the source
identity and head are explicit in the Checks API:

```bash
HEAD="$(gh pr view <PR> --repo <OWNER/REPO> --json headRefOid --jq .headRefOid)"
gh api "repos/<OWNER/REPO>/commits/$HEAD/check-runs?check_name=Factory%20Review&filter=all&per_page=100" --paginate \
  --jq '.check_runs[] | {id, name, head_sha, status, conclusion, title: .output.title, app_slug: .app.slug, app_id: .app.id}'
```

Accept the newest enrolled-App run only when all of these hold:

- `head_sha` exactly equals the freshly read `HEAD` (the full 40-character
  SHA, not only the short form shown in the PR view);
- `app_slug` and `app_id` match the enrolled reviewer App: in this bootstrap,
  the `FACTORY_APP_SLUG` and `FACTORY_APP_ID` repository variables
  (`mordecai-factory` here); for a split reviewer identity, compare against
  that reviewer's enrolled slug/id instead. A same-named check from any other
  App does not count;
- `status` is `completed`. `conclusion: success` is an approval; `failure`
  may be a refusal or `title: "Incomplete review"`, never a pass. No run, or
  a run that has not completed, is pending/missing — not a pass. If several
  runs qualify, the highest `id` is the current one.

After a new commit lands, `headRefOid` changes and a green run for the
previous SHA is stale for the current head, even though it remains visible on
the old commit. Re-read `HEAD` immediately before relying on the check and
repeat the lookup; a push between the two commands means starting over. For a
merge-only push the signed review comment may still name the earlier head,
but the publisher re-issues the check on the new head, so require the new
exact-head run rather than trusting the old check or the comment alone.

To roll back, pause, cancel any in-flight factory runs, then select the previous
known-good trusted SHA. Run setup again before resuming. Changes to trusted
workflow or pin management require an owner-reviewed PR. Restore a workflow
with a reviewed revert when needed.

## Deterministic validation

Run `bash scripts/factory/gate.sh` with Node.js 24 and Git. When it runs in
Mordecai's own checkout it first runs `scripts/factory/check-neutral.mjs`, which
fails when any tracked file names a person, an employer or another project; it
holds only hashes of the forbidden words, so it names none of them. The command runs
tests with local repositories, a simulated GitHub endpoint, and synthetic
handoffs. The suite exercises the same admission, budget, publication, repair
generation, and merge decisions used by the workflows. It also reproduces a
partial publication, then checks that a retry finishes the existing PR.

Each admitted model attempt reserves a ledger entry before inference. A crashed
attempt consumes its issue and UTC-day slots. An authenticated owner
`/factory resume` resets the issue counter. The daily limit still applies. During the pilot,
remove `factory:blocked` and reapply `ready-for-agent` as the owner after
resolving the cause and waiting for the UTC-day budget to reopen.

## Local GitHub App onboarding

Use Node.js 24 and an owner-authenticated `gh` session. Use a reviewed checkout
of this repository as the enrollment source.

### CLI (`npx`)

`bin/mordecai.mjs` (the `mordecai` bin in `package.json`) is a pure
passthrough to `scripts/factory/onboard.mjs`, which owns dispatch:
`register` defaults to the URL-parameter template (`register --manifest`
keeps the loopback flow). From a checkout: `node bin/mordecai.mjs register`.
Without a checkout, straight from GitHub — no npm account needed. Pin the
ref to an owner-approved tag/SHA for enrollment commands that receive keys:

```sh
npx --yes github:OWNER/mordecai#v1 mordecai register        # opens the pre-filled form
npx --yes github:OWNER/mordecai#<approved-sha> mordecai enroll --apply --repo OWNER/REPO --model PROVIDER/MODEL --app-id ID --key-file PATH
```

A first enrollment needs a checkout (template enumeration shells out to
`git`); the no-checkout form suits repeat enrollment and registration.

Publishing the same bin to npm (`npm login`, then `npm publish` from a
release checkout) makes it `npx --yes mordecai register`; that publish step
is an owner decision (registry name/credentials), not part of enrollment.

1. For a new App there are two official registration templates. The
   URL-parameter template is simplest for a one-off registration: it opens
   GitHub's registration form pre-filled and needs no local server —
   `mordecai register` (see "CLI" above) opens it, or open it directly:
   `https://github.com/settings/apps/new?name=mordecai-factory&url=https%3A%2F%2Fgithub.com%2FOWNER%2Fmordecai&public=false&webhook_active=false&contents=write&pull_requests=write&issues=write&checks=write&actions=read`.
   Submit it, note the numeric App ID on the App settings page, and generate
   a private key there (Private keys), saving the `.pem` locally. The
   manifest flow instead captures the PEM automatically through a loopback
   callback: `node scripts/factory/onboard.mjs register --manifest --name 'Mordecai Factory' --key-file /path/to/new.pem`
   (or via the CLI: `mordecai register --manifest --name 'Mordecai Factory' --key-file /path/to/new.pem`).
   Use the numeric App ID for enrollment.
2. For an existing App, run
   `node scripts/factory/onboard.mjs existing --app-slug APP_SLUG`.
   Open the resulting installation page. Use its numeric App ID and a local
   private key it already owns.
3. On GitHub, choose **Only select repositories** and approve each intended
   repository. The installer checks the App's access and permissions for each
   selected repository.
4. Preview enrollment with
   `node scripts/factory/onboard.mjs enroll --repo OWNER/REPO --model PROVIDER/MODEL --dry-run`.
   To apply it, add `--apply --app-id APP_ID --key-file /path/to/app.pem`.
   Supply the provider key with `--model-key-file /path/to/model-key`
   or configure it in the repository's `factory-model` environment.
    Repeat `--repo` and add `--share-app-key` to enroll several repositories
   owned by the same account. Each repository's administrators and trusted
   workflows must be trusted with all installations on the shared App.
   Use separate Apps across ownership boundaries.
5. For a new consumer, review and merge the draft config PR, then repeat
   enrollment while paused. Repositories with overlapping files need a
   reviewed integration PR. Inspect the dry-run conflicts for those paths.
   The owner needs a Git transport allowed to push workflow files, such as SSH
   or an OAuth credential with the `workflow` scope.
   Enrollment preserves existing secrets and creates independent review
   signing keys for repositories that have none.
6. Run `node scripts/factory/onboard.mjs setup --repo OWNER/REPO`. This
   validates owner-only updates, source-bound checks, and protected
   environments before dispatching the setup workflow. Wait for the
   workflow to verify all role tokens and provider-key configuration.
7. For the pilot, run
   `node scripts/factory/onboard.mjs activate --repo OWNER/REPO --pilot ISSUE --setup-run RUN_ID`.
   Apply `ready-for-agent` as the owner after activation. Pick a
   documentation-only issue as the pilot.

The bootstrap installer expects GitHub.com and a `main` default branch.
Consumers review their own validation commands before activation. Register
each app and install it through GitHub's consent screens.


After the pilot PR merges and its run evidence is recorded, pause and remove
the pilot issue restriction before admitting roadmap issues. Offer them in
numeric order, one at a time after the preceding change has merged.
Keep manual merges during this rollout; the number of concurrent changes is
whatever `limits.concurrentChanges` in `factory.yaml` says, still one Change
per Issue.

**Raising `limits.concurrentChanges` — how it activates.** The admit and delivery jobs
check out `FACTORY_RUNTIME_SHA`, not `main`, so the cap and the lease
arithmetic (a delivered Change and its live lease occupy one slot, not two)
take effect at the pin, not at merge. Rollout, in order: tag the merge commit,
set `FACTORY_RUNTIME_SHA` to that tag's SHA, leave `FACTORY_MAX_IN_FLIGHT`
unset so `factory.yaml` stays the single source, then re-run `factory: setup
check`. Until the pin moves, the janitor may offer one Issue the older admitter
refuses at cap 1; that run starts no work.
