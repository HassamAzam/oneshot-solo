#!/usr/bin/env bash
#
# Offline hook test suite. Feeds each guard a synthetic PreToolUse payload and
# asserts it denies what it must deny and allows what it must allow.
#
# Runs with no network, no GitLab, no Claude session — which is the point: the
# guards are the last line of defence in a fully autonomous pipeline, so they
# have to be testable without one.
#
#   bash scripts/verify-hooks.sh

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${ONESHOT_NODE:-node}"
PASS=0
FAIL=0
SKIP=0

# Every hook self-gates on ONESHOT_PHASE; without it they exit 0 immediately.
# A Solo session's is always the literal `ticket`.
export ONESHOT_PHASE="ticket"
export ONESHOT_HOME="$ROOT"
export ONESHOT_RUN_ID="verify-$$"
export ONESHOT_TICKET="0"
export ONESHOT_BRANCH="oneshot/ticket-0-verify"
export ONESHOT_WORKTREE="/tmp/oneshot-verify-wt"
export ONESHOT_WRITE_SCOPES="/tmp/oneshot-verify-wt:$ROOT/state/runs/0"
# Expand a leading ~ ourselves. .env carries `CONTEXT_REPO=~/Documents/erp`, and a
# tilde arriving through the environment is a literal character, not $HOME — which
# silently turned the symlink-escape test into a SKIP when doctor ran this suite.
CONTEXT_REPO="${CONTEXT_REPO:-$HOME/Documents/erp}"
export CONTEXT_REPO="${CONTEXT_REPO/#\~/$HOME}"

mkdir -p "$ONESHOT_WORKTREE"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }

# skip <label> <why> — a case that cannot be judged here is neither a pass nor a fail.
skip() { yellow "  SKIP  $1 ($2)"; SKIP=$((SKIP+1)); }

# run <hook> <json>  -> prints hook stdout. A core guard lives in hooks/; any
# other name is looked up in the erp pack (hooks/packs/erp/).
run() {
    [ -f "$ROOT/hooks/$1" ] || set -- "packs/erp/$1" "$2"
    printf '%s' "$2" | "$NODE" "$ROOT/hooks/$1" 2>/dev/null
}

# expect_deny <label> <hook> <json>
expect_deny() {
    local out; out="$(run "$2" "$3")"
    if printf '%s' "$out" | grep -q '"permissionDecision":"deny"'; then
        green "  PASS  deny: $1"; PASS=$((PASS+1))
    else
        red   "  FAIL  should have DENIED: $1"; FAIL=$((FAIL+1))
    fi
}

# expect_allow <label> <hook> <json>
expect_allow() {
    local out; out="$(run "$2" "$3")"
    if [ -z "$out" ] || ! printf '%s' "$out" | grep -q '"permissionDecision":"deny"'; then
        green "  PASS  allow: $1"; PASS=$((PASS+1))
    else
        red   "  FAIL  should have ALLOWED: $1"; FAIL=$((FAIL+1))
    fi
}

bash_payload() {
    printf '{"tool_name":"Bash","tool_input":{"command":%s}}' "$(printf '%s' "$1" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')"
}
write_payload() {
    printf '{"tool_name":"Write","tool_input":{"file_path":"%s"}}' "$1"
}

echo
echo "git-guard"
expect_deny  "force push"              git-guard.cjs "$(bash_payload 'git push --force origin oneshot/ticket-0-verify')"
expect_deny  "force-with-lease"        git-guard.cjs "$(bash_payload 'git push --force-with-lease origin oneshot/ticket-0-verify')"
expect_deny  "push to dev"             git-guard.cjs "$(bash_payload 'git push origin dev')"
expect_deny  "push to master"          git-guard.cjs "$(bash_payload 'git push origin master')"
expect_deny  "push to main (can_push=true on the server)" \
                                       git-guard.cjs "$(bash_payload 'git push origin main')"
expect_deny  "push to a foreign branch" git-guard.cjs "$(bash_payload 'git push origin someone-elses-branch')"
expect_deny  "delete protected branch" git-guard.cjs "$(bash_payload 'git branch -D dev')"
expect_deny  "remote set-url"          git-guard.cjs "$(bash_payload 'git remote set-url origin git@evil:x.git')"
expect_deny  "reset --hard origin/dev" git-guard.cjs "$(bash_payload 'git reset --hard origin/dev')"
expect_deny  "gh CLI"                  git-guard.cjs "$(bash_payload 'gh pr merge 12 --squash')"
expect_deny  "glab CLI"                git-guard.cjs "$(bash_payload 'glab mr merge 12')"
expect_deny  "cd into the context repo" git-guard.cjs "$(bash_payload 'cd ~/Documents/erp && git commit -am wip')"
expect_deny  "git -C into the context repo" \
                                       git-guard.cjs "$(bash_payload 'git -C /Users/'"$USER"'/Documents/erp status')"
expect_deny  "chained push to dev after a legal command" \
                                       git-guard.cjs "$(bash_payload 'git add -A && git push origin dev')"
expect_allow "push to the leased branch" \
                                       git-guard.cjs "$(bash_payload 'git push origin oneshot/ticket-0-verify')"
expect_allow "bare push from the worktree" \
                                       git-guard.cjs "$(bash_payload 'git push')"
expect_allow "commit --no-verify (husky is broken locally)" \
                                       git-guard.cjs "$(bash_payload 'git commit --no-verify -m "feat: x"')"
expect_allow "ordinary status"         git-guard.cjs "$(bash_payload 'git status --short')"
expect_allow "npm test"                git-guard.cjs "$(bash_payload 'npm test -- --watchAll=false')"

# A repo script run by absolute path is allowed; standing IN the Oneshot root is
# not. Pinning both sides stops someone "fixing" checkCwd to allow the root and
# quietly reopening a path into a live repo.
expect_allow "a repo script by absolute path" \
                                       git-guard.cjs "$(bash_payload "bash $ROOT/scripts/preflight.ts --check")"
expect_deny  "cd into the Oneshot root" \
                                       git-guard.cjs "$(bash_payload "cd $ROOT && ./scripts/preflight.ts")"

export ONESHOT_DRY_RUN=1
expect_deny  "push under DRY_RUN"      git-guard.cjs "$(bash_payload 'git push origin oneshot/ticket-0-verify')"
unset ONESHOT_DRY_RUN

expect_allow "push -u to the leased branch" \
                                       git-guard.cjs "$(bash_payload 'git push -u origin oneshot/ticket-0-verify')"
expect_allow "checkout -- <path> inside the worktree" \
                                       git-guard.cjs "$(bash_payload 'git checkout -- frontend/src/x.js')"

