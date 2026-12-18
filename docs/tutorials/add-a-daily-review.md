# Add a daily review

You will turn on a scheduled review of your codebase, preview its first report, and then choose how it publishes. It takes about 10 minutes. You need a repository that already has Mordecai installed. If you do not have one, start with [Review your first pull request](review-your-first-pull-request.md).

The daily review never queues work for delivery. It never adds `ready-for-agent`.

## 1. Enable the module

Edit `factory.yaml`:

```yaml
version: 1
modules:
  pullRequestReview: {}
  dailyReview: {}
```

`{}` means "use this release's defaults": every day at 07:17 UTC, all eight built-in experts (`ux`, `security`, `qa`, `tester`, `devops`, `architecture`, `sre`, `product`), and `publish: digest`.

A legacy `factory.yaml` has no `version` key. With a `modules:` key it fails with:

```text
factory.yaml: modules: requires a version: 1 line in factory.yaml; run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file.
```

Convert the file first. Run that command with the pin from [Pin a commit](review-your-first-pull-request.md#pin-a-commit), then apply the plan. It converts `factory.yaml` to version 1 and writes the generated workflow. See [Convert factory.yaml to version 1](../how-to/migrate-from-copied-workflows.md#convert-factoryyaml-to-version-1).

If the legacy file had `experts`, the conversion already writes a `dailyReview:` block under `modules`. Edit that block in place. Do not add a second one. A second `dailyReview:` key fails with:

```text
duplicate key: dailyReview under modules (line N); it is already enabled above — edit that block instead of adding another
```

Otherwise, add `dailyReview: {}` under `modules` as shown above.

`init` does not add a module to an existing `factory.yaml`. If `factory.yaml` exists and does not enable `dailyReview`, `init` exits 2 and prints:

```text
factory.yaml exists and does not enable dailyReview. Add this under modules, then run mordecai sync again:
```

Add `dailyReview: {}` under `modules` as shown above, then run `mordecai sync`.

Quote the schedule if you change it. Mordecai's parser accepts an unquoted cron expression, but it warns:

```text
modules.dailyReview.schedule: quote it ("* * * * *"); other YAML tools read a leading * as an alias
```

To choose your own schedule, time zone, experts or publishing mode:

```yaml
  dailyReview:
    schedule: "0 8 * * 1-5"       # quote it: other YAML tools read a leading * as an alias
    timezone: Europe/Lisbon
    experts: [architecture, security]
    publish: preview              # preview | digest | issue
```

## 2. See what it will do

```sh
mordecai explain --module dailyReview
```

You get the schedule, the experts, and what it publishes. For `publish: preview`, the `Publishes` line reads:

```text
Publishes    a job summary only; nothing is posted
```

## 3. Regenerate the workflow

```sh
mordecai sync --dry-run --sha <commit> --runtime PATH
mordecai sync --sha <commit> --runtime PATH
```

Pass the same pin you gave `init`. `--dry-run` prints the diff and writes nothing. The second command writes `.github/workflows/mordecai.yml` and prints one summary line, such as `updated .github/workflows/mordecai.yml (+A -D lines)`. The cron expression is written into the file, because GitHub does not read schedules from configuration at run time. A schedule change is therefore a workflow change you review. The `timezone` becomes the schedule item's `timezone:` key. Commit `factory.yaml` and the workflow in one pull request. Merge it.

If the repository was installed with `mordecai init`, the App needs `issues: write` to publish a digest or issues. With `publish: preview` it needs only `issues: read`. If you start with a review-only App, grant the extra permission before you switch off `preview`. See [Permissions](../reference/permissions.md).

## 4. Preview the first report

```sh
mordecai try --repo OWNER/REPO --module dailyReview
```

`try` dispatches the `daily-review` job in preview mode and prints the link. Preview writes the report to the run's job summary and to an artifact. It makes no GitHub writes.

## 5. Choose how it publishes

| `publish` | Result |
|---|---|
| `preview` | The job summary and an artifact only. |
| `digest` | One issue per day titled `Mordecai daily review YYYY-MM-DD`, labelled `factory:digest`. Today's issue is edited, never duplicated. This is the default. |
| `issue` | One `factory:explored` issue per finding, at most 5 per run, deduplicated by fingerprint, plus the digest that links them. |

Change the value in `factory.yaml`, run `mordecai sync`, and merge the result. A manual run from the Actions tab can override the mode for that run.

Findings are validated against the [expert contract](../reference/expert-contract.md) before anything is published. Text is sanitized, and a result that fails validation is reported and never published.

## Next

- [Add an expert](../how-to/add-an-expert.md) and [add a skill](../how-to/add-a-skill.md).
- [Deliver your first issue](deliver-your-first-issue.md).
