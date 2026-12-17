# Add an expert

An expert is a reviewer with one focus, such as security or architecture. Mordecai ships eight built-in experts for the daily review: `ux`, `security`, `qa`, `tester`, `devops`, `architecture`, `sre` and `product`. A custom expert is your own Markdown instructions that replace or extend them.

## Status: accepted and validated; not yet executed

Today the `experts:` section of a v1 `factory.yaml` is configuration only.

- The config loader validates it. A bad path, a missing `instructions` key or an unknown tool is an error that names the key path.
- `mordecai explain` shows each custom expert, its instruction file and its tools.
- Nothing at run time reads the instruction file or runs the expert. I searched `scripts/`, `.github/` and `.opencode/` for the consumers of `customExperts`: only `mordecai explain` reads it.

Do not rely on a custom expert doing anything yet. One more caution: the names in `modules.dailyReview.experts` become the lens list of the daily run, and each lens runs as an agent called `daily/<name>`. Only the eight built-in names have an agent file. If you list a custom name there, the daily run has no instructions for it. I have not run that case. Test with `publish: preview` first.

## Configure it

```yaml
version: 1
modules:
  dailyReview:
    experts: [security, architecture]

experts:
  architecture:
    instructions: .github/mordecai/architecture.md
    tools: [serviceCatalog]      # optional; each name must be defined under `tools`

tools:
  serviceCatalog:
    type: mcp
    url: https://catalog.internal.example/mcp
    tokenFrom: SERVICE_CATALOG_TOKEN
```

The `tools:` block is required here because `architecture` names `serviceCatalog`. Without it the config fails validation. See [Add an MCP tool](add-an-mcp-tool.md).

Rules the validator enforces:

- The name is lowercase letters and hyphens, at least two characters.
- `instructions` is required. It is a repository-relative path that ends in `.md`, without `..`, a leading `/`, a drive letter, a backslash or control characters.
- `tools` lists names defined under the top-level `tools:` key. See [Add an MCP tool](add-an-mcp-tool.md).
- Unknown keys are errors. Only `instructions` and `tools` are accepted.
- An expert key written with no value is an error. Write the map.

## Security rules for the design

These rules describe how custom experts will run. They are the design, in [modular-adoption.md §5](../factory/design/modular-adoption.md). They are not enforced yet because nothing runs a custom expert.

- Instructions are read from the default branch at the pinned runtime, never from a pull request head. A pull request that changes them is a configuration change reviewed like any other.
- An expert that has tools runs in its own job or container, with only its own `tokenFrom` secret in the environment.
- Every expert returns an `ExpertResult` JSON document, and only the publisher job signs. See the [expert contract](../reference/expert-contract.md).
- The publisher strips `<!-- factory:… -->` markers from finding text, caps lengths and counts, and checks paths before it publishes.

## Check

```sh
mordecai explain --module dailyReview
```

The output lists the custom expert as `custom, instructions .github/mordecai/architecture.md`, marked `(validated, not executed yet)`, with its tools.
