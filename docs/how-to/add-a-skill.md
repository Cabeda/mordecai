# Add a skill

A skill is a folder of Markdown instructions that teaches the reviewer how your project works, for example an API compatibility checklist. You list skills under `modules.pullRequestReview.skills`.

## Status: accepted and validated; not yet executed

Today `skills` is configuration only.

- The config loader validates each entry as a repository-relative path.
- `mordecai explain` lists them under `Skills`.
- Nothing at run time loads them. I searched `scripts/`, `.github/` and `.opencode/` for a consumer of `pullRequestReview.skills`. Only `mordecai explain` reads it.

Adding a skill does not change a review yet. Keep your instructions in the repository so they are ready when the runtime loads them.

## Configure it

```yaml
version: 1
modules:
  pullRequestReview:
    skills:
      - .agents/skills/api-compatibility
```

Rules the validator enforces:

- Each entry is a non-empty, repository-relative path. No leading `/`, drive letter, `~`, `..` segment, backslash or control character.
- The list has no duplicates.
- Unknown keys under `pullRequestReview` are errors. The only accepted key is `skills`.

## Security rules for the design

These come from [modular-adoption.md §5](../factory/design/modular-adoption.md) and are not enforced yet.

- Skills are read from the default branch at the pinned runtime, never from the pull request head. A pull request cannot change how it is reviewed. A pull request that edits a skill is a configuration change, reviewed like any other.
- A skill is instructions only. It gets no extra permissions, tools or secrets.
- The signed manifest of the review will record which skills ran, with their content hashes.

## Check

```sh
mordecai explain --module pullRequestReview
```

The output includes a `Skills` row with the paths you configured.
