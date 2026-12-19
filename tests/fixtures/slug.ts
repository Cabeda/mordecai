import { canonicalGitlabProject, canonicalRepository } from "../../scripts/factory/repository.mjs";

/** The canonical Mordecai repository (`owner/name`), read from package.json like the runtime does. */
export const SLUG = canonicalRepository();
/** The same repository as a GitLab project path. */
export const GITLAB_SLUG = canonicalGitlabProject();
