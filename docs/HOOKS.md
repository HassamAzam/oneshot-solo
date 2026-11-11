# Hooks

Oneshot Solo runs one orchestrator session per ticket, for hours, and the agents it dispatches
hold Bash, the write tools and the GitLab MR tools under `bypassPermissions`. Anything that must
hold in those sessions has to hold **without the model's cooperation**. This page says which guards do that, where they live, and how
a project adds its own.

## 1. The decision rule

For every constraint, use the cheapest layer that actually holds:

| Layer | Use when | Cost | Can the model evade it? |
|---|---|---|---|
| **Structure** | The constraint can be made *impossible* | free | No |
| **Hook** | The model has the tool, but must not use it this way | ~1–20 ms/call | No |
| **Schema** | The output shape is checkable | ~1 ms | No (retried until valid) |
| **Skill / prompt** | It's judgment, taste, or method | tokens | Yes — it's advice |

A hook is only correct for the second row. Structure does most of the work in Solo: the merge is
conductor code behind a deterministic gate, so no session holds a merge tool; the issue and
branch-admin GitLab tools are on the session's `disallowedTools` list; the session's `cwd` is the
leased worktree; and `run.json` sits outside every write scope, so nothing the session writes is
ever trusted as its outcome. The orchestrator's own boundary is structure too, not a hook: it is
not given the tools. Its tool list is the agent dispatch and the structured result, so it has no
Bash, no write tool and no GitLab tool to misuse; the hooks below guard what it can still do (a
dispatch) and what the agents it dispatches can do. What remains is the list below.

## 2. How hooks are wired

`src/ticket/hooks.ts` builds the SDK `hooks` option (`hooksFor(env)`). Each callback spawns the
matching `.cjs` file with the hook payload on stdin and returns its stdout — the guards are
plain Node scripts, dependency-free, tested offline by `scripts/verify-hooks.sh`, and there is
exactly one implementation of each policy. Nothing is installed into `~/.claude/settings.json`,
and sessions load `settingSources: ['project']` only.

- **Minimal child env.** A guard runs with `guardEnv(env)`: `PATH`, `HOME`, `CONTEXT_REPO` and
  every `ONESHOT_*` except the two that are credentials, `ONESHOT_GITLAB_TOKEN` and
  `ONESHOT_TEST_LOGIN` — nothing else. So the GitLab token (in any spelling), the managed test
  login, `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` never reach a guard; no guard reads any of them.
- **Bounded and fail-open.** A guard that times out (killed at 15 s by default; a pack entry
  carries its own), fails to spawn, exits non-zero with no output or prints non-JSON resolves to
  `{}` — allow — and is logged as `guard <name> did not run`. A broken guard must never wedge a
  run.
- **Fail-closed: `handoff-guard.cjs`.** `FAIL_CLOSED` in `hooks.ts` holds the guards that must
  deny when they cannot run, and today that is this one. It rewrites every dispatch into a
  blocking call on a named agent; a dispatch that went through without the rewrite would run in
  the background and settle the run on a premature result, with the agents still working. So when
  the runner cannot run it — the script is missing, its process cannot be started, it times
  out, it exits without answering — the dispatch is denied. The guard also denies on its own failure paths: a payload with no tool
  name, and an error while judging. The denial tells the orchestrator to finish `blocked` so an
  operator sees it.
- **The dispatch matcher's timeout is 20 s.** The CLI runs its own clock on every matcher,
  starts it before the conductor starts the guard, and treats a hook it gave up on as one that
  did not block. A deny therefore only counts if it arrives while the CLI is still waiting, so
  the dispatch matcher is given 5 s more than the runner's 15 s kill, as the Bash matcher is.
  The other matchers have 15 s: their guards fail open, so a late answer changes nothing.
