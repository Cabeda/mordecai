# Adoption roadmap

This page explains how a team adopts Mordecai one module at a time, and which work makes each step possible. It records design intent. The [reference](../reference/factory-yaml.md) pages describe what ships today.

## Team workflow

Start with one existing pull request and the team's current CI and approval rules. A first review should say which commit was reviewed, what needs attention and who acts next. Teams can start with a preview, publish advisory findings, or explicitly require a review check alongside human approvals.

Reuse the agents and CI commands the team already runs. Mordecai handles admission, the evidence required for each action, and the handoff to a person. Keep policy in `factory.yaml`, show its effective scope and provenance in `explain`, and match the CLI release to the pinned runtime. The [agent maintenance comparison](agent-maintenance-landscape.md) explains the alternatives behind these choices.

## Why adoption has to be gradual

Three kinds of teams reviewed the design: a large organisation on GitHub, a data and ML team on self-hosted GitLab, and a solo open-source maintainer. Each would start with a review on one directory. All three named the same reasons they would remove it within a week:

| Problem | Where it comes from today |
|---|---|
| A new comment on every push | `review-publication.ts` posts a new comment each time and never edits the previous one. |
| A catch-up schedule every 30 minutes that cannot be turned off | `factory-reviewer.yml` runs 48 times a day for each repository. |
| No way to scope or shape the review | The review module has no setting for paths, authors, labels, triggers, drafts, severity, comment style or language. |
| No cost control and no choice of model endpoint | There is no budget, no per-module limit and no base URL. Teams that cannot send source code to a third-party key stop here. |
| A large footprint for review only | One App, two environments, three secrets (including a signing key that only delivery needs), six variables and a fixed required check. |
| A setup that needs an unreleased commit | No release contains callable workflows, so you pin a 40-character SHA. |
| No exit and no record | There is no `remove` command and no report of what Mordecai posted or what it cost. |
| Fixed names and destinations | Most labels are hard-coded, and scheduled findings can only become GitHub issues. |
| Triage is bundled into delivery | Turning on triage grants `contents: write` to four roles. |
| A runner failure blocks review | An execution failure needs its own check result and retry path (#58). |

On GitLab nothing runs yet. The review entry point is missing, the component path assumes gitlab.com, the runtime is fetched from github.com, and protected variables do not reach merge-request pipelines on unprotected branches.

## Principles

1. **Nothing writes until you choose it.** A module starts with `publish: summary`, which writes only the job summary: no comment, no check, no label.
2. **Each behaviour is its own module.** You can turn modules on in any order, scope them to paths, and switch one off by removing its key. The only dependencies are real ones: merging needs review, and the repair loop needs the implementer.
3. **The footprint grows with what you enable.** Review only means one App, one model credential and one workflow. The signing key, environments, labels and rulesets arrive with delivery.
4. **Mordecai follows your conventions.** You choose label names, where findings go, comment style, check mode, triggers, language and who gets mentioned. By default nobody is mentioned.
5. **You choose the model endpoint and its budget.** Every run reports tokens and cost. When a limit is reached, the run is skipped and the reason is recorded.
6. **You can see everything it did and remove it**, with `mordecai report` and `mordecai remove`.
7. **Releases are tagged and can be mirrored.** You install from a tag. The runtime repository and the component host are configurable.

## Target configuration

This is the shape `factory.yaml` has today. Every key validates now. A key whose runtime is not built yet is marked `accepted, not yet active (#NNN)` by `mordecai explain`; it becomes active when its work item lands. The [reference](../reference/factory-yaml.md) lists each one.

```yaml
version: 1
model: { endpoint: https://llm-gateway.example.com/v1, tokenFrom: LLM_TOKEN }  # optional
budget: { monthlyUsd: 20, onExceed: pause }
labels: { finding: "type::bug", digest: "type::report", ready: ready-for-agent }
runtime: { repository: example-org/mordecai-mirror }                         # optional mirror
forge: { gitlab: { host: gitlab.example.com, componentPath: platform/mordecai } }

modules:
  review:
    publish: comment            # summary | comment
    comment: update             # update | new | none
    check: none                 # none | neutral | <context name>
    include: [services/payments/**]
    exclude: ["**/*.lock", "**/generated/**"]
    skip: { drafts: true, authors: [renovate[bot]], labels: [no-ai-review] }
    trigger: [opened, ready_for_review]   # or label:<name> | push | manual
    catchUp: off                # off | hourly | <cron>
    minSeverity: medium
    maxFindings: 5
    language: en
    limits: { reviewsPerDay: 20, maxDiffLines: 1500 }
  botPullRequests:
    authors: [renovate[bot], dependabot[bot]]
    action: review              # review | label | merge-when-green
  scheduledReview:
    schedule: "0 8 * * 1"
    experts: [security, architecture]
    publish: digest             # summary | digest | issues | webhook
    sink: { webhook: https://tracker-bridge.example.com/hooks/mordecai }
    limits: { maxFindings: 5 }
    pauseWhenNoiseAbove: 0.5    # share of findings closed as noise
  triage: { mode: advise }      # advise | handle
  delivery: { pilot: true, repair: false }
  merge: { scope: bots }        # bots | twoWayDoors
```

## Phases

You can take phases in any order unless a dependency is listed. Each phase has evidence for moving on and a one-key rollback. Mordecai drops back a phase on its own after a revert, an incident, or a noise rate above the threshold.

| Phase | What | Depends on | Evidence to move on | Rollback |
|---|---|---|---|---|
| −1 Replay | Compare Mordecai with the team's current tool on historical regressions and similar healthy PRs. Pin their historical base and head. | — | Record confirmed findings, misses, noise, latency, usage and maintainer minutes | — |
| 0 Shadow | `review.publish: summary` to preview findings and inspect what the policy would decide. | — | Maintainers confirm a useful share of findings. Execution failures are reported separately from review verdicts. | Remove the key |
| 1 Review | Review one existing PR, then choose optional triggers and scope. Publish one updatable result. The maintainer can require the review check and keep human approval rules in place. | — | The sample meets the team's usefulness and usage targets, and someone can act on every failed review. | Turn off publication and remove the required check through the repository ruleset if enabled |
| 2 Bot pull requests | Review lane for dependency bots | — | Your judgement | Remove the key |
| 3 Scheduled review | Summary, then digest, then capped issues | — | Findings turned into commits, from `report`; noise under the threshold | `publish: summary` |
| 4 Triage | Advise, then handle | — | At least 90% of advised labels accepted on a sample | `mode: advise` |
| 5 Implementer | Offer one issue or opt one existing PR into repair for a selected failing check. Name the active repair owner, cap retries and show the next action. | Phase 1 and required checks | Validated changes land with less maintainer time. Track reverts and interventions. | Remove `delivery` |
| 6 Merge | Use the forge's native merge mechanism for eligible bot PRs and two-way changes where it can enforce current evidence. | Phase 1 and required checks | Checks and approvals remain enforced through a head change. No unauthorized merges. | Remove `merge` and disarm any outstanding auto-merge requests |
| Owner decisions | Route one-way changes to the owner inbox with the approved head and the decision needed. The owner approves in the PR thread. | Review evidence | Report waiting decisions separately from landed work. | — |

Retain the team's human approval and Code Owner requirements at every phase. Report landed work, work waiting for the owner, blocked or deferred items, and closures without a change. Track quota pauses and manual interventions as part of the pilot.

## Work items

| Item | Scope | Milestone |
|---|---|---|
| #142 Release | A tagged release with callable workflows; configurable runtime repository; no mutable `@v1` inside pinned workflows; browser download only when a module needs it | M1 |
| #58 | Report an infrastructure failure as "did not run", with no verdict | M1 |
| #56 | A change can use a runtime entry point it introduces | M1 |
| #162 Oversized reviews | Cover the full change in bounded inputs and require complete review evidence on the current commit | M1 |
| #126 | Project- and owner-neutral runtime: owner, legacy logins and one-way paths come from configuration | M1 |
| #143 Review controls | include, exclude, skip, trigger, `catchUp: off` by default, `comment: update`, `check: none \| neutral`, minSeverity, maxFindings, language | M1 |
| #144 Shadow mode | `publish: summary` writes nothing to the repository | M1 |
| #145 Minimal footprint | No signing key or environments until delivery; `mordecai plan` prints what an install needs, for a security review | M1 |
| #146 Model and budget | `model.endpoint`, `tokenFrom`, per-module limits, a global budget, cost per run | M1 |
| #147 Report and remove | `mordecai report` and `mordecai remove [--module]` | M1 |
| #148 Replay | Local historical replay with a cost estimate, saved labelled cases and a comparison with an incumbent | M1 |
| #149 Trust page | Advisory review, a required check from the reviewer App, and human approval rules | M1 |
| #158 Owner inbox | One notification per unresolved condition, with a run link and a next decision or retry | M1 |
| #161 Upgrade PRs | Open a reviewable caller update from the matching CLI and numbered release | M1 |
| #150, #87 Scheduled review | Period digests, capped findings, noise auto-pause, and a comparison with GitHub Agentic Workflows | M2 |
| #159 Maintainer expert | Use bounded live-run and replay evidence to propose changes to review scope, instructions or limits | M2 |
| #160 Feedback intake | Export explicitly marked findings as neutral reports, deduplicated against open Mordecai issues | M2 |
| #151 Labels and sinks | Label map; sinks for summary, GitHub issues, GitLab issues with scoped labels, webhook and file | M2 |
| #152 Bot lane | Review and label dependency-bot pull requests | M2 |
| #153, #154, #129 GitLab | Credential design for protected variables; component host and mirror; review and scheduled review behind the forge port (#129); `init --forge gitlab`; `sync` refuses until the pipeline can run; a GitLab emulator for tests | M3 |
| #155 Triage | Its own module, advise then handle, with `issues: write` only. Evaluate an existing workflow backend. | M4 |
| Delivery reliability | #67, #53, #105, #137, #86. Pilot one opted-in repair and report what landed and what still waits. | M5 |
| #156 Trust levels | Evidence per phase, automatic demotion, shown in `explain` | M5 |
| #64, #83 Merge | Offer eligible current heads to the forge, with separate owner approval for one-way changes | M6 |
| #157 and later | Hide keys that do not run yet; then tools and skills that run (#52, #131); the egress proxy (#65); fleet work (#6–#12); stacked pull requests (#139) | M7 |

## Milestones

- **M1, a review you can trust on GitHub.** Done when a maintainer installs a numbered release, reviews an existing PR, can compare replay results with an incumbent, and can distinguish passing review, code refusal and execution failure.
- **M2, scheduled review and bot pull requests.** Done when a weekly digest is the only output.
- **M3, GitLab parity for M1 and M2.** Run a review and scheduled preview on a live self-managed project after the GitHub pilot. Record version, credentials, runner requirements and how setup compares with Duo where available.
- **M4, triage.**
- **M5, delivery pilot.**
- **M6, merge.**
- **M7, later work.**
