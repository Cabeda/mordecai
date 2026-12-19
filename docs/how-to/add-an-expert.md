# Add an expert

An expert is a reviewer with one focus, such as security or architecture. Mordecai ships eight built-in experts: `ux`, `security`, `qa`, `tester`, `devops`, `architecture`, `sre` and `product`. A custom expert is your own Markdown instructions in your repository. It has its own name.

## Status: accepted, not yet active (#159)

Today a custom expert is a name that validates and nothing more.

- The config loader checks only the shape of the name: lowercase letters, digits and hyphens, starting with a letter, at least two characters. It does not look for the file.
- `mordecai explain` marks each custom name `custom, .mordecai/experts/<name>.md; accepted, not yet active (#159)`.
- Nothing at run time reads the instruction file or runs the expert. The scheduled review runs only the built-in experts in its list, and a list with no built-in expert has nothing to run (`explain` says so).

Do not rely on a custom expert doing anything yet.

## Where the file goes

A custom expert is the file `.mordecai/experts/<name>.md` in your repository. There is no `experts:` map and no `tools:` map in `factory.yaml`: both are rejected, and so are `skills` and a per-role `model` (#157). Name the expert in an `experts` list:

```yaml
version: 1
modules:
  review:
    experts: [security, api-review]
  scheduledReview:
    experts: [security, api-review]
```

Create the file first, so it is there when custom experts run:

```sh
mkdir -p .mordecai/experts
printf '%s\n' '# API review: instructions not written yet' > .mordecai/experts/api-review.md
```

A custom expert cannot override a built-in one: a name that is built in always means the built-in.

## Security rules for the design

These rules describe how custom experts will run. They are the design, in [modular-adoption.md §5](../factory/design/modular-adoption.md). They are not enforced yet because nothing runs a custom expert.

- Instructions are read from the default branch at the pinned runtime, never from a pull request head. A pull request that changes them is a configuration change reviewed like any other.
- Every expert returns an `ExpertResult` JSON document, and only the publisher job signs. See the [expert contract](../reference/expert-contract.md).
- The publisher strips `<!-- factory:… -->` markers from finding text, caps lengths and counts, and checks paths before it publishes.

## Check

```sh
mordecai explain --module scheduledReview
```

The output lists each name under `Experts`. A custom name appears as `custom, .mordecai/experts/api-review.md; accepted, not yet active (#159)`, and the resolved-values table marks it `(custom, not run)`.