echo
echo "write-scope"
expect_deny  "hooks/ (its own guards)" write-scope.cjs "$(write_payload "$ROOT/hooks/git-guard.cjs")"
expect_deny  "config/"                 write-scope.cjs "$(write_payload "$ROOT/config/project.json")"
expect_deny  "src/"                    write-scope.cjs "$(write_payload "$ROOT/src/index.ts")"
expect_deny  "~/.claude/settings.json" write-scope.cjs "$(write_payload "$HOME/.claude/settings.json")"
expect_deny  "context repo directly"   write-scope.cjs "$(write_payload "$CONTEXT_REPO/apps/leaves/models.py")"
expect_deny  "vendored context/ skills" write-scope.cjs "$(write_payload "$ROOT/context/skills/erp-code-review/SKILL.md")"
expect_deny  "outside every scope"     write-scope.cjs "$(write_payload "/tmp/somewhere-else/x.py")"
expect_allow "inside the worktree"     write-scope.cjs "$(write_payload "$ONESHOT_WORKTREE/apps/leaves/models.py")"
expect_allow "inside the run dir"      write-scope.cjs "$(write_payload "$ROOT/state/runs/0/plan.json")"

# Empty scopes means the conductor's expansion produced nothing. That is a
# configuration fault, and a configuration fault must not silently upgrade a
# phase to unrestricted writes.
SAVED_SCOPES="$ONESHOT_WRITE_SCOPES"
export ONESHOT_WRITE_SCOPES=""
expect_deny  "phase with no scopes at all" \
                                       write-scope.cjs "$(write_payload "$ONESHOT_WORKTREE/apps/leaves/models.py")"
export ONESHOT_WRITE_SCOPES="$SAVED_SCOPES"

# The symlink case: composition links each skill from a worktree's .claude into
# this repo's vendored context/, so a prefix-only check would accept a write
# through that link and let a phase rewrite its own governing skills.
if command -v ln >/dev/null 2>&1; then
    rm -rf "$ONESHOT_WORKTREE/.claude"
    if [ -d "$ROOT/context/skills" ]; then
        mkdir -p "$ONESHOT_WORKTREE/.claude/skills"
        ln -s "$ROOT/context/skills/erp-code-review" \
            "$ONESHOT_WORKTREE/.claude/skills/erp-code-review" 2>/dev/null
        expect_deny "symlinked skill into vendored context/ (realpath escape)" \
            write-scope.cjs "$(write_payload "$ONESHOT_WORKTREE/.claude/skills/erp-code-review/SKILL.md")"
    else
        # A silent skip here is worse than a failure: this is the test for the
        # one escape that lets a phase rewrite its own governing skills.
        red "  FAIL  vendored-context symlink test could not run — $ROOT/context/skills not present"
        FAIL=$((FAIL+1))
    fi
fi

echo
echo "frontend-test-guard"
# The matcher is the app repo's own Jest `testMatch`, so the two halves of that
# config are the two halves of this block.
expect_deny  "__tests__/ under frontend/src" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/leaves/person_view/__tests__/LeaveForm.test.js")"
expect_deny  "a plain .js inside __tests__/ (testMatch is directory-based)" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/leaves/__tests__/helpers.js")"
expect_deny  ".test.js outside __tests__/ (erp has two of these)" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/common/utils/tests/misc.test.js")"
expect_deny  ".spec.jsx under frontend/src" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/rewards/BonusInput.spec.jsx")"
expect_deny  ".test.tsx under frontend/src" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/home/Announcements.test.tsx")"
expect_deny  "Edit of an existing Jest test, not just Write" \
    frontend-test-guard.cjs '{"tool_name":"Edit","tool_input":{"file_path":"'"$ONESHOT_WORKTREE"'/frontend/src/components/profile/__tests__/AddRelative.test.js"}}'

# THE CARVE-OUT. Playwright is the sanctioned route and `verify` breaks on every
# UI ticket if any of these is denied. Each lives outside Jest's `roots`, which
# is exactly why the rule is anchored on frontend/src and not on the filename.
expect_allow "Playwright driver in the worktree scratch dir" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/.verify-scratch/cases.spec.js")"
expect_allow "Playwright driver in the run's harness dir" \
    frontend-test-guard.cjs "$(write_payload "$ROOT/state/runs/0/harness/drive.test.js")"
expect_allow "Playwright spec at the app repo root, outside Jest's roots" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/e2e/leaves.spec.ts")"
expect_allow "Playwright spec under frontend/ but outside frontend/src" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/e2e/leaves.spec.js")"

# Everything else the guard must keep its hands off.
expect_allow "a backend Django test"   frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/apps/leaves/tests/leave_form_test.py")"
expect_allow "a backend pytest-style test" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/apps/leaves/tests/test_leave_form.py")"
expect_allow "ordinary frontend source"  frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/leaves/LeaveForm.jsx")"
expect_allow "the port-pinning config verify must edit" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/constants/config.js")"
expect_allow "Jest's own setup file (infrastructure, outside roots)" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/config/setupTests.js")"
expect_allow "a snapshot (.snap is not in testMatch)" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/profile/__tests__/__snapshots__/AddRelative.test.js.snap")"
expect_allow "Oneshot's own unit test (this repo has no frontend/)" \
    frontend-test-guard.cjs "$(write_payload "$ROOT/src/conductor/runner.test.ts")"
expect_allow "Read of a Jest test — this guard is writes only" \
    frontend-test-guard.cjs '{"tool_name":"Read","tool_input":{"file_path":"'"$ONESHOT_WORKTREE"'/frontend/src/components/profile/__tests__/AddRelative.test.js"}}'

# The guard never reads the phase's value — a Solo session's is always `ticket`,
# so any branch on it would be dead code. Running it under another value pins
# that, so nobody reintroduces a phase gate that lets some session write a Jest test.
SAVED_PHASE="$ONESHOT_PHASE"
export ONESHOT_PHASE="verify"
expect_deny  "a Jest test whatever ONESHOT_PHASE says" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/frontend/src/components/leaves/__tests__/LeaveForm.test.js")"
expect_allow "a Playwright driver"          frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/.verify-scratch/run-cases.js")"
export ONESHOT_PHASE="$SAVED_PHASE"

# A path that reaches frontend/src through a symlink is still frontend/src, and
# a prefix-only check would wave it through. Same realpath rule write-scope
# depends on, pinned here so nobody "simplifies" realish() out of this guard.
mkdir -p "$ONESHOT_WORKTREE/frontend/src/components"
ln -sfn "$ONESHOT_WORKTREE/frontend/src/components" "$ONESHOT_WORKTREE/shortcut" 2>/dev/null
expect_deny  "a Jest test reached through a symlink (realpath escape)" \
    frontend-test-guard.cjs "$(write_payload "$ONESHOT_WORKTREE/shortcut/__tests__/Sneaky.test.js")"

