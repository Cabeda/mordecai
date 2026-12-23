# How it works

This page explains the parts of Mordecai and why they are arranged this way. It condenses [the operating manual](../factory/README.md) and [self-delivery](../factory/self-delivery.md) and adds the module layer. For commands, see the [CLI reference](../reference/cli.md).

## Modules

You choose what Mordecai does. Each choice is a module in `factory.yaml`.

| Module | What it does |
|---|---|
| `review` | Reviews pull requests from branches in your repository and publishes a signed review. |
| `botPullRequests` | A lane for dependency-bot pull requests. Accepted, not yet active (#152). |
| `scheduledReview` | Runs experts over the default branch on a schedule and publishes a job summary, a digest, or issues. |
| `triage` | Assesses new issues and offers them to delivery. Holds `issues: write` and nothing else. |
| `delivery` | Turns an issue you offer into a reviewed pull request, repairs it, and hands it to you. |
| `merge` | Merges changes that are green, reviewed on the exact head and touch no one-way door. |
| `operations` | Probes a health URL and reports, or restarts named apps once. |

Modules are independent, with two real dependencies: merging needs review, and delivery runs review. A review-only repository never gets a labels setup, a ruleset, a Gate 1 script or write access to code. Each module asks the GitHub App for only the permissions its roles hold. See [Permissions](../reference/permissions.md).

Mordecai merges nothing unless you enable `modules.merge` with `scope: twoWayDoors`. Even then it merges only changes whose undo is one revert. See [One-way paths](../reference/one-way-paths.md).

## From `factory.yaml` to a run

1. **Configuration.** `factory.yaml` with `version: 1` names the modules. A loader validates it, fills every missing value from the release defaults, and turns it into the internal shape that about twenty scripts read. Then `FACTORY_*` environment variables override it. See [factory.yaml](../reference/factory-yaml.md).
2. **The generated caller.** `mordecai sync` writes one workflow, `.github/workflows/mordecai.yml`. Each enabled module becomes jobs that call a reusable workflow in a pinned Mordecai release. The file lists the union of the modules' triggers, and each job runs only for the events its workflow was built for. Do not edit it. `sync --check` reports drift.
3. **The pin.** A job's `uses:` names a full commit SHA, with the tag as a comment. The same SHA goes to the called workflow as `runtime-ref`, so the trusted scripts come from that commit. A release upgrade is a one-line diff. See [Upgrade Mordecai](../how-to/upgrade-mordecai.md).
4. **A role runs.** Each workflow job is one role: reviewer, implementer, repairer, integrator, merger, janitor, operator, orchestrator or sweeper. It mints a short-lived GitHub token with that role's permissions and does its one job.

Teams that own their Actions orchestration can call the reusable workflows directly. See [Call the reusable workflows](../how-to/call-the-reusable-workflows.md).

## State lives in GitHub

There is no daemon and no database. Every role is an event or a cron, and the state is labels and comments on issues and pull requests. A run can die at any point, and the next one reads the truth from GitHub.

| Label | Meaning |
|---|---|
| `ready-for-agent` | Offered to the factory by you or by the trusted promotion policy. |
| `factory:review` | Waiting for you. This is the factory's only success state. |
| `factory:blocked` | A budget is spent or the target is unreachable. It waits for a person. |
| `factory:explored` | An evidenced finding from a daily review, waiting for triage. It starts no implementation. |
| `factory:digest` | The daily review's digest issue. |
| `needs-human` | A decision only you can make, such as a one-way door. |

`FACTORY_PAUSED=true` stops every entry point. Mordecai changes it only in the commands listed in [Operate and recover](../how-to/operate-and-recover.md#pause-everything). You change it with `gh variable set`.

## The delivery loop

```text
ready-for-agent issue
  → implement in a workspace, run Gate 1, open a change on a factory/* branch
  → Gate 2 (your CI) and an independent review, signed to the exact head
  → findings or red checks: repair rounds on the same branch, up to the budget
  → merge gate: green + approved on the exact head + two-way door → merged
  → anything else → you decide: factory:review, needs-human or factory:blocked
```

Gate 1 is a script you own (`scripts/factory/gate.sh`) or the checks in `delivery.checks.required`. Gate 2 is your CI. A green gate is evidence, not an opinion. Each admitted model attempt is written to a ledger before inference starts, so a crash still costs a slot.

The reviewer judges the change and writes a verdict. It holds no approval authority and writes no code: a reviewer that repaired its own finding would stop being an independent check. The repair rounds belong to a separate role.

The repair budget is `limits.attemptsPerTask`. The release default is 3. Mordecai's own `factory.yaml` sets 10. Past the budget the issue is blocked with the evidence and waits for you.

## Trust boundaries

Everything the model reads is untrusted: issue text, comments, pull request files and its own earlier output. The design keeps credentials away from it.

- **The runtime is pinned.** The trusted scripts come from the owner-selected commit, never from the pull request under review. A change to the runtime or the policy reaches authority only through review and a new pin.
- **Two environments split the secrets.** `factory-model` holds the model provider key. `factory-publish` holds the App key and the review signing key `FACTORY_REVIEW_KEY`. Both allow only the default branch, and neither holds the other's secrets.
- **The signing key is only in the publish job.** The model job produces a review as data. A separate job signs the exact commit with `FACTORY_REVIEW_KEY` and posts the check. The model never sees a publication key.
- **The verdict binds to the head.** A signed marker names the exact head commit, and the diff's patch-id when it applies. A push after the review makes the verdict stale. The merge gate reads the marker and verifies the signature, not a job status.
- **Roles hold the least permission.** Each token carries only its role's permissions. The App can never hold `administration` or `workflows`.
- **Implementation is contained.** The model edits candidate files in a container with a read-only runtime mount and no credentials. A separate container creates the commit. Validation runs the gate in a fresh container without network or credentials. Publication rechecks the owner's offer, the default branch and the validated head before it mints a token.
- **Forks and bots get no secrets.** A pull request from a fork, and a run started by Dependabot, receive no repository secrets, so Mordecai skips them.
- **Output is sanitized.** Before a publisher writes finding text, it strips `<!-- factory:… -->` markers and every other HTML comment, control characters and live `@mentions`, and caps lengths. A model cannot forge a signed marker or a deduplication marker. See the [expert contract](../reference/expert-contract.md).
- **One-way doors keep a human.** A change that touches the workflows that run Mordecai, its own decision code, dependencies, migrations or credentials is never merged by a machine. See [One-way paths](../reference/one-way-paths.md).

## Daily review

The daily review is separate from delivery on purpose. Experts read a snapshot of the default branch and return findings in one validated shape. The publisher files them according to `publish` and never adds `ready-for-agent`. Promotion to the delivery queue runs only when the delivery module is on and the `triage` module is set to `handle`. The implementing model cannot promote its own finding.

## Forges

GitHub is the supported forge. `mordecai sync` also generates a GitLab configuration for review modules, and a GitLab adapter exists behind the `Forge` port in `scripts/factory/forge/`. The review path still calls `gh` directly, so running reviews on GitLab is not supported yet. The [evals design](../factory/design/evals.md) lists what each journey supports on each forge. The [design note](../factory/design/modular-adoption.md) explains the decisions behind the module layer.
