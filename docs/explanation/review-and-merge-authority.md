# Review and merge authority

A Mordecai review records evidence for a commit. Maintainers choose whether GitHub requires that evidence before merging. Human approval and Code Owner rules remain under the repository's control.

## What you see on a pull request

| Result | Where it appears | What to do |
|---|---|---|
| Review passed | The reviewer App marks `Factory Review` successful on the reviewed commit and publishes a signed comment. | Check the existing CI and approvals. |
| Review found a problem | The check fails and the signed review describes the findings. | Read the findings and push a fix or discuss the decision. |
| Review execution failed | The check says **Review did not complete** and links to the run. | Check the reason, then retry with `mordecai try --pr N`. If setup failed before identifying the commit or publishing, use the Actions run for details. |

Set the GitHub Actions repository variable `FACTORY_NATIVE_APPROVALS` to
`true` to have the App submit a formal approving review for a new passing
verdict on the reviewed commit. Verify how your ruleset counts App reviews
before enabling this on a repository that requires human review. GitHub
forbids an App from approving a PR it authored. Mordecai publishes a signed
comment when native approvals are disabled or GitHub rejects the submission.
The signed verdict and required check remain available in either case.

## Choose whether the check is required

On GitHub, use a branch ruleset to require `Factory Review` from the configured reviewer App. Keep **Require a pull request before merging**, required human reviews, Code Owner approvals, and required CI as independent rules. Review the ruleset's bypass list before activating delivery. Start with a repository whose PRs the reviewer can reach. The current reviewer skips forks and drafts. [GitHub ruleset options](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

For GitLab, keep the bot identity outside the eligible groups and users in MR approval rules and CODEOWNERS. Review execution on GitLab is tracked in #153. [GitLab approval rules](https://docs.gitlab.com/user/project/merge_requests/approvals/rules/)

## What each module changes

| Module | Forge writes |
|---|---|
| `review` | Signed PR review comments and commit checks. |
| `scheduledReview` | A run summary, digest issue, or issues with findings, depending on its publication mode. |
| `triage` | Issue comments or labels through the delivery workflow when enabled. |
| `delivery` | Branches and pull requests for admitted work, with issue and PR updates for progress and repairs. |
| `merge` | With `scope: twoWayDoors`, eligible changes can merge after the configured checks and review pass. |
| `operations` | Operational reporting and, when explicitly enabled, a restart of a configured app. |
| `botPullRequests` | Planned in #152. |

See the [permissions reference](../reference/permissions.md) for scopes and how to inspect them. Changes to protected paths such as workflow and runtime policy files are one-way doors and require the owner's express approval in the PR thread. [Protected paths](../reference/one-way-paths.md)

If you authored the PR on GitHub, post your approval as a conversation comment
from the configured owner account. Name the PR and the full commit SHA you
approve for merge. GitHub reserves the formal approving review for another
person. Any required forge checks and reviews still apply.