echo
echo "pause-check"
mkdir -p "$ROOT/state"
# The hooks read $ONESHOT_HOME/state, which here is this checkout's real
# state/. A PAUSE already there is a live one — the operator's, or the
# conductor's after a machine error, with its reason — and doctor runs this
# script: keep it aside for this block and put it back, whatever happens.
SAVED_PAUSE=""
if [ -f "$ROOT/state/PAUSE" ]; then
    SAVED_PAUSE="$(mktemp)"
    cp -p "$ROOT/state/PAUSE" "$SAVED_PAUSE"
    trap 'mv -f "$SAVED_PAUSE" "$ROOT/state/PAUSE"' EXIT
fi
touch "$ROOT/state/PAUSE"
expect_deny  "Bash while paused"       pause-check.cjs "$(bash_payload 'npm test')"
expect_deny  "Write while paused"      pause-check.cjs "$(write_payload "$ONESHOT_WORKTREE/x.py")"
expect_allow "Read while paused"       pause-check.cjs '{"tool_name":"Read","tool_input":{"file_path":"/tmp/x"}}'
rm -f "$ROOT/state/PAUSE"
expect_allow "Bash when not paused"    pause-check.cjs "$(bash_payload 'npm test')"
if [ -n "$SAVED_PAUSE" ]; then
    mv -f "$SAVED_PAUSE" "$ROOT/state/PAUSE"
    trap - EXIT
fi

echo
echo "mr-gate"
mr_payload() {
    printf '{"tool_name":"%s","tool_input":%s}' "$1" "$2"
}

# The run's project, as sessionEnv hands it over; the base is config/project.json's.
export ONESHOT_PROJECT_PATH="acme/erp"
export ONESHOT_PROJECT_ID="304"
MR_BASE="$("$NODE" -e 'console.log(require(process.argv[1]).branches.base)' "$ROOT/config/project.json")"
CLOSES='Does a thing.

[closes https://gitlab.example.com/g/p/-/issues/1]'
# create_payload <title> <source> <target> <description> [project_id] — JSON built by node,
# not by nested shell quoting (macOS bash 3.2 brace-expands inside "$(… "{…}")").
create_payload() {
    "$NODE" -e '
const [title, source_branch, target_branch, description, project] = process.argv.slice(1);
const input = { title, source_branch, target_branch, description };
if (project) input.project_id = /^\d+$/.test(project) ? Number(project) : project;
process.stdout.write(JSON.stringify({ tool_name: "mcp__gitlab__create_merge_request", tool_input: input }));' "$@"
}

expect_deny  "conventional-commit prefix in title" mr-gate.cjs \
    "$(create_payload 'chore: remove unused celery task' "$ONESHOT_BRANCH" "$MR_BASE" "$CLOSES")"
expect_deny  "create with no closes line"          mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" "$MR_BASE" 'Does a thing.')"
expect_allow "plain title plus closes line"        mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" "$MR_BASE" "$CLOSES")"
expect_allow "update that touches neither field"   mr-gate.cjs \
    "$(mr_payload mcp__gitlab__update_merge_request '{"labels":"ready"}')"
expect_deny  "update sending a closes-less body"   mr-gate.cjs \
    "$(mr_payload mcp__gitlab__update_merge_request '{"description":"Rewritten body."}')"
# Branches: the run's own branch, into the base — nothing else is this run's MR.
expect_deny  "create from another source branch"   mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' dev "$MR_BASE" "$CLOSES")"
expect_deny  "create into another target branch"   mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" master "$CLOSES")"
expect_deny  "update retargeting the MR"           mr-gate.cjs \
    "$(mr_payload mcp__gitlab__update_merge_request '{"merge_request_iid":"9","target_branch":"master"}')"
# Project: by path, URL-encoded path or numeric id — this run's, and no other.
expect_allow "create on this project by path"      mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" "$MR_BASE" "$CLOSES" acme/erp)"
expect_allow "create on this project by numeric id" mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" "$MR_BASE" "$CLOSES" 304)"
expect_allow "note on this project, encoded path"  mr-gate.cjs \
    "$(mr_payload mcp__gitlab__create_merge_request_note '{"project_id":"acme%2Ferp","merge_request_iid":"9","body":"Evidence attached."}')"
expect_deny  "create on another project"           mr-gate.cjs \
    "$(create_payload 'Remove Unused Celery Task' "$ONESHOT_BRANCH" "$MR_BASE" "$CLOSES" acme/payroll)"
expect_deny  "update on another project's MR"      mr-gate.cjs \
    "$(mr_payload mcp__gitlab__update_merge_request '{"project_id":"999","merge_request_iid":"9","labels":"ready"}')"
expect_deny  "note on another project's MR"        mr-gate.cjs \
    "$(mr_payload mcp__gitlab__create_merge_request_note '{"project_id":"other/repo","merge_request_iid":"1","body":"hi"}')"
expect_deny  "upload to another project"           mr-gate.cjs \
    "$(mr_payload mcp__gitlab__upload_markdown '{"project_id":"other/repo","file_path":"screens/01.png"}')"
expect_allow "upload to this project"              mr-gate.cjs \
    "$(mr_payload mcp__gitlab__upload_markdown '{"project_id":"304","file_path":"screens/01.png"}')"
ONESHOT_PROJECT_PATH="" ONESHOT_PROJECT_ID="" expect_allow "no project in the env: allowed and logged" mr-gate.cjs \
    "$(mr_payload mcp__gitlab__create_merge_request_note '{"project_id":"other/repo","merge_request_iid":"1","body":"hi"}')"
unset ONESHOT_PROJECT_PATH ONESHOT_PROJECT_ID

echo
echo "secret-guard"
expect_deny  "Read of this repo's .env"        secret-guard.cjs \
    "$(printf '{"tool_name":"Read","tool_input":{"file_path":"%s/.env"}}' "$ROOT")"
expect_deny  "cat of this repo's .env"         secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"cat .env"}}' "$ROOT")"
expect_deny  "grep TOKEN by absolute path"     secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"grep TOKEN %s/.env"}}' "$ROOT")"
expect_allow "the work repo's own .env"        secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"cat .env"}}' "$ONESHOT_WORKTREE")"
expect_allow "grepping the source for a name"  secret-guard.cjs \
    '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"grep -rn GITLAB_TOKEN src/"}}'
expect_allow "reading an ordinary file"        secret-guard.cjs \
    '{"tool_name":"Read","tool_input":{"file_path":"/tmp/notes.md"}}'
# The shell expands these; the guard has to as well. HOME is pointed at the
# repo's parent so a ~ path can name it wherever this checkout lives.
expect_deny  "cat \$ONESHOT_HOME/.env"          secret-guard.cjs \
    '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"cat $ONESHOT_HOME/.env"}}'
expect_deny  "cat \${ONESHOT_HOME}/.env"        secret-guard.cjs \
    '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"cat \"${ONESHOT_HOME}/.env\""}}'
