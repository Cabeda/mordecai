#!/usr/bin/env bash
# Mordecai one-command setup: everything scriptable for the minimum master bot.
#
# Run inside the consumer repo you administer:
#   cd <your-repo>
#   bash <(curl -fsSL https://raw.githubusercontent.com/OWNER/mordecai/v1/scripts/bootstrap.sh)
# or from a Mordecai clone:  MORDECAI_LOCAL_DIR=../mordecai bash ../mordecai/scripts/bootstrap.sh
#
# The only step no script can do for you is registering the GitHub App in your
# browser (GitHub requires your session); this script opens that page, prints
# the exact values to paste, then does the rest: workflows, factory.yaml, the
# labels, secrets/variables, a minimal Gate 1, a config smoke test, commit+push,
# the trusted-events policy, the Factory Review ruleset and the setup check.
# It leaves FACTORY_PAUSED=true; you flip it after the setup check goes green.
#
# Overrides (env): MORDECAI_LOCAL_DIR, MORDECAI_REPOSITORY (OWNER/mordecai, needed
# only when the runtime is downloaded), MORDECAI_REF (default v1), MORDECAI_MODEL,
# MORDECAI_PROVIDER_KEY / OPENCODE_API_KEY, FACTORY_APP_ID, PEM_PATH,
# MORDECAI_APP_SLUG, MORDECAI_NO_PUSH=1 (skip commit/push and everything after).
set -euo pipefail

MODEL_DEFAULT="opencode-go/muse-ember-1.1-free"
REF="${MORDECAI_REF:-v1}"
ADOPTED=()   # paths this run wrote, for the adoption commit
SKIPPED=()   # best-effort steps that could not run, reported at the end
TMP=""

say()  { printf '%s\n' "$*"; }
step() { printf '  • %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }
note() { printf '  %s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# Deprecated: `mordecai init` replaces this script (environments, a single adoption
# pull request, no push to the default branch). Behaviour below is unchanged and
# stays for one major release.
printf '%s\n' \
  "DEPRECATED: bootstrap.sh is replaced by 'mordecai init' (npx mordecai init --module pullRequestReview)." \
  "  init stores credentials in protected environments and opens one adoption pull request instead of pushing to main." \
  "  This script keeps working for one major release; 'mordecai doctor' prints migration steps for installs made with it." >&2

# prompt VAR "label" [secret] — reads from /dev/tty when present (curl | bash
# eats stdin), else stdin. MORDECAI_STDIN=1 forces stdin (tests).
prompt() {
  local var="$1" label="$2" secret="${3:-}" input=""
  printf '%s' "$label"
  if [[ -z "${MORDECAI_STDIN:-}" && -r /dev/tty ]]; then
    if [[ -n "$secret" ]]; then read -rs input </dev/tty; printf '\n'; else IFS= read -r input </dev/tty; fi
  else
    if [[ -n "$secret" ]]; then read -rs input; printf '\n'; else IFS= read -r input; fi
  fi
  printf -v "$var" '%s' "$input"
}

open_url() {
  printf '  opening %s\n' "$1"
  { if command -v open >/dev/null 2>&1; then open "$1"
    elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"
    elif command -v wslview >/dev/null 2>&1; then wslview "$1"
    else warn "open this manually: $1"; fi
  } >/dev/null 2>&1 || warn "couldn't open a browser; visit: $1"
}

track() { ADOPTED+=("$1"); }

cleanup() { [[ -n "$TMP" && -d "$TMP" ]] && rm -rf "$TMP"; }
trap cleanup EXIT

# ── prerequisites ──────────────────────────────────────────────────────────
command -v gh >/dev/null 2>&1 || die "gh (GitHub CLI) not found. Install: https://cli.github.com/  then: gh auth login"
gh auth status >/dev/null 2>&1 || die "gh is not signed in. Run: gh auth login"
command -v node >/dev/null 2>&1 || die "node not found (needed for the config smoke test)."
command -v python3 >/dev/null 2>&1 || die "python3 not found (needed to verify the App identity)."
command -v openssl >/dev/null 2>&1 || die "openssl not found (needed to verify the App identity)."
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "run this inside your consumer repo checkout (a git working tree)."

OWNER_REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null) || die "could not resolve this repo via gh (no GitHub remote?)."
REPO_URL=$(gh repo view --json url --jq .url 2>/dev/null) || REPO_URL="https://github.com/$OWNER_REPO"
DEFAULT_BRANCH=$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name 2>/dev/null) || DEFAULT_BRANCH=main
OWNER="${OWNER_REPO%%/*}"; REPO_NAME="${OWNER_REPO##*/}"
CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || true)
say "Mordecai setup for $OWNER_REPO (default branch: $DEFAULT_BRANCH)"

