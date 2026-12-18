#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

const stateFile = process.env.FACTORY_FIXTURE_STATE;
if (!stateFile) throw new Error("Missing GitHub fixture state");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const [resource, action] = process.argv.slice(2);
const save = () => writeFileSync(stateFile, JSON.stringify(state));
// `gh api repos/<owner>/<repo>/issues/<n> --jq ...` (label read): the action
// slot carries the whole path, so match the resource before the switch.
if (resource === "api") {
  console.log(JSON.stringify(state.labels ?? []));
} else switch (`${resource} ${action}`) {
  case "auth setup-git":
    break;
  case "pr list":
    if (state.pull) console.log(state.pull.number);
    break;
  case "pr view":
    console.log(state.pull.url);
    break;
  case "pr create":
    if (state.pull) throw new Error("Duplicate pull request");
    state.pull = { number: 33, url: "https://github.invalid/fixture/factory/pull/33" };
    if (state.record) {
      const bodyAt = process.argv.indexOf("--body-file");
      state.createdBody = bodyAt >= 0 ? readFileSync(process.argv[bodyAt + 1], "utf8") : null;
      state.createdDraft = process.argv.includes("--draft");
    }
    save();
    console.log(state.pull.url);
    break;
  case "pr edit":
    if (state.record) {
      state.prLabels = process.argv.filter((arg, i) => process.argv[i - 1] === "--add-label");
    }
    if (state.failLabelOnce) {
      state.failLabelOnce = false;
      save();
      process.exitCode = 1;
    } else {
      state.reviewable = true;
      save();
    }
    break;
  case "issue comment":
    if (state.record) {
      state.issueComment = process.argv[process.argv.indexOf("--body") + 1];
      save();
    }
    break;
  case "issue edit":
    if (!state.record) throw new Error("Unexpected issue edit");
    state.issueLabel = process.argv[process.argv.indexOf("--add-label") + 1];
    save();
    break;
  default:
    throw new Error(`Unexpected fixture request: ${resource} ${action}`);
}