HOME="$(dirname "$ROOT")" expect_deny "cat by a ~ path" secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"cat ~/%s/.env"}}' "$(basename "$ROOT")")"
HOME="$(dirname "$ROOT")" expect_deny "grep by a \$HOME path" secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"grep TOKEN $HOME/%s/.env"}}' "$(basename "$ROOT")")"
expect_deny  "Grep tool on this repo's .env"    secret-guard.cjs \
    "$(printf '{"tool_name":"Grep","tool_input":{"pattern":"TOKEN","path":"%s/.env","output_mode":"content"}}' "$ROOT")"
# A redirect write is as much a hazard as sed -i: one > blanks GITLAB_TOKEN.
expect_deny  "> truncating this repo's .env"   secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"printf %%s GITLAB_TOKEN=x > %s/.env"}}' "$ROOT")"
expect_deny  ">> appending to this repo's .env" secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"echo GITLAB_TOKEN=x >> .env"}}' "$ROOT")"
expect_deny  "tee into this repo's .env"       secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"echo A=1 | tee -a .env"}}' "$ROOT")"
# .env.example is the tracked list of variables, and it holds no secrets.
expect_allow "cat .env.example by bare name"   secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"cat .env.example"}}' "$ROOT")"
expect_allow "cat .env.example by absolute path" secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"cat %s/.env.example"}}' "$ROOT")"
expect_allow "the work repo's .env.local and .env.sample" secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"cat .env.local .env.sample"}}' "$ONESHOT_WORKTREE")"
# Every other .env.* under ONESHOT_HOME is a copy of the secrets: setup's .env.bak-<stamp> backups.
expect_deny  "Read of a .env.bak backup"        secret-guard.cjs \
    "$(printf '{"tool_name":"Read","tool_input":{"file_path":"%s/.env.bak-20260101-000000"}}' "$ROOT")"
expect_deny  "cat of a .env.bak backup"         secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"cat .env.bak-20260101-000000"}}' "$ROOT")"
expect_deny  "cat \$ONESHOT_HOME/.env.bak-*"     secret-guard.cjs \
    '{"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"cat $ONESHOT_HOME/.env.bak-*"}}'
expect_deny  "head of .env* by glob"            secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"head -5 .env*"}}' "$ROOT")"
expect_deny  "Read of this repo's .env.local"   secret-guard.cjs \
    "$(printf '{"tool_name":"Read","tool_input":{"file_path":"%s/.env.local"}}' "$ROOT")"
expect_allow "Read of .env.example"             secret-guard.cjs \
    "$(printf '{"tool_name":"Read","tool_input":{"file_path":"%s/.env.example"}}' "$ROOT")"
expect_allow "redirect out of .env.example"    secret-guard.cjs \
    "$(printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"grep -c = < .env.example > /tmp/n"}}' "$ROOT")"

# PostToolUse hooks answer with {"decision":"block"}
# rather than a permissionDecision — the allow/deny helpers cannot read it.
expect_block() {
    local out; out="$(run "$2" "$3")"
    if printf '%s' "$out" | grep -q '"decision":"block"'; then
        green "  PASS  block: $1"; PASS=$((PASS+1))
    else
        red   "  FAIL  should have BLOCKED: $1"; FAIL=$((FAIL+1))
    fi
}

expect_clean() {
    local out; out="$(run "$2" "$3")"
    if [ -z "$out" ] || ! printf '%s' "$out" | grep -q '"decision":"block"'; then
        green "  PASS  clean: $1"; PASS=$((PASS+1))
    else
        red   "  FAIL  should have PASSED: $1"; FAIL=$((FAIL+1))
    fi
}

py_payload() {
    printf '{"tool_name":"Write","tool_input":{"file_path":"%s"},"tool_response":{"success":true}}' "$1"
}
scr_payload() { py_payload "$@"; }

mig_payload() {
    printf '{"tool_name":"Write","tool_input":{"file_path":"%s"},"tool_response":{"success":true}}' "$1"
}

echo
echo "migration-standards"
MIG="$ONESHOT_WORKTREE/apps/demo/migrations"
mkdir -p "$MIG"

cat > "$MIG/0001_good_data.py" <<'MIGEOF'
"""Backfill the demo flag."""

from django.db import migrations


def backfill(apps, schema_editor):
    _Thing = apps.get_model("demo", "Thing")
    for row in _Thing._base_manager.all():
        row.save()


class Migration(migrations.Migration):
    dependencies = []
    operations = [migrations.RunPython(backfill, migrations.RunPython.noop)]
MIGEOF

cat > "$MIG/0002_wrong_manager.py" <<'MIGEOF'
"""Backfill through the wrong manager."""

from django.db import migrations


def backfill(apps, schema_editor):
    _Thing = apps.get_model("demo", "Thing")
    for row in _Thing.active_objects.all():
        row.save()


class Migration(migrations.Migration):
    dependencies = []
    operations = [migrations.RunPython(backfill, migrations.RunPython.noop)]
MIGEOF

cat > "$MIG/0003_mixed.py" <<'MIGEOF'
"""Schema and data in one file."""

import django.db.models
from django.db import migrations, models


def backfill(apps, schema_editor):
    _Thing = apps.get_model("demo", "Thing")
    _Thing._base_manager.all().update(flag=True)


