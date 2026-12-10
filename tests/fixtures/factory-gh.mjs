#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

const stateFile = process.env.FACTORY_FIXTURE_STATE;
if (!stateFile) throw new Error("Missing GitHub fixture state");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const [resource, action] = process.argv.slice(2);
const save = () => writeFileSync(stateFile, JSON.stringify(state));
switch (`${resource} ${action}`) {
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
    save();
    console.log(state.pull.url);
    break;
  case "pr edit":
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
    break;
  default:
    throw new Error(`Unexpected fixture request: ${resource} ${action}`);
}
