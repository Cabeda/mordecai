# Add an MCP tool

An MCP tool gives a custom expert read access to a remote service, such as an internal service catalog. You declare the tool once under `tools:` and name it in an expert's `tools` list.

## Status: accepted and validated; not yet executed

Today `tools:` is configuration only.

- The config loader validates it.
- `mordecai explain` shows each tool's host and the secret name it reads its token from. It never shows a token.
- Nothing at run time starts a shim, reads the secret or calls the URL. I searched `scripts/`, `.github/` and `.opencode/` for consumers of `tools` and `tokenFrom`. Only `mordecai explain` reads them. No allow-list check on the secret name exists yet.

Because nothing uses the tool, adding one does not expose a secret. Do not store a real secret under the name you choose until the runtime documents the allow-list step.

## Configure it

```yaml
version: 1
modules:
  pullRequestReview: {}
  dailyReview: {}

experts:
  api-review:
    instructions: .github/mordecai/api-review.md
    tools: [serviceCatalog]

tools:
  serviceCatalog:
    type: mcp
    url: https://catalog.internal.example/mcp
    tokenFrom: SERVICE_CATALOG_TOKEN
```

Rules the validator enforces:

- The tool name starts with a letter and has only letters, digits and hyphens.
- `type`, `url` and `tokenFrom` are all required. `mcp` is the only type.
- `url` is an `https` URL with no credentials, query string or fragment.
- `tokenFrom` is the **name** of a secret, written in `UPPER_SNAKE_CASE`. It is never the token. A value that looks like a token is rejected. Names that start with `FACTORY_` or `GITHUB_` are rejected, so a tool cannot read Mordecai's own keys.
- Every tool an expert names must be defined under `tools`.

## Security rules for the design

From [modular-adoption.md §5](../factory/design/modular-adoption.md). They describe the intended runtime and are not enforced yet.

- `tokenFrom` must name a secret on an allow-list that you set in a trusted `factory-tools` environment. A pull request cannot make Mordecai read an arbitrary secret.
- A trusted shim started by the runner holds the token. It allows read-only methods and restricts the hosts it will call. The model never sees the token.
- The expert that uses the tool runs in its own job or container. Only its own `tokenFrom` secret is in that environment.
- Tool output is untrusted evidence. It cannot become a finding without the evidence rules in the [expert contract](../reference/expert-contract.md).

## Check

Create the instructions file first. The config check fails when it is missing. A one-line stub is enough:

```sh
mkdir -p .github/mordecai
printf '%s\n' '# API review: instructions not written yet' > .github/mordecai/api-review.md
```

```sh
mordecai explain --module dailyReview
```

You see a `Tool` row such as `serviceCatalog: mcp, host catalog.internal.example, token from secret SERVICE_CATALOG_TOKEN`. Declared custom experts and their `Tool` rows are listed even when the expert is not in `dailyReview.experts`. Such a row is marked `not in dailyReview.experts`.