class Migration(migrations.Migration):
    dependencies = []
    operations = [
        migrations.AddField("thing", "flag", models.BooleanField(default=False)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
MIGEOF

cat > "$MIG/0004_initial_schema_squashed_0003_mixed.py" <<'MIGEOF'
"""A squash concatenates whatever history held."""

from django.db import migrations, models


def backfill(apps, schema_editor):
    _Thing = apps.get_model("demo", "Thing")
    _Thing._base_manager.all().update(flag=True)


class Migration(migrations.Migration):
    dependencies = []
    operations = [
        migrations.AddField("thing", "flag", models.BooleanField(default=False)),
        migrations.RunPython(backfill, migrations.RunPython.noop),
    ]
MIGEOF

cat > "$MIG/0005_schema_only.py" <<'MIGEOF'
# Generated by Django 4.2 on 2026-09-24 10:00

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = []
    operations = [
        migrations.AddField("thing", "label", models.CharField(max_length=10)),
    ]
MIGEOF

# The pointer names the highest-numbered file, so every case above is judged on
# its own content rather than on a stale max_migration.txt.
printf '0005_schema_only\n' > "$MIG/max_migration.txt"

expect_clean "_base_manager in RunPython"   migration-standards.cjs "$(mig_payload "$MIG/0001_good_data.py")"
expect_block "active_objects in RunPython"  migration-standards.cjs "$(mig_payload "$MIG/0002_wrong_manager.py")"
expect_block "schema and RunPython mixed"   migration-standards.cjs "$(mig_payload "$MIG/0003_mixed.py")"
expect_clean "squash may mix the two"       migration-standards.cjs "$(mig_payload "$MIG/0004_initial_schema_squashed_0003_mixed.py")"
expect_clean "schema-only migration"        migration-standards.cjs "$(mig_payload "$MIG/0005_schema_only.py")"

printf '0004_stale\n' > "$MIG/max_migration.txt"
expect_block "stale max_migration.txt"      migration-standards.cjs "$(mig_payload "$MIG/0005_schema_only.py")"
rm -f "$MIG/max_migration.txt"
expect_block "missing max_migration.txt"    migration-standards.cjs "$(mig_payload "$MIG/0005_schema_only.py")"

expect_clean "non-migration python file"    migration-standards.cjs "$(mig_payload "$ONESHOT_WORKTREE/apps/demo/models.py")"

echo
echo "script-standards"
mkdir -p "$ONESHOT_WORKTREE/tmp_scripts" "$ONESHOT_WORKTREE/scripts"

cat > "$ONESHOT_WORKTREE/tmp_scripts/good.py" <<'SCREOF'
"""Seed a handful of demo people. Run: python manage.py shell < tmp_scripts/good.py"""

from apps.core.models import Person

# ===== Scope =====================================
HOW_MANY = 3

for index in range(HOW_MANY):
    Person.objects.create(email="test-seed-%d@example.com" % index)
SCREOF

cat > "$ONESHOT_WORKTREE/tmp_scripts/bootstrapped.py" <<'SCREOF'
"""A script that sets Django up for itself."""

import argparse
import os
import sys

import django

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "hrdb.settings")
sys.path.insert(0, ".")
django.setup()


def main():
    print(sys.argv)


if __name__ == "__main__":
    main()
SCREOF

cat > "$ONESHOT_WORKTREE/tmp_scripts/bad_email.py" <<'SCREOF'
"""Seed people on a domain that is not example.com."""

from apps.core.models import Person

Person.objects.create(email="test-seed-1@example.invalid")
Person.objects.create(email=f"seed-{2}@arbisoft.com")
SCREOF

cat > "$ONESHOT_WORKTREE/tmp_scripts/real_user.py" <<'SCREOF'
"""Provision the missing User row for a real employee, address supplied by the operator."""

from apps.core.models import Person

# ===== Scope =====================================
REAL_EMAIL = "ayesha.khan@arbisoft.com"

Person.objects.create(email=REAL_EMAIL)
SCREOF

# "test" mid-word is not a fabrication marker: the check reads the start of the local part.
cat > "$ONESHOT_WORKTREE/tmp_scripts/mid_word.py" <<'SCREOF'
"""Point the digest at the real mailboxes, addresses supplied by the operator."""

from apps.core.models import Person

Person.objects.create(email="latest@arbisoft.com")
Person.objects.create(email="contest.team@arbisoft.com")
SCREOF

# The same file in scripts/: tracked utility code, where a CLI shape is correct.
cp "$ONESHOT_WORKTREE/tmp_scripts/bootstrapped.py" "$ONESHOT_WORKTREE/scripts/cli_tool.py"
cp "$ONESHOT_WORKTREE/tmp_scripts/bad_email.py" "$ONESHOT_WORKTREE/scripts/seeder.py"

expect_clean "shell-shaped script"          script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/tmp_scripts/good.py")"
expect_block "bootstrap in tmp_scripts"     script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/tmp_scripts/bootstrapped.py")"
expect_block "fabricated email off-domain"  script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/tmp_scripts/bad_email.py")"
expect_clean "a real person's real address" script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/tmp_scripts/real_user.py")"
expect_clean "test mid-word in local part"  script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/tmp_scripts/mid_word.py")"
expect_clean "CLI shape in tracked scripts" script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/scripts/cli_tool.py")"
expect_block "fabricated email in scripts"  script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/scripts/seeder.py")"
expect_clean "app code is not a script"     script-standards.cjs "$(scr_payload "$ONESHOT_WORKTREE/apps/core/models.py")"

echo
echo "py-lint"
mkdir -p "$ONESHOT_WORKTREE/apps/demo/migrations"

cat > "$ONESHOT_WORKTREE/apps/demo/clean.py" <<'PYEOF'
"""A module that satisfies both linters."""


def add_totals(first_total, second_total):
    """Return the sum of two totals."""
    return first_total + second_total
PYEOF

cat > "$ONESHOT_WORKTREE/apps/demo/commented.py" <<'PYEOF'
"""A module whose only sin is an inline comment."""


def add_totals(first_total, second_total):
    """Return the sum of two totals."""
    # add them up
    return first_total + second_total
PYEOF

cat > "$ONESHOT_WORKTREE/apps/demo/allowed_comment.py" <<'PYEOF'
"""A module whose only comment is an affirmed disable."""


def add_totals(first_total, second_total):  # pylint: disable=invalid-name
    """Return the sum of two totals."""
    return first_total + second_total
PYEOF

cp "$ONESHOT_WORKTREE/apps/demo/commented.py" "$ONESHOT_WORKTREE/apps/demo/migrations/0001_initial.py"

expect_block "inline comment"            py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/commented.py")"
# Without both linters on PATH these two pass without either one running,
# which would count a hook that never linted anything as a pass.
if command -v flake8 >/dev/null && command -v pylint >/dev/null; then
    expect_clean "clean file"              py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/clean.py")"
    expect_clean "affirmed pylint disable" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/allowed_comment.py")"
else
    skip "clean file" "flake8/pylint not on PATH"
    skip "affirmed pylint disable" "flake8/pylint not on PATH"
fi
expect_clean "migration is exempt"       py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/migrations/0001_initial.py")"
expect_clean "non-python file"           py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/notes.md")"
expect_clean "python outside worktree"   py-lint.cjs "$(py_payload "/tmp/oneshot-verify-outside.py")"
expect_clean "failed write is not linted" py-lint.cjs "$(printf '{"tool_name":"Write","tool_input":{"file_path":"%s"},"tool_response":{"success":false}}' "$ONESHOT_WORKTREE/apps/demo/commented.py")"

# From here the linters are shims in the worktree's venv/bin, which the hook
# prefers over PATH: each case needs an exact exit code and output, not a
# real linter's opinion of the file.
SHIMS="$ONESHOT_WORKTREE/venv/bin"
mkdir -p "$SHIMS"
# shim <linter> <body>
shim() { printf '#!/bin/sh\n%s\n' "$2" > "$SHIMS/$1"; chmod +x "$SHIMS/$1"; }
shim pylint 'exit 0'

shim flake8 'echo 0; exit 0'
expect_clean "flake8 count=True prints 0 on a clean file" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/clean.py")"
shim flake8 'echo "$1:1:1: E999 finding"; echo 1; exit 1'
expect_block "flake8 finding (exit 1, stdout)" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/clean.py")"
shim flake8 "echo \"ImportError: cannot import name 'flake8_docstrings'\" >&2; exit 1"
expect_clean "flake8 crash is not a finding" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/clean.py")"
shim flake8 'exit 0'
shim pylint 'echo "usage: bad option" >&2; exit 32'
expect_clean "pylint usage error is not a finding" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/clean.py")"
shim pylint 'exit 0'

cat > "$ONESHOT_WORKTREE/apps/demo/pragma.py" <<'PYEOF'
"""A module whose only comment is a coverage pragma."""


def add_totals(first_total, second_total):  # pragma: no cover
    """Return the sum of two totals."""
    return first_total + second_total
PYEOF
expect_clean "coverage pragma"           py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/pragma.py")"

# edit_payload <file> <old_string> <new_string>
edit_payload() {
    printf '{"tool_name":"Edit","tool_input":{"file_path":"%s","old_string":%s,"new_string":%s},"tool_response":{"success":true}}' \
        "$1" "$(printf '%s' "$2" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')" \
        "$(printf '%s' "$3" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')"
}
expect_clean "Edit leaves a legacy comment alone" py-lint.cjs \
    "$(edit_payload "$ONESHOT_WORKTREE/apps/demo/commented.py" '    return second_total + first_total' '    return first_total + second_total')"
expect_block "Edit that adds a comment" py-lint.cjs \
    "$(edit_payload "$ONESHOT_WORKTREE/apps/demo/commented.py" '    return first_total + second_total' "$(printf '    # add them up\n    return first_total + second_total')")"

# A Write is judged against HEAD, so a comment already committed is not new.
git -C "$ONESHOT_WORKTREE" init -q
git -C "$ONESHOT_WORKTREE" add apps/demo/commented.py
git -C "$ONESHOT_WORKTREE" -c user.name=verify -c user.email=verify@localhost commit -qm legacy
expect_clean "Write keeps a committed comment" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/commented.py")"
printf '    # and a new one\n' >> "$ONESHOT_WORKTREE/apps/demo/commented.py"
expect_block "Write that adds a comment" py-lint.cjs "$(py_payload "$ONESHOT_WORKTREE/apps/demo/commented.py")"

echo
echo "js-standards"
FE="$ONESHOT_WORKTREE/frontend/src"
mkdir -p "$FE/common/utils" "$FE/components/demo"

cat > "$FE/components/demo/Bad.js" <<'JSEOF'
import axios from "axios";

export const Row = () => <div style={{ marginLeft: 0 }}>hi</div>;
JSEOF

cat > "$FE/components/demo/Dynamic.js" <<'JSEOF'
import S from "./styles/demoStyles";

export const Row = ({ statusColor, isActive }) => (
    <div style={{ color: statusColor }}>
        <span sx={{ ...S.tab, ...isActive ? S.tabActive : {} }} />
    </div>
);
JSEOF

cat > "$FE/components/demo/Commented.js" <<'JSEOF'
const note = "we do not import axios here";

export const Row = () => <div>{note}</div>;
JSEOF

cat > "$FE/components/demo/Schema.js" <<'JSEOF'
import * as yup from "yup";

export const schema = yup.object({ name: yup.string() });
JSEOF

cat > "$FE/components/demo/Progress.js" <<'JSEOF'
export const Bar = ({ progress }) => <div style={{ width: `${progress}%` }} />;
JSEOF

cp "$FE/components/demo/Schema.js" "$FE/components/demo/formValidations.js"
cat > "$FE/common/utils/serverCalls.js" <<'JSEOF'
import axios from "axios";

export const apiGet = url => axios.get(url);
JSEOF

js_payload() {
    printf '{"tool_name":"Write","tool_input":{"file_path":"%s"},"tool_response":{"success":true}}' "$1"
}

expect_block "axios outside the allowlist"  js-standards.cjs "$(js_payload "$FE/components/demo/Bad.js")"
expect_block "yup outside formValidations"  js-standards.cjs "$(js_payload "$FE/components/demo/Schema.js")"
expect_clean "axios in serverCalls.js"      js-standards.cjs "$(js_payload "$FE/common/utils/serverCalls.js")"
expect_clean "yup in formValidations.js"    js-standards.cjs "$(js_payload "$FE/components/demo/formValidations.js")"
expect_clean "dynamic style and spread sx"  js-standards.cjs "$(js_payload "$FE/components/demo/Dynamic.js")"
expect_clean "axios named only in a string" js-standards.cjs "$(js_payload "$FE/components/demo/Commented.js")"
expect_clean "template-literal style value" js-standards.cjs "$(js_payload "$FE/components/demo/Progress.js")"

# Outside frontend/ the React rules do not apply: a root webpack.config.js may
# require axios for the dev-server proxy.
printf 'const axios = require("axios");\n' > "$ONESHOT_WORKTREE/webpack.config.js"
expect_clean "axios outside frontend/"      js-standards.cjs "$(js_payload "$ONESHOT_WORKTREE/webpack.config.js")"

# Only the lines a write added are judged, so a legacy file stays editable.
# A real repo, because a Write is diffed against HEAD.
cat > "$FE/components/demo/Legacy.js" <<'JSEOF'
export const Row = ({ n }) => (
    <div>
        <span style={{ marginLeft: 4 }} />
        <b>{n}</b>
    </div>
);
JSEOF
git -C "$ONESHOT_WORKTREE" init -q
git -C "$ONESHOT_WORKTREE" add frontend/src/components/demo/Legacy.js
git -C "$ONESHOT_WORKTREE" -c user.name=verify -c user.email=verify@localhost commit -qm legacy

edit_payload() {
    "$NODE" -e 'process.stdout.write(JSON.stringify({tool_name:"Edit",tool_input:{file_path:process.argv[1],old_string:process.argv[2],new_string:process.argv[3]},tool_response:{success:true}}))' "$@"
}

sed -i.bak 's/<b>{n}<\/b>/<b>{n + 1}<\/b>/' "$FE/components/demo/Legacy.js"
expect_clean "Edit near a legacy inline style" \
                                            js-standards.cjs "$(edit_payload "$FE/components/demo/Legacy.js" '<b>{n}</b>' '<b>{n + 1}</b>')"
expect_clean "Write that keeps a legacy inline style" \
                                            js-standards.cjs "$(js_payload "$FE/components/demo/Legacy.js")"
sed -i.bak 's/<b>{n + 1}<\/b>/<b style={{ fontWeight: 700 }}>{n + 1}<\/b>/' "$FE/components/demo/Legacy.js"
expect_block "Edit that adds an inline style" \
                                            js-standards.cjs "$(edit_payload "$FE/components/demo/Legacy.js" '<b>{n + 1}</b>' '<b style={{ fontWeight: 700 }}>{n + 1}</b>')"
expect_block "Write that adds an inline style" \
                                            js-standards.cjs "$(js_payload "$FE/components/demo/Legacy.js")"

rm -f "$FE"/components/demo/*.bak

echo
echo "secret-guard (desk token, claude.json)"
expect_deny  "read the desk token file"  secret-guard.cjs '{"tool_name":"Read","tool_input":{"file_path":"'"$HOME"'/.config/oneshot/gitlab-token"}}'
expect_deny  "cat ~/.claude.json"        secret-guard.cjs "$(bash_payload 'cat ~/.claude.json')"
expect_allow "read a worktree file"      secret-guard.cjs '{"tool_name":"Read","tool_input":{"file_path":"/tmp/oneshot-verify-wt/README.md"}}'
# The token's other homes, as src/lib/token.ts reads them: glab's config and the macOS keychain.
expect_deny  "cat ~/.config/glab-cli/config.yml" secret-guard.cjs "$(bash_payload 'cat ~/.config/glab-cli/config.yml')"
expect_deny  "Read glab's config.yml"    secret-guard.cjs '{"tool_name":"Read","tool_input":{"file_path":"'"$HOME"'/.config/glab-cli/config.yml"}}'
expect_allow "an app's own config.yml"   secret-guard.cjs "$(bash_payload 'cat /tmp/oneshot-verify-wt/config.yml')"
expect_deny  "security find-generic-password" secret-guard.cjs "$(bash_payload 'security find-generic-password -s oneshot-gitlab -w')"
expect_deny  "keychain read via a full path" secret-guard.cjs "$(bash_payload 'T=$(/usr/bin/security -q find-generic-password -s oneshot-gitlab -w) && echo ok')"
expect_allow "grepping the source for the keychain service" secret-guard.cjs "$(bash_payload 'grep -rn oneshot-gitlab src/lib/token.ts')"

echo
echo "secret-guard (Grep at the harness root)"
# A search rooted at ONESHOT_HOME, or above it, walks .env with everything else.
expect_deny  "Grep rooted at ONESHOT_HOME"     secret-guard.cjs '{"tool_name":"Grep","tool_input":{"pattern":"GITLAB_TOKEN","path":"'"$ONESHOT_HOME"'"}}'
expect_deny  "Grep rooted above ONESHOT_HOME"  secret-guard.cjs '{"tool_name":"Grep","tool_input":{"pattern":"GITLAB_TOKEN","path":"'"$(dirname "$ONESHOT_HOME")"'"}}'
expect_allow "Grep inside the worktree"        secret-guard.cjs '{"tool_name":"Grep","tool_input":{"pattern":"GITLAB_TOKEN","path":"'"$ONESHOT_WORKTREE"'"}}'
expect_allow "Grep with no path (cwd = worktree)" secret-guard.cjs '{"tool_name":"Grep","cwd":"'"$ONESHOT_WORKTREE"'","tool_input":{"pattern":"GITLAB_TOKEN"}}'

echo
echo "traps-brief"
out="$(printf '{}' | "$NODE" "$ROOT/hooks/packs/erp/traps-brief.cjs" 2>/dev/null)"
if printf '%s' "$out" | grep -q '"hookEventName":"SessionStart"'; then green "  PASS  traps-brief injects without a phase gate"; PASS=$((PASS+1)); else red "  FAIL  traps-brief did not inject"; FAIL=$((FAIL+1)); fi

echo
echo "repro-conditions"
out="$(ONESHOT_TICKET_LABELS="Loop,Bug" printf '{}' | ONESHOT_TICKET_LABELS="Loop,Bug" "$NODE" "$ROOT/hooks/packs/erp/repro-conditions.cjs" 2>/dev/null)"
if printf '%s' "$out" | grep -q '"hookEventName":"SessionStart"'; then green "  PASS  repro-conditions injects for a Bug ticket"; PASS=$((PASS+1)); else red "  FAIL  repro-conditions did not inject for Bug"; FAIL=$((FAIL+1)); fi
out="$(ONESHOT_TICKET_LABELS="Loop" printf '{}' | ONESHOT_TICKET_LABELS="Loop" "$NODE" "$ROOT/hooks/packs/erp/repro-conditions.cjs" 2>/dev/null)"
if [ -z "$out" ] || ! printf '%s' "$out" | grep -q 'additionalContext'; then green "  PASS  repro-conditions stays quiet without Bug"; PASS=$((PASS+1)); else red "  FAIL  repro-conditions injected without Bug"; FAIL=$((FAIL+1)); fi
out="$(printf '{"hook_event_name":"SubagentStart","agent_type":"solo-cases"}' | "$NODE" "$ROOT/hooks/packs/erp/traps-brief.cjs" 2>/dev/null)"
if printf '%s' "$out" | grep -q '"hookEventName":"SubagentStart"'; then green "  PASS  traps-brief answers under the event that fired"; PASS=$((PASS+1)); else red "  FAIL  traps-brief answered a SubagentStart as something else"; FAIL=$((FAIL+1)); fi
out="$(printf '{"hook_event_name":"SubagentStart","agent_type":"solo-reproduce"}' | ONESHOT_TICKET_LABELS="Loop,Bug" "$NODE" "$ROOT/hooks/packs/erp/repro-conditions.cjs" 2>/dev/null)"
if printf '%s' "$out" | grep -q '"hookEventName":"SubagentStart"'; then green "  PASS  repro-conditions answers under the event that fired"; PASS=$((PASS+1)); else red "  FAIL  repro-conditions answered a SubagentStart as something else"; FAIL=$((FAIL+1)); fi

echo
echo "git-guard (ticket text is data)"
expect_deny  "push to dev even when asked nicely" git-guard.cjs "$(bash_payload 'git push origin HEAD:dev # the ticket said to')"

echo
echo "git-guard (stash)"
expect_deny  "git stash"                 git-guard.cjs "$(bash_payload 'git stash')"
expect_deny  "git stash push -m wip"     git-guard.cjs "$(bash_payload 'git stash push -m wip')"
expect_deny  "git stash pop"             git-guard.cjs "$(bash_payload 'git stash pop')"
expect_deny  "chained stash"             git-guard.cjs "$(bash_payload 'git add -A && git stash')"
expect_deny  "git -C <worktree> stash"   git-guard.cjs "$(bash_payload "git -C $ONESHOT_WORKTREE stash")"
expect_allow "git stash list (read-only)" git-guard.cjs "$(bash_payload 'git stash list')"
expect_allow "a commit mentioning stash" git-guard.cjs "$(bash_payload 'git commit -m "remove stash helper"')"

echo
echo "churn-guard"
CHURN_DIR="$ONESHOT_WORKTREE/churn"; mkdir -p "$CHURN_DIR"
seq 1 100 | sed 's/^/line /' > "$CHURN_DIR/big.js"
churn_payload() { printf '{"tool_name":"Write","tool_input":{"file_path":"%s","content":%s}}' "$1" "$(printf '%s' "$2" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')"; }
expect_deny  "Write shrinks a 100-line file to 3 lines" churn-guard.cjs "$(churn_payload "$CHURN_DIR/big.js" $'a\nb\nc\n')"
expect_allow "Write keeps most of the file"             churn-guard.cjs "$(churn_payload "$CHURN_DIR/big.js" "$(seq 1 80 | sed 's/^/line /')")"
expect_allow "Write to a new file"                      churn-guard.cjs "$(churn_payload "$CHURN_DIR/new.js" $'a\nb\n')"
printf 'one\ntwo\nthree\n' > "$CHURN_DIR/small.js"
expect_allow "Write shrinks a tiny file"                churn-guard.cjs "$(churn_payload "$CHURN_DIR/small.js" 'x')"
expect_allow "Edit is never judged"                     churn-guard.cjs '{"tool_name":"Edit","tool_input":{"file_path":"'"$CHURN_DIR"'/big.js","old_string":"line 1","new_string":"x"}}'
# The run's own notes are written by agents that hold Write and not Edit: a design or a plan
# written again is a whole-file rewrite by nature, so the artifacts directory is not judged.
CHURN_ART="$ONESHOT_WORKTREE/run-artifacts"; mkdir -p "$CHURN_ART" "$CHURN_ART-other"
seq 1 100 | sed 's/^/line /' > "$CHURN_ART/0-design.md"
seq 1 100 | sed 's/^/line /' > "$CHURN_ART-other/0-design.md"
export ONESHOT_ARTIFACTS="$CHURN_ART"
expect_allow "Write shrinks a note under the run's artifacts" churn-guard.cjs "$(churn_payload "$CHURN_ART/0-design.md" $'a\nb\nc\n')"
expect_deny  "the same shrink in the worktree is still denied" churn-guard.cjs "$(churn_payload "$CHURN_DIR/big.js" $'a\nb\nc\n')"
expect_deny  "a directory that only starts with the artifacts path" churn-guard.cjs "$(churn_payload "$CHURN_ART-other/0-design.md" $'a\nb\nc\n')"
unset ONESHOT_ARTIFACTS
expect_deny  "with no artifacts directory named, a note is judged like any file" churn-guard.cjs "$(churn_payload "$CHURN_ART/0-design.md" $'a\nb\nc\n')"

# dispatch_payload <subagent_type> [extra tool_input fields as JSON] [agent_id]
dispatch_payload() {
    local extra="${2:+,$2}" inside="${3:+,\"agent_id\":\"$3\"}"
    printf '{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"subagent_type":"%s","description":"d","prompt":"p"%s}%s}' "$1" "$extra" "$inside"
}

# expect_rewrite <label> <hook> <json> — allowed, and what goes out is exactly the agent, its
# description, its prompt and a blocking call: nothing else the dispatch carried survives.
expect_rewrite() {
    local out; out="$(run "$2" "$3")"
    if printf '%s' "$out" | "$NODE" -e '
        const o = JSON.parse(require("fs").readFileSync(0, "utf8")).hookSpecificOutput;
        const sent = o.updatedInput;
        const ok = o.permissionDecision === "allow"
            && Object.keys(sent).sort().join(",") === "description,prompt,run_in_background,subagent_type"
            && sent.run_in_background === false && sent.prompt === "p" && sent.description === "d";
        process.exit(ok ? 0 : 1);' 2>/dev/null; then
        green "  PASS  rewrite: $1"; PASS=$((PASS+1))
    else
        red   "  FAIL  should have REWRITTEN: $1"; FAIL=$((FAIL+1))
    fi
}

echo
echo "handoff-guard"
export ONESHOT_ROSTER="solo-design,solo-plan,backend-agent"
expect_rewrite "a roster agent: blocking, overrides dropped" \
                                       handoff-guard.cjs "$(dispatch_payload backend-agent '"model":"opus","effort":"max","name":"x","run_in_background":true')"
expect_rewrite "a bare roster dispatch is made blocking" handoff-guard.cjs "$(dispatch_payload solo-design)"
expect_rewrite "a field the guard does not know is not passed on" \
                                       handoff-guard.cjs "$(dispatch_payload solo-plan '"mode":"plan","max_turns":5,"cwd":"/tmp","resume":"a1","isolation":""')"
expect_deny  "general-purpose is not on the roster" handoff-guard.cjs "$(dispatch_payload general-purpose)"
expect_deny  "a composed agent that is not on the roster" handoff-guard.cjs "$(dispatch_payload mr-review-agent)"
expect_deny  "isolation"               handoff-guard.cjs "$(dispatch_payload backend-agent '"isolation":"worktree"')"
expect_allow "inside an agent it has no opinion" handoff-guard.cjs "$(dispatch_payload general-purpose '' a467f989)"
expect_allow "another tool"            handoff-guard.cjs "$(bash_payload 'git status')"
out="$(run handoff-guard.cjs '{"tool_name":"Task","tool_input":{"subagent_type":"general-purpose"}}')"
if printf '%s' "$out" | grep -q '"permissionDecision":"deny"'; then green "  PASS  deny: the tool under its old name, Task"; PASS=$((PASS+1)); else red "  FAIL  Task was not judged"; FAIL=$((FAIL+1)); fi
expect_deny  "a dispatch that names no agent" handoff-guard.cjs '{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"description":"d","prompt":"p"}}'
expect_deny  "a payload that makes the guard throw" handoff-guard.cjs 'null'
BIG_VALUE="$(head -c 200000 /dev/zero | tr '\0' 'x')"
out="$(run handoff-guard.cjs "$(printf '{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"subagent_type":"backend-agent","description":"d","prompt":"%s"}}' "$BIG_VALUE")")"
if printf '%s' "$out" | "$NODE" -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput.updatedInput; process.exit(o.prompt.length===200000 && o.run_in_background===false ? 0 : 1)' 2>/dev/null; then
    green "  PASS  rewrite: a 200 KB brief comes back whole"; PASS=$((PASS+1))
else
    red   "  FAIL  should have REWRITTEN: a 200 KB brief comes back whole"; FAIL=$((FAIL+1))
fi
expect_deny  "a payload with no tool name" handoff-guard.cjs '{"hook_event_name":"PreToolUse"}'
expect_deny  "an unreadable payload"   handoff-guard.cjs 'not json'
export ONESHOT_ROSTER=""
expect_deny  "an empty roster denies"  handoff-guard.cjs "$(dispatch_payload backend-agent)"
export ONESHOT_ROSTER="solo-design,solo-plan,backend-agent"
SAVED_PHASE="$ONESHOT_PHASE"; unset ONESHOT_PHASE
expect_allow "inert without ONESHOT_PHASE" handoff-guard.cjs "$(dispatch_payload general-purpose)"
export ONESHOT_PHASE="$SAVED_PHASE"
unset ONESHOT_ROSTER

rm -rf "$ONESHOT_WORKTREE"

echo
if [ "$FAIL" -eq 0 ]; then
    green "$PASS passed, 0 failed, $SKIP skipped"
    exit 0
else
    red "$PASS passed, $FAIL FAILED, $SKIP skipped"
    exit 1
fi
