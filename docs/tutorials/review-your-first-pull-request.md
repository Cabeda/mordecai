# Review your first pull request

You will connect Mordecai to one repository and get a signed review on one open pull request. It takes about 15 minutes. Mordecai merges nothing in this tutorial.

The `Factory Review` check reports the review of a specific commit. Keep GitHub's human and Code Owner approvals in your ruleset. If the check says **Review did not complete**, open its run link, resolve the reported problem, and retry with `mordecai try --pr N`. A repository that requires this check still waits for a successful review. [Review and merge authority](../explanation/review-and-merge-authority.md)

## Before you start

- Node.js 24 or later and `gh`, signed in as an administrator of the repository.
- A repository on GitHub with at least one open pull request from a branch in the same repository. Mordecai skips forks and drafts.
- A model provider key in a file, for example `~/mordecai-model.key`. The default model is `opencode-go/muse-ember-1.1-free`, which uses `OPENCODE_API_KEY`.
- Either a GitHub App you already own, with its private key (`.pem`) and numeric App ID, or permission to create one.

Run the commands from a checkout of the Mordecai release you want to use, or from any directory if `mordecai` is on your `PATH`. The examples use `mordecai`; from a checkout, run `node bin/mordecai.mjs` instead.

## Pin a commit

No Mordecai release has callable workflows yet, so `init` cannot pick a release for you. Pin a commit of `OWNER/mordecai` that has them. Every example in these docs uses this pin, and the other pages link here instead of repeating it.

1. Clone `OWNER/mordecai` to a directory `PATH`, for example `~/src/mordecai`.
2. Check out the commit that includes modular adoption. Before PR #140 merges, use any commit of the `feat/modular-adoption` branch. After it merges, use the merge commit or `main`.
3. Run `git -C PATH rev-parse HEAD`. Its output is `<commit>`, a full 40-character SHA.

An untagged commit is accepted. Plans and `explain` show it as `untagged`.

Worked example, with `~/src/mordecai` as `PATH`:

```sh
git clone https://github.com/OWNER/mordecai ~/src/mordecai
git -C ~/src/mordecai checkout feat/modular-adoption
node ~/src/mordecai/bin/mordecai.mjs init --module review --repo OWNER/REPO \
  --sha $(git -C ~/src/mordecai rev-parse HEAD) --runtime ~/src/mordecai --dry-run
```

Drop `--dry-run` for the real run in step 2.

Pass `--sha <commit>` and `--runtime PATH`. `--runtime` lets Mordecai check the pin without the network, and it refuses a commit whose workflows cannot be called.

## 1. Preview the plan

```sh
mordecai init --module review --repo OWNER/REPO \
  --sha <commit> --runtime PATH --dry-run
```

`--dry-run` changes nothing. It prints the GitHub App permissions Mordecai will request, the environments, secrets and variables it will set, and the body of the adoption pull request. The body has a section titled `Set by mordecai init on a real run (not in this diff; not checked)`. It lists what a real run sets, and a dry run does not check those items. For this module the permissions are `contents: read`, `pull_requests: write`, `issues: read` and `checks: write`. It exits 2 if the pin cannot be called. When gh cannot tell what is configured, it adds `Inputs still needed for a real run (if not already configured): ...` and lists the inputs.

On a `factory.yaml` without `version: 1`, `--dry-run` refuses with the same message as a real run. The check runs before `gh` sign-in. The dry-run text is:

```text
factory.yaml in the working tree has no `version: 1` line, and this release reads only version 1: init keeps it unchanged; rewrite it as a version 1 file (docs/reference/factory-yaml.md) first.
```

Rewrite the file first; see the [factory.yaml reference](../reference/factory-yaml.md).

Usage errors, a `gh` sign-in failure and a `factory.yaml` that cannot be loaded exit 2. A `factory.yaml` without `version: 1` makes `init` exit 1. A mistyped flag prints `Did you mean --<flag>?`.

## 2. Connect and set up

With an existing App:

```sh
mordecai init --module review --repo OWNER/REPO \
  --app-id 123456 --key-file ~/my-app.pem \
  --model-key-file ~/mordecai-model.key \
  --sha <commit> --runtime PATH
```

To create the App instead, replace `--app-id 123456` with `--create-app`, and give `--key-file` a path that does not exist yet. See [Connect a GitHub App](../how-to/connect-a-github-app.md).

A real run stops with a sign-in message and exits 2 when `gh` is not signed in. Run `gh auth login` and try again.

`init` then:

1. Checks that the App is installed on the repository and has the permissions the module needs.
2. Creates the `factory-publish` and `factory-model` environments.
3. Sets `FACTORY_APP_KEY`, `FACTORY_REVIEW_KEY` (generated, never shown) and your model key as environment secrets.
4. Sets the repository variables, including `FACTORY_PAUSED=true`.
5. Opens one pull request from `mordecai/adopt`.

`init` never pushes to your default branch and never overwrites an existing `factory.yaml`. If it stops, run the same command again. It skips what already exists.

## 3. Review the adoption pull request

The pull request adds two files:

- `factory.yaml`:

  ```yaml
  version: 1
  modules:
    review: {}
  ```

- `.github/workflows/mordecai.yml`, generated by `mordecai sync` and pinned to the full commit SHA you passed with `--sha`. Do not edit it by hand. Check for drift with `mordecai sync --check --sha <commit> --runtime PATH`. It fails when the file drifts, and also when the pin cannot be called. The drift message repeats the check's flags. Without `--runtime`, `--check` fetches the workflow files from `raw.githubusercontent.com`.

To regenerate it, run `mordecai sync --dry-run --sha <commit> --runtime PATH` to see the diff, then `mordecai sync --sha <commit> --runtime PATH` to write it. Mordecai prints one summary line when it writes.

The pull request body contains the output of `mordecai explain`. Read it. It says Mordecai reviews pull requests from branches in this repository, publishes one review comment and a `Factory Review` check per head, and never merges.

Merge the pull request.

## 4. Try it

After the adoption pull request is merged, run:

```sh
mordecai try --repo OWNER/REPO
```

`try` refuses until `.github/workflows/mordecai.yml` is on the default branch. Then it:

1. Lists open, non-draft pull requests from this repository. Pass `--pr N` to choose one, or answer the prompt. `try --issue` on review-only exits 2.
2. Asks before setting `FACTORY_PAUSED=false`. Pass `--yes` to skip the question.
3. Dispatches the `pull-request-review` job and prints the link to the run. If it cannot find the run, it prints the Actions URL for `mordecai.yml`.

When the run finishes, the review comment appears on the pull request. It carries a signed marker bound to the exact head commit, and the `Factory Review` check appears on that head.

If you have no open pull request, `try` still sets `FACTORY_PAUSED=false` and tells you that the next pull request opened in the repository will be reviewed.

## What you have now

- Every pull request opened, updated, reopened or marked ready from a branch in your repository gets a review.
- The review also runs every 30 minutes on a schedule. It catches events that GitHub did not deliver.
- Nothing is merged, labelled or pushed by Mordecai.
- To stop everything, run `gh variable set FACTORY_PAUSED --body true`. See [Operate and recover](../how-to/operate-and-recover.md).

## Next

- [Add a daily review](add-a-daily-review.md).
- [Upgrade Mordecai](../how-to/upgrade-mordecai.md) when a new release comes out.