# ── locate the Mordecai runtime source ─────────────────────────────────────
TMP=$(mktemp -d)
if [[ -n "${MORDECAI_LOCAL_DIR:-}" ]]; then
  SRC="${MORDECAI_LOCAL_DIR%/}"
elif [[ -f scripts/bootstrap.sh && -f scripts/factory/config.mjs ]]; then
  SRC="."
else
  [[ "${MORDECAI_REPOSITORY:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] \
    || die "set MORDECAI_REPOSITORY=OWNER/mordecai (the repository to download), or MORDECAI_LOCAL_DIR to a clone."
  say "downloading Mordecai $MORDECAI_REPOSITORY @$REF ..."
  curl -fsSL "https://codeload.github.com/$MORDECAI_REPOSITORY/tar.gz/refs/tags/$REF" | tar xz -C "$TMP" \
    || die "download failed. Check the ref ($REF) or clone mordecai and set MORDECAI_LOCAL_DIR."
  SRC=$(printf '%s\n' "$TMP"/mordecai-*/)
  SRC="${SRC%/}"
fi
[[ -f "$SRC/scripts/factory/config.mjs" ]] || die "runtime source at $SRC does not look like Mordecai."

# ── 1. workflow templates (adopted; existing files are never overwritten) ─
mkdir -p .github/workflows
for f in "$SRC"/.github/workflows/factory-*.yml; do
  b=$(basename "$f")
  if [[ -e ".github/workflows/$b" ]]; then note "kept existing .github/workflows/$b"; else
    cp "$f" ".github/workflows/$b"; track ".github/workflows/$b"
  fi
done
if [[ ! -e .github/factory-actions-policy.json ]]; then
  cp "$SRC/.github/factory-actions-policy.json" .github/factory-actions-policy.json
  track .github/factory-actions-policy.json
fi
note "workflows copied from Mordecai @$REF (release workflow intentionally not copied)."

# ── 2. the one manual screen: register the minimum master bot ─────────────
say ""
say "Register ONE GitHub App — the master bot every role shares to start."
say "Open this page and paste exactly:"
open_url "https://github.com/settings/apps/new"
step "Name:            ${REPO_NAME}-factory"
step "Homepage URL:    $REPO_URL"
step "Callback/Webhook: disable Webhook (Active off) — Actions schedules drive the factory."
step "Install:         Only on selected repositories -> this repo ($REPO_NAME)."
step "Repository permissions (everything else: No access):"
step "  Contents: Read and write        Pull requests: Read and write"
step "  Issues: Read and write          Checks: Read and write"
step "  Actions: Read                   Discussions: Read and write"
step "  Metadata: Read-only (automatic)"
warn "Do NOT grant Workflows, Administration or Secrets: the App never gets them."
local_slug=""
if [[ -n "${MORDECAI_APP_SLUG:-}" ]]; then local_slug="$MORDECAI_APP_SLUG"; else
  prompt local_slug "App slug (the name above, lowercased) [${REPO_NAME}-factory]: "
  local_slug="${local_slug:-${REPO_NAME}-factory}"
fi
prompt _enter "Press Enter once the App exists AND is installed on $REPO_NAME..."
APP_ID="${FACTORY_APP_ID:-}"
if [[ -z "$APP_ID" ]]; then prompt APP_ID "App ID (App -> General, near the top): "; fi
PEM_FILE="${PEM_PATH:-}"
if [[ -z "$PEM_FILE" ]]; then prompt PEM_FILE "Path to the downloaded .pem (Enter = newest in ~/Downloads): "; fi
if [[ -z "$PEM_FILE" ]]; then
  PEM_FILE=$(ls -t "$HOME"/Downloads/*.pem 2>/dev/null | head -n1 || true)
fi
[[ "$PEM_FILE" != /* ]] && { [[ -f "$HOME/Downloads/$PEM_FILE" ]] && PEM_FILE="$HOME/Downloads/$PEM_FILE" || PEM_FILE="$PWD/$PEM_FILE"; }
[[ -f "$PEM_FILE" ]] && grep -q "PRIVATE KEY" "$PEM_FILE" || die "no usable PEM at '$PEM_FILE'. Download one (App -> Private keys -> Generate) and re-run with PEM_PATH=/path/to/key.pem"

# Verify the ID/key pair the way the wizard does: sign a JWT, ask GitHub who
# this is. Gives back the authoritative slug + numeric id (ruleset binding).
APP_SLUG="" APP_NUMERIC_ID=""
JWT=$(APP_ID="$APP_ID" PEM="$PEM_FILE" python3 -c '
import base64, json, os, subprocess, time
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
now = int(time.time())
head = b64(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
body = b64(json.dumps({"iat": now - 60, "exp": now + 540, "iss": os.environ["APP_ID"]}, separators=(",", ":")).encode())
sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", os.environ["PEM"], "-binary"],
                     input=f"{head}.{body}".encode(), capture_output=True).stdout
print(f"{head}.{body}.{b64(sig)}", end="")
' 2>/dev/null || true)
if [[ -n "$JWT" ]]; then
  APP_SLUG=$(gh api /app --jq .slug -H "Authorization: Bearer $JWT" 2>/dev/null || true)
  APP_NUMERIC_ID=$(gh api /app --jq .id -H "Authorization: Bearer $JWT" 2>/dev/null || true)
  INSTALLS=$(gh api /app/installations --jq '.installations | length' -H "Authorization: Bearer $JWT" 2>/dev/null || true)
fi
if [[ -n "$APP_SLUG" ]]; then
  note "identity verified: ${APP_SLUG}[bot] (installed on ${INSTALLS:-?} account(s))"
  [[ "${INSTALLS:-0}" != "0" && -n "${INSTALLS:-}" ]] || warn "App reports no installation — install it on $REPO_NAME or tokens will fail: https://github.com/settings/apps/$APP_SLUG -> Install App"
else
  APP_SLUG="${local_slug}"
  warn "could not verify the App against GitHub (wrong ID/key pair?); using slug '$APP_SLUG' as typed."
fi

# ── 3. policy: factory.yaml from the no-deploy example ─────────────────────
if [[ ! -f factory.yaml ]]; then
  python3 - "$SRC/examples/dotfiles.factory.yaml" factory.yaml "$APP_SLUG" "$OWNER" <<'PY'
import re, sys
src, dst, slug, owner = sys.argv[1:5]
text = open(src).read()
text = re.sub(r"^(\s*login:\s*).*$", rf"\g<1>{slug}[bot]", text, count=1, flags=re.M)
text = re.sub(r"^owner:.*$", f"owner: {owner}", text, count=1, flags=re.M)
open(dst, "w").write(text)
PY
  track factory.yaml
  note "wrote factory.yaml (login ${APP_SLUG}[bot], owner $OWNER) — edit limits/autonomy there."
else
  warn "factory.yaml already exists — check identities.master.login is ${APP_SLUG}[bot]."
fi

# ── 4. Gate 1: a minimal consumer gate + per-file runtime links ────────────
# The runtime links scripts/factory only when the directory is absent, so a
# consumer-owned gate.sh needs the sibling runtime files linked individually.
mkdir -p scripts/factory
if [[ ! -f scripts/factory/gate.sh ]]; then
  GATE_CMD=""
  if [[ -f package.json ]]; then
    PM=npm; [[ -f pnpm-lock.yaml ]] && PM=pnpm; [[ -f yarn.lock ]] && PM=yarn
    GATE_CMD=$(PM="$PM" node -e 'const s=(require("./package.json").scripts||{});process.stdout.write(s.test?process.env.PM+" test":s.lint?process.env.PM+" run lint":"")' 2>/dev/null || true)
  elif [[ -f go.mod ]]; then GATE_CMD="go test ./..."
  elif [[ -f Cargo.toml ]]; then GATE_CMD="cargo test"
  elif [[ -f Makefile ]] && grep -qE '^test:' Makefile; then GATE_CMD="make test"
  elif [[ -f pyproject.toml || -f pytest.ini || -f setup.cfg ]]; then GATE_CMD="python3 -m pytest -q"
  fi
  {
    printf '#!/usr/bin/env bash\n'
    printf '# Mordecai Gate 1 for this repo. Replace the command with your lint/typecheck/test\n'
    printf '# line(s): a factory Change may only merge when this exits 0. Workflow flags\n'
    printf '# (--base main, --skip-*, ...) are accepted and ignored by this minimal gate.\n'
    printf 'set -euo pipefail\n'
    if [[ -n "$GATE_CMD" ]]; then
      printf '%s\n' "$GATE_CMD"
    else
      printf 'echo "Gate 1 not configured: edit scripts/factory/gate.sh with this repo'\''s check command." >&2\n'
      printf 'exit 1\n'
    fi
  } > scripts/factory/gate.sh
  chmod +x scripts/factory/gate.sh
  track scripts/factory/gate.sh
  note "wrote a minimal scripts/factory/gate.sh${GATE_CMD:+ running: $GATE_CMD} — extend it, don't remove it."
fi
for f in "$SRC"/scripts/factory/*; do
  b=$(basename "$f")
  [[ "$b" == "gate.sh" ]] && continue
  [[ -e "scripts/factory/$b" || -L "scripts/factory/$b" ]] && continue
  ln -s "../../.factory-runtime/scripts/factory/$b" "scripts/factory/$b"
  track "scripts/factory/$b"
done

# Materialize the runtime locally (same layout the CI action creates).
if [[ ! -f .factory-runtime/scripts/factory/config.mjs ]]; then
  mkdir -p .factory-runtime
  (cd "$SRC" && tar cf - --exclude=.git --exclude=./.factory-runtime .) | (cd .factory-runtime && tar xf -) \
    || warn "local runtime materialization failed; CI will still fetch it at job time."
fi
for ign in ".factory-runtime/" ".factory-gate/"; do
  touch .gitignore
  grep -qxF "$ign" .gitignore 2>/dev/null || { printf '%s\n' "$ign" >> .gitignore; track .gitignore; }
done

# ── 5. labels, variables, secrets ──────────────────────────────────────────
for spec in "ready-for-agent:0e8a16" "factory:explored:fbca04" "factory:review:1d76db" "factory:blocked:d93f0b" "needs-human:b60205"; do
  gh label create "${spec%:*}" --color "${spec##*:}" --force >/dev/null 2>&1 \
    || SKIPPED+=("label ${spec%:*} (gh label create ${spec%:*} --color ${spec##*:} --force)")
done

MODEL="${MORDECAI_MODEL:-}"
if [[ -z "$MODEL" ]]; then prompt MODEL "Model id, provider/model [$MODEL_DEFAULT]: "; MODEL="${MODEL:-$MODEL_DEFAULT}"; fi
gh variable set FACTORY_MODEL --body "$MODEL" >/dev/null 2>&1 || SKIPPED+=("variable FACTORY_MODEL")
gh variable set FACTORY_APP_ID --body "$APP_ID" >/dev/null 2>&1 || SKIPPED+=("variable FACTORY_APP_ID")
gh variable set FACTORY_OWNER --body "$OWNER" >/dev/null 2>&1 || SKIPPED+=("variable FACTORY_OWNER")
gh variable set FACTORY_PAUSED --body true >/dev/null 2>&1 || SKIPPED+=("variable FACTORY_PAUSED")
note "variables set: FACTORY_MODEL=$MODEL FACTORY_APP_ID=$APP_ID FACTORY_OWNER=$OWNER FACTORY_PAUSED=true"

gh secret set FACTORY_APP_KEY < "$PEM_FILE" >/dev/null 2>&1 \
  && note "secret FACTORY_APP_KEY set from $PEM_FILE" \
  || SKIPPED+=("secret FACTORY_APP_KEY (gh secret set FACTORY_APP_KEY < $PEM_FILE)")
if gh secret list 2>/dev/null | cut -f1 | grep -qx FACTORY_REVIEW_KEY; then
  note "secret FACTORY_REVIEW_KEY already set — keeping it."
else
  openssl rand -hex 32 | gh secret set FACTORY_REVIEW_KEY >/dev/null 2>&1 \
    && note "secret FACTORY_REVIEW_KEY generated and set." \
    || SKIPPED+=("secret FACTORY_REVIEW_KEY")
fi
PROVIDER_KEY="${MORDECAI_PROVIDER_KEY:-${OPENCODE_API_KEY:-}}"
if [[ -z "$PROVIDER_KEY" ]]; then
  prompt PROVIDER_KEY "Provider API key for $MODEL (hidden; env OPENCODE_API_KEY): " secret
fi
if [[ -n "$PROVIDER_KEY" ]]; then
  printf '%s' "$PROVIDER_KEY" | gh secret set OPENCODE_API_KEY >/dev/null 2>&1 \
    && note "secret OPENCODE_API_KEY set." \
    || SKIPPED+=("secret OPENCODE_API_KEY")
else
  SKIPPED+=("secret OPENCODE_API_KEY (gh secret set OPENCODE_API_KEY)")
fi

# ── 6. smoke-test the config seam before anything is pushed ───────────────
SMOKE_OK=1
if [[ -f .factory-runtime/scripts/smoke-config.mjs && -f factory.yaml ]]; then
  if FACTORY_CONFIG="$PWD/factory.yaml" node .factory-runtime/scripts/smoke-config.mjs >/dev/null 2>&1; then
    note "config smoke test passed (factory.yaml loads, chain + compaction valid)."
  else
    FACTORY_CONFIG="$PWD/factory.yaml" node .factory-runtime/scripts/smoke-config.mjs >&2 || true
    warn "config smoke test FAILED — fix factory.yaml before pushing."
    SMOKE_OK=0
  fi
fi

# ── 7. adopt: commit + push the files above, then activate the guards ─────
PUSHED=0
if [[ -n "${MORDECAI_NO_PUSH:-}" ]]; then
  note "MORDECAI_NO_PUSH set — skipping commit/push/policy/ruleset/setup-check."
elif [[ "$CURRENT_BRANCH" != "$DEFAULT_BRANCH" ]]; then
  warn "on branch '${CURRENT_BRANCH:-detached}', not $DEFAULT_BRANCH — not committing. When on $DEFAULT_BRANCH:"
  step "git add factory.yaml .github/workflows/factory-*.yml .github/factory-actions-policy.json scripts/factory/gate.sh scripts/factory .gitignore"
  step "git commit -m 'chore(factory): adopt Mordecai' && git push"
  step "then re-run this script (it is idempotent) to apply the policy + ruleset."
elif [[ $SMOKE_OK -eq 0 ]]; then
  warn "not pushing: the config smoke test failed."
else
  git add -- "${ADOPTED[@]}" >/dev/null 2>&1 || true
  if git diff --cached --quiet; then
    note "adoption files already committed."
  else
    git commit -m "chore(factory): adopt Mordecai (Delivery Factory runtime)" >/dev/null 2>&1 \
      || SKIPPED+=("adoption commit failed (see git status)")
  fi
  if git push origin "HEAD:$DEFAULT_BRANCH" >/dev/null 2>&1; then
    PUSHED=1; note "pushed adoption commit to $DEFAULT_BRANCH."
  else
    warn "push failed — push manually, then re-run this script to finish activation."
    SKIPPED+=("git push (then re-run bootstrap)")
  fi
fi

if [[ $PUSHED -eq 1 ]]; then
  node scripts/factory/actions-policy.mjs --apply >/dev/null 2>&1 \
    && note "trusted-events policy applied (pull_request_target restricted to CLA + factory decisions)." \
    || SKIPPED+=("actions policy (node scripts/factory/actions-policy.mjs --apply)")
  if [[ -n "$APP_NUMERIC_ID" ]]; then
    existing=$(gh api "repos/$OWNER_REPO/rulesets" --jq '.[].name' 2>/dev/null || true)
    if printf '%s\n' "$existing" | grep -qx Factory; then
      note "branch ruleset 'Factory' already exists — leaving it."
    else
      RULESET_JSON=$(mktemp)
      APP_NUMERIC_ID="$APP_NUMERIC_ID" python3 -c '
import json, os
payload = {
  "name": "Factory", "target": "branch", "enforcement": "active",
  "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
  "rules": [
    {"type": "pull_request", "parameters": {
      "required_approving_review_count": 0, "require_code_owner_review": False,
      "require_last_push_approval": False}},
    {"type": "required_status_checks", "parameters": {
      "required_status_checks": [{"context": "Factory Review",
                                   "integration_id": int(os.environ["APP_NUMERIC_ID"])}]}},
    {"type": "non_fast_forward"}],
  "bypass_actors": []}
print(json.dumps(payload))
' > "$RULESET_JSON"
      if gh api "repos/$OWNER_REPO/rulesets" --method POST --input "$RULESET_JSON" >/dev/null 2>&1; then
        note "branch ruleset 'Factory' created: PR required, Factory Review check from the App, 0 native approvals, no force-push."
      else
        warn "ruleset creation failed (classic branch protection present?). Create it in Settings -> Rules -> Rulesets, or re-run after removing the classic protection. See docs/factory/master-bot.md."
        SKIPPED+=("branch ruleset 'Factory'")
      fi
      rm -f "$RULESET_JSON"
    fi
  else
    SKIPPED+=("branch ruleset 'Factory' (no numeric App id verified)")
  fi
  gh workflow run factory-setup.yml >/dev/null 2>&1 \
    && note "dispatched 'factory: setup check' — watch it in the Actions tab." \
    || SKIPPED+=("setup check dispatch (gh workflow run factory-setup.yml)")
fi

# ── finish ─────────────────────────────────────────────────────────────────
printf '\nSetup is in place. %s still paused (FACTORY_PAUSED=true).\n' "$OWNER_REPO"
if [[ $SMOKE_OK -eq 0 ]]; then printf 'Fix the config smoke-test failure above, then re-run this script.\n'; fi
if (( ${#SKIPPED[@]} )); then
  printf '\nStill to do by hand:\n'
  for s in "${SKIPPED[@]}"; do printf '  - %s\n' "$s"; done
fi
printf '\nTo go autonomous:\n'
step "1. Confirm the 'factory: setup check' run is green (Actions tab)."
step "2. gh variable set FACTORY_PAUSED --body false"
step "3. Open an Issue, label it ready-for-agent — Mordecai opens the PR,"
step "   Reviewer + CI gate it, and the merge gate merges two-way doors itself."
step "Split roles into separate bots later via FACTORY_IDENTITIES (docs/factory/master-bot.md)."
[[ -f "$PEM_FILE" ]] && { rm -f "$PEM_FILE"; note "removed the downloaded private-key file (the secret holds it now)."; }
exit $(( SMOKE_OK == 1 ? 0 : 1 ))