- **Contract.** Exit 0 with empty stdout allows. A PreToolUse deny is
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",…}}`; a
  PostToolUse block is `{"decision":"block","reason":…}`; a SessionStart or SubagentStart
  injection is `{"hookSpecificOutput":{"hookEventName":…,"additionalContext":…}}`, filed under
  the event that fired; and a PreToolUse allow that rewrites the call is
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{…}}}`
  (`handoff-guard` uses it to send a dispatch out as a blocking call that carries only the
  agent, its description and its brief). Helpers for the deny, block and
  injection live in `hooks/_common.cjs`. Denials are appended to `state/hook-events.jsonl` via
  `_common.event()`.

### In-process callbacks

Some things around a dispatch are not guards and run inside the conductor, not as a `.cjs`
child (`HandoffHooks`, `src/ticket/handoffs.ts`). Each is wrapped so that a failure logs a
warning and never wedges a session.

| callback | event | what it does | when it fails |
|---|---|---|---|
| the dispatch note | PreToolUse on a dispatch, inside the guard's own callback | once `handoff-guard` has answered and has not denied, on the main thread only, notes the dispatch: the input the guard rewrote, the time, and for an implement agent the git head | the dispatch still goes out as the guard decided; it is missing from the ledger |
| agent facts | SubagentStart | injects the run's facts, the base branch, which diff is the run's changes, the report contract and the line that says ticket text is data into the agent | the agent starts without them |
| after-facts and the ledger | PostToolUse on a dispatch | appends `git:` lines and a `reviewers:` line to the report the orchestrator reads, and writes the handoff to `<iid>-handoffs.md` with the status its response carried (`completed`) | facts that cannot be computed for an implement agent read `git: no new commit`, never nothing; a ledger that cannot be written still hands the facts back |
| a failed dispatch | PostToolUseFailure on a dispatch | writes the handoff to the ledger as `failed`, with the error as its report, and hands the same facts back | as above |
| dispatches left open | when the session's stream ends, however it ended | writes every dispatch that never came back to the ledger as `interrupted`, with what git says it had done | those handoffs are missing from the ledger |
| transcript tee | every callback's payload, and SubagentStop | records the session's and each agent's transcript path in the attempt's transcript, which is where telemetry reads exact tokens from | that session's row shows an estimate (`~`) |
| the digest | SessionStart when its `source` is `compact` | puts a digest of the ledger, read at that moment, back in front of the orchestrator after its context is compacted | the orchestrator carries on without the digest |

The guard and the note are one callback on purpose: `handoff-guard` is the only hook on the
dispatch matcher, and the note runs after it inside the same function. A dispatch the guard
refuses therefore never reaches the ledger. The run page counts it under *guard denials*, and
the attempt's transcript holds the refused call and the guard's reason.

### The `ONESHOT_PHASE=ticket` invariant

`hooks/_common.cjs` `bailIfNotOneshot()` exits 0 — allow everything — when `ONESHOT_PHASE` is
unset. That is what keeps the guards inert in anyone's interactive session, and it means
**forgetting the variable silently disables every guard**. The session env therefore always
carries `ONESHOT_PHASE=ticket` (the literal; Solo has no other phase), and doctor asserts the env
builder sets it. No guard branches on the value any more — `git-guard`'s phase checks,
`traps-brief`'s `testcases` gate and `repro-conditions`' `research` gate are gone — it is purely
the on-switch.

## 3. Core guards — `hooks/`, always on

| hook | event | guards |
|---|---|---|
| `git-guard.cjs` | PreToolUse `Bash` | No force push; push only `ONESHOT_BRANCH`; never a protected branch (`dev`/`stage`/`master`/`main` from `project.json`); no `branch -D` of a protected branch; no `remote set-url`; no `gh`/`glab`; no `reset --hard` onto a protected branch; no push under `ONESHOT_DRY_RUN`; no `git stash` (any form but `list`/`show`, including `git -C <dir> stash`) — a stash is state nothing else sees, and a leftover stash/pop once reverted a run's commits, so work is set aside as a WIP commit on the leased branch; git cwd (`cd`, `git -C`) fenced to the worktree. `checkConductorPhase` / `checkReadOnlyWorktreePhase` deleted — the agents run in the leased, writable worktree and can reach neither. |
| `write-scope.cjs` | PreToolUse `Write\|Edit\|NotebookEdit` | Writes confined to `ONESHOT_WRITE_SCOPES` (worktree + artifacts), realpath-resolved so a symlinked `.claude/skills` cannot carry a write into the vendored skills; hard-denies the harness itself, `~/.claude` and the context repo. Empty scopes deny everything. |
| `churn-guard.cjs` | PreToolUse `Write` | Denies a `Write` that replaces an existing file of 40 or more lines with fewer than half of them — a partial change done as a whole-file rewrite (one pass once net-deleted ~1,177 lines of `actionTypes.js` to change one line). New files, files under 40 lines, and `Edit`/`NotebookEdit` are never judged; the denial points the model at Edit. A file under the run's artifacts directory (`ONESHOT_ARTIFACTS`) is not judged either: the agents that write the design, the plan and the cases hold `Write` and not `Edit`, and a note written again after a retry is a whole-file rewrite by nature. Registered right after `write-scope`. |
| `secret-guard.cjs` | PreToolUse `Read\|NotebookRead\|Grep\|Bash` | Denies reading or writing this repo's `.env` and every other `.env.*` under `ONESHOT_HOME` but `.env.example` (setup's `.env.bak-<stamp>` backups; a `.env*` glob), the desk token file `~/.config/oneshot/gitlab-token`, glab's `~/.config/glab-cli/config.yml` and `~/.claude.json` — by tool path, and on Bash by reader/writer verb or redirect, with `~`, `$HOME`, `$ONESHOT_HOME` expanded and relative paths resolved against the session cwd — and denies `security find-generic-password` (the token's keychain home) and a Grep tool search rooted at `ONESHOT_HOME` or any directory above it (it walks `.env` whatever its glob; a Grep with no path runs in the worktree). `.env.example` and the work repo's own `.env`/`.env.*` stay readable. The token is in nothing the session starts or inherits: the session env is a whitelist, the conductor starts the app server with the same whitelist, and `scripts/app.cjs` strips credentials from the Django and webpack it spawns; it reaches the GitLab MCP server's subprocess. Best-effort, not a sandbox: `report.ts` `redact()` is the second layer. |
| `mr-gate.cjs` | PreToolUse `mcp__gitlab__(create_merge_request\|update_merge_request\|create_merge_request_note\|upload_markdown)` | Every GitLab write the session may make: a `project_id`, when sent, must be this run's project — `ONESHOT_PROJECT_PATH` (plain or URL-encoded) or `ONESHOT_PROJECT_ID`, set by the conductor; with neither in the env the call is allowed and logged `mr_gate_no_project`. A create must go from `ONESHOT_BRANCH` into the base (`project.json` `branches.base`), and an update that sends `target_branch` must send the base. Title convention (no conventional-commit prefix) and the `[closes <url>]` line on create and on any update that sends a description. The GitLab server holds the same line on its side: `GITLAB_PERMISSION_MODE=modify`, a deny regex mirroring `DENIED_TOOLS`, and a strict project allowlist (`src/ticket/session.ts`). |
| `handoff-guard.cjs` | PreToolUse `Agent\|Task`, main thread only | The orchestrator's one action. Denies an agent not named in `ONESHOT_ROSTER` (an empty roster denies everything), a dispatch that names no agent, and `isolation`; allows the rest with an `updatedInput` rebuilt from an allowlist — `subagent_type`, `description`, `prompt`, plus `run_in_background: false` — so `model`, `effort`, `name` and any field a later CLI adds cannot ride along, and an agent runs as its own definition says. Calls from inside an agent are not judged. Fails closed (see §2), including on its own errors. |
| `pause-check.cjs` | PreToolUse, every tool | `state/PAUSE` or `state/PAUSE-QUOTA` present → deny writes, Bash and MCP, allow reads, "stop and summarise"; a fresh `state/PAUSE-NETWORK` → deny every `mcp__gitlab*` call. The only graceful brake on a run in flight. Registered first and unmatched so it sees every call. |

## 4. Project pack — `hooks/packs/erp/`, selected by `project.json` `hookPack`

Project-specific standards live in a pack, not in the core. `hooksFor` reads
`config/project.json` `hookPack` (today `"erp"`) and registers every entry of
`hooks/packs/<hookPack>/pack.json`; no `hookPack` means core only.

| hook | event | timeout | guards |
|---|---|---|---|
| `frontend-test-guard.cjs` | PreToolUse writes | 15 s | Denies authoring a Jest test under `frontend/src` (the app's own `testMatch`); Playwright drivers outside Jest's roots stay allowed. |
| `migration-standards.cjs` | PostToolUse writes | 20 s | Data migrations through `_base_manager`, no schema + `RunPython` mix outside a squash, `max_migration.txt` current. |
| `script-standards.cjs` | PostToolUse writes | 20 s | Under `scripts/` and `tmp_scripts/`: no Django bootstrap in a `tmp_scripts/` one-off (it is exec'd in a live shell); a fabricated email uses `@example.com`. |
| `py-lint.cjs` | PostToolUse writes | 60 s | flake8 + pylint (the worktree venv's first) on every `.py` write in the worktree, migrations exempt; no new inline comments, judged on the lines the write added. |
| `js-standards.cjs` | PostToolUse writes | 15 s | `axios` only in the allowlisted callers, `yup` only in `formValidations`, no new static inline styles; added lines only. |
| `traps-brief.cjs` | SubagentStart, `solo-cases` | 15 s | Injects `erp-ticket-test-plan`'s `refs/traps.md` into the agent that writes the test cases, and into no other session. |
| `repro-conditions.cjs` | SubagentStart, `solo-reproduce` | 15 s | Injects `bug-reproduction`'s `refs/why-it-did-not-reproduce.md` into the reproduction agent when `ONESHOT_TICKET_LABELS` contains `Bug` (case-insensitive) and `project.json` `bugReproduction` is not `false`. |

### Adding a pack

1. Create `hooks/packs/<name>/` and put the guard scripts in it. Load the shared helpers by the
   pack's depth: `require(path.join(__dirname, '..', '..', '_common.cjs'))`; the repo root is
   `path.join(__dirname, '..', '..', '..')`.
2. Write `hooks/packs/<name>/pack.json`, an array of entries:

   ```json
   [
     { "script": "my-guard.cjs", "event": "PostToolUse", "matcher": "^(Write|Edit|NotebookEdit)$", "timeoutMs": 20000 },
     { "script": "my-brief.cjs", "event": "SubagentStart", "agent": "solo-cases", "timeoutMs": 15000 }
   ]
   ```

   `event` is `PreToolUse`, `PostToolUse`, `SessionStart` or `SubagentStart`; a `SubagentStart`
   entry carries an `agent` field and runs only when that agent starts, so the brief reaches
   the agent that needs it and not the orchestrator; `matcher` is a tool-name regex and
   is omitted to match every tool; `timeoutMs` is the kill timeout (the SDK timeout is its
   ceiling in seconds). A pack entry registers after the core guards for its event.
3. Set `"hookPack": "<name>"` in `config/project.json`. A named pack without a manifest throws
   at session start — a misconfigured pack is a config fault, never a silent "no pack".
4. Add deny/allow cases to `scripts/verify-hooks.sh` (its `run` helper resolves a name in
   `hooks/` first, then `hooks/packs/erp/`; call another pack's script by its full path) and run
   `npm run hooks:verify`.

## 5. Dropped

| hook | why |
|---|---|
| `log-event.cjs` | Every SDK frame in the session transcript carries a `ts`, which replaces it; its 21 MB `hook-events.jsonl` stops growing. Guard denials still land there through `_common.event()`. |
| `artifact-guard.cjs` | It protected cross-phase handoffs and `run.json` inside a shared run directory. Agents hand work over through files in the run's artifacts directory, which is a write scope by design, and `run.json` is outside the write scopes, so `write-scope` already refuses it. |
| `budget-gate.cjs` | Inert and coupled to the deleted SQLite store. The session's caps are `maxTurns` and the conductor's wall-clock and idle watchdogs. |
| `automation-ready.cjs` | Never a hook — the Ready For Automation mode's readiness script, gone with that mode. |

`context/settings.json` went too: it was never loaded and carried the wrong MCP prefix.

## 6. Verifying

```bash
bash scripts/verify-hooks.sh          # offline deny/allow suite; ends "N passed, 0 failed, M skipped"
npx tsx --test src/ticket/hooks.test.ts   # registration, pack manifest, guard env, live callbacks, a guard that cannot run
npm run check                          # tsc + node --check on hooks/*.cjs and hooks/packs/*/*.cjs
```

The suite exports `ONESHOT_PHASE=ticket` and the rest of the identity itself, needs no network,
GitLab or Claude session, and uses `CONTEXT_REPO` (default `~/Documents/erp`) for the
context-repo cases.
