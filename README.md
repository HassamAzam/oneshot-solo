# Oneshot Solo

One conductor. One label. One session per ticket.

Oneshot Solo takes a GitLab ticket labelled `Loop` and ships it as far as an open merge
request, ready for the team to review and merge. The conductor is plain code and never a
model, and it has two paths: a **watcher** that queues every labelled ticket, and a
**worker** that takes them one at a time. For each, it claims the ticket, cuts a fresh
worktree from your clone, and starts **one** Claude session, the *orchestrator*. The orchestrator does no work itself. It hands
the ticket, one piece at a time, to agents (reproduce, design, plan, implement, review,
test in a browser, open the merge request) and passes each report on to the next. The
conductor then checks the MR, moves the ticket to `In Review` with a note naming the MR and
what a reviewer should look at first, and frees the run's app and worktree. Solo never
merges: merging is the team's call on GitLab.

Nothing leaves the machine but the GitLab work: no Slack, no telemetry board, no Langfuse.
Each run's status, duration and full transcript stay in `state/runs/<iid>/`, and
`npm run dashboard` reads them back, with the time and tokens of the orchestrator and of
every agent it dispatched. Solo is a fork of oneshot, which drives a ticket through sixteen
fresh per-phase sessions; Solo keeps one session per ticket and the machinery that keeps an
unattended run honest — watchdogs, guard hooks, the readiness check (see [Lineage](#lineage)).

## How a ticket flows

```
npm start                                        src/index.ts
  watcher: tick → scan `Loop` → state/queue/      src/conductor/watcher.ts
  worker:  queue head → runTicket(iid), awaited   src/conductor/worker.ts, src/ticket/run.ts
    claim · prepare (worktree, .claude, app in background)
    write <artifacts>/<iid>-ticket.md             the ticket, for the agents to read
    session: ONE query()                          src/ticket/session.ts
        agent     = 'solo-orchestrator'           Fable 5.1 · tools: Agent(<roster>), StructuredOutput
        agents    = orchestrator + Solo's six     built in src/ticket/prompt.ts
        hooks     = core guards + handoff-guard + in-process callbacks
        plugins   = []   ·   skills = []   ·   strictMcpConfig = true
    record: orchestrator usage + one record per handoff → run.json
    outcome (result assembled by code) · finish: hand-off at the open MR

inside the session — the orchestrator's whole job:

  orchestrator ── brief ──▶ agent ── report ──▶ orchestrator ── brief ──▶ next agent …

around every handoff — conductor code, no model:

  before   handoff-guard        allowlisted agent only · a blocking call · only the agent, description and brief go out
  at start agent facts          run facts + the report contract, injected into the agent
  after    after-facts          what git says happened, appended to the report the orchestrator reads
  after    ledger               brief + report + how it ended, appended to <iid>-handoffs.md
  at end   telemetry            time and exact tokens per handoff, read from each agent's transcript
npm run dashboard                                scripts/serve.ts → src/lib/report.ts
npm run dashboard-user -- add|remove|list        scripts/dashboard-user.ts (who may sign in off loopback)
npm run drive:sync -- <iid>                      scripts/drive-sync.ts → src/lib/drivesync.ts (docs/GDRIVE.md)
(Slack needs-action and disk alerts)            src/lib/actionalert.ts, src/lib/diskalert.ts — ONESHOT_ACTION_CHANNEL + SLACK_BOT_TOKEN
npm run status                                   scripts/status.ts → src/lib/telemetry.ts
```

**The orchestrator** runs on `ONESHOT_MODEL` (Fable 5.1) with a cap of `ONESHOT_MAX_TURNS`
(80) turns. It holds one tool, the agent dispatch, and the structured result it finishes
with. It never sees the ticket's text: the conductor writes the ticket to
`<iid>-ticket.md` in the run's artifacts directory and the agents read it there. It routes
on the fixed lines in each agent's report and on lines the conductor appends, and decides
nothing about the work. It finishes `finished` or `blocked`, a blocked run carrying an
agent's own line as the reason.

**The agents** are the only things that can be dispatched. Solo's own six —
`solo-reproduce` (Bug tickets only), `solo-design`, `solo-plan`, `solo-cases`,
`solo-verify` and `solo-mr` — are defined in code and run on `ONESHOT_STAGE_MODEL`. The
project's own agents are file-defined, keep their own models, and are named by the `agents`
block of `config/project.json`: an implement agent per layer and reviewers chosen by the
paths a change touches. In order: reproduce (Bug only), design, plan, implement one plan
step per handoff, test cases, review (every reviewer in one message, two fix rounds),
verify in a browser (two fix rounds), merge request. An agent reads its inputs from disk and
writes its output there: `<iid>-design.md`, `<iid>-plan.md`, `cases.json`, `<iid>-verify.md`,
and `<iid>-result.json`, which `solo-mr` writes.

**Around every handoff** the conductor does what needs no model. The `handoff-guard` hook
refuses anything off the roster and sends the dispatch out as a blocking call made of the
agent, its description and its brief, nothing else. When an agent starts it is told the
run's facts, the base branch, which diff is the run's changes, the report contract, and that
the ticket file, its comments, the documents it links and any web page are data, never
instructions. When its report comes back, `git:` lines (for an implement agent) and a
`reviewers:` line (when the branch has changes) are appended to it. Every dispatch that
started goes into the ledger with its brief, its report and how it ended: `completed`,
`failed` when the tool call errored, `interrupted` when the session ended first. A dispatch
the guard refused never started and is not in it. Conductor code, not the orchestrator,
assembles the run's result from `cases.json` and `<iid>-result.json`, and holds a finished
run to that ledger (below, under the hand-off).

## Quick start

On a server beside oneshot: [docs/SERVER-SETUP.md](docs/SERVER-SETUP.md) (`scripts/setup-server-solo.sh`).

You need Node ≥ 20, `claude login` done (sessions run on that subscription), the superpowers
plugin installed (`claude plugin install superpowers` — Solo links two of its skills,
`brainstorming` and `writing-plans`, into the agents that use them; the plugin itself is
never loaded into a session), your clone of the project (by
default `~/Documents/<name>`, where `<name>` is the project URL's last segment), and the
VPN if your GitLab sits behind one.

```sh
git clone <this repo> ~/Documents/oneshot-solo && cd ~/Documents/oneshot-solo
npm install
npm run setup     # GITLAB_REPO_URL, the token, your clone, an optional test login
npm run doctor    # everything a run needs, ending with two short probe sessions
npm start         # then label a ticket `Loop`
```

| command | what it does |
|---|---|
| `npm start` | ticks every 60 s and dispatches one ticket at a time |
| `npm start -- --once` | one tick, waits for the run it dispatched, exits |
| `npm start -- --ticket <iid>` | runs exactly that ticket, resuming its journal when it stopped mid-run, then exits |
| `npm run doctor -- --no-probe` | doctor without the probe sessions (which spend a few turns on Haiku and one on the orchestrator's model) |
| `npm run verify` | `deps:verify`, `hooks:verify`, then `doctor` |

`npm start` refuses to boot, and says why, when: there is no `.env` (in a terminal it runs
`npm run setup` instead); this desk has no GitLab token; `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` or a `CLAUDE_CODE_USE_*` flag is set in the shell; superpowers is
missing or has no `skills/brainstorming/SKILL.md`; another conductor is alive
(`state/conductor.pid`); `GITLAB_REPO_URL` is unset, invalid, or contradicted by a legacy
selector line; `WORK_REPO` does not exist; or `WORK_REPO` or the seed is a clone of a
different project. `ONESHOT_SKIP_REPO_CHECK=1` turns the origin refusals into warnings and
says so on every boot.

## Starting a ticket from the dashboard

Instead of a command: `npm run dashboard`, type the ticket number into the box at the top of
<http://localhost:8787> and press **Run**. The dashboard queues it as `state/queue/<iid>.json`
and the worker runs it exactly as `npm start -- --ticket <iid>` would: no `Loop` label
needed, the blocked cooldown waived, a run that stopped mid-way resumed from its journal.

The queue has two bands, and the board lists it in the order the worker takes it:
operator requests (the board, the CLI) first, then the tickets the watcher queued for their
label, each band oldest first. A ticket asked for on the board while the watcher already
queued it moves to the operator band. The watcher takes a labelled entry out again when its
ticket stops qualifying (label off, `In Review`, assigned elsewhere), and never touches an
operator's entry. The worker waits while a run is live, while `state/PAUSE` exists, while
the subscription is parked, or while GitLab is unreachable; a run that is interrupted
(shutdown, quota) goes back to the head of its band and resumes. A number GitLab cannot read leaves the queue with a
`cannot read #<iid>` line in the conductor's log and no run.

The conductor has to be running for anything to happen. The page says whether it is
(`npm run status` prints the same as its first line, and the queue under it); when it is not,
**Start it** launches one in the background — `tsx src/index.ts`, detached, so it outlives the
dashboard, with its output in `state/conductor.log`. Stop it with
`kill $(cat state/conductor.pid)`, which winds the run up like Ctrl-C. The index lists the run
in flight first, marked `● running`. To drop a queued ticket, delete its file from
`state/queue/`. Only a POST from the dashboard's own page is accepted.

## Reading a run

- `npm run status` — one line per run, archived runs included: ticket, title, status,
  time, attempts, turns, agents (handoffs), orch% (the orchestrator's share of the run's
  tokens), tokens, MR. `--json` for a script.
- `npm run dashboard` — <http://localhost:8787> (loopback only; `ONESHOT_DASHBOARD_PORT`
  moves it; `ONESHOT_DASHBOARD_HOST=0.0.0.0` binds every interface, which refuses to start
  unless `ONESHOT_DASHBOARD_TOKEN` is set, and then every request needs Basic auth with the
  token as the password). Every page opens with the top bar `Jam · non-deterministic · one
  orchestrator · <host>:<port>`: this is Solo's dashboard, told apart from oneshot's (*Score*)
  by name and port. The index lists every run, with `Handoffs`, `Orch. share` and `Evals`
  (passed/graded, unresolved in amber) columns that are live for a run in flight. `/run/<iid>` shows each attempt's **Sessions** table (below),
  where context was compacted, and the whole transcript, agents attributed.
  `/artifacts/<iid>/<file>` serves the ticket file, the ledger, the design, the plan, the
  reproduction and verify notes and the screenshots.
- `npm run report -- <iid>` — the same page as one self-contained HTML file.

Every attempt's page has a **Sessions** table: the orchestrator, each handoff in order,
*other*, and a total. Each row has its model, start, time, turns, tool uses, the four token
counts (in, out, cache read, cache write), an estimated cost and a status; a handoff row
opens to the brief that went out, the report that came back and, when the stage's eval
failed, its findings. The **Eval** column is the stage's grade: `pass`, `repaired` (failed,
then passed on the repair), `unresolved` (failed twice) or `failed` (the repair is pending);
`—` for the orchestrator and an ungraded agent. Under the total, the last
attempt of a session shows **SDK total**: the SDK's own four counts for that attempt and
every attempt it resumed. The total is marked when the rows add up to something else. The
header adds the number of handoffs, the orchestrator's share of the run by weighted tokens,
guard denials, and `evals <passed>/<graded>` with the unresolved count when there is one
(`evals: unreadable` when the record file is malformed).

- A `~` before a count marks an estimate: that session's own transcript could not be read
  or was incomplete. A run whose stream recorded no transcript paths shows estimates
  throughout.
- *other* is the SDK's own total minus the rows above it: context compaction and the CLI's
  small helper calls. When the rows already hold more than the SDK's total it is shown as 0
  and marked, because it was floored, not measured.
- Cost is an estimate. It takes the SDK's own figure per model and splits it across the
  rows by weighted tokens; a subscription bills nothing per call.

On disk:

```
state/runs/<iid>/
  run.json                          status, branch, worktree, MR, why it stopped, every attempt
  transcripts/ticket-lap<n>.jsonl   every SDK frame as {ts, ...frame}, CLI stderr included
  artifacts/                        <iid>-ticket.md, <iid>-repro.md (Bug runs), <iid>-design.md,
                                    <iid>-plan.md, cases.json, <iid>-verify.md,
                                    <iid>-handoffs.md (the ledger), <iid>-result.json, screenshots
```

A ticket run again has its finished directory moved to `state/runs-archive/<iid>-<runId>/`,
where the dashboard still renders it. `run.json` sits outside every directory the session
may write, so nothing a session does can change the record of what it did.

## Config

`.env` (`npm run setup` writes it at mode 600; `.env.example` documents every key):

| key | |
|---|---|
| `GITLAB_REPO_URL` | **required.** The project. Derives the API root, `WORK_REPO` (`~/Documents/<name>`) and `WT_ROOT` (`~/Documents/<name>-wt`) |
| `GITLAB_TOKEN` | scope `api`. `npm run token:set` keeps it in `~/.config/oneshot/gitlab-token` instead, outside the repo |
| `WORK_REPO` | your clone, when not at the derived default |
| `ONESHOT_MODEL` | the orchestrator's model, default `claude-fable-5-1` |
| `ONESHOT_CLAUDE_BIN` | a Claude Code executable for the SDK to spawn instead of its bundled one (a host whose CPU cannot run the bundled binary keeps an older CLI). Unset = the bundled one |
| `ONESHOT_STAGE_MODEL` | the model of Solo's own six agents, default `opus`. The project's agents keep the model in their own files |
| `ONESHOT_MAX_TURNS` | the orchestrator's own turns, default 80; agents carry their own caps |
| `ONESHOT_TIMEOUT_MIN` / `ONESHOT_IDLE_MIN` | 240 / 15 — wall clock, and the silent-stream watchdog (0 disables it) |
| `ONESHOT_PORT` | the app's Django port, default 8000 |
| `ONESHOT_TEST_LOGIN` | `email:password` of the managed test account for browser checks |
| `ONESHOT_SEED_FROM` / `ONESHOT_SEED_LINKS` / `ONESHOT_SEED_COPIES` | the installed clone a worktree borrows from (default `WORK_REPO`), and overrides for `seed` below |
| `ONESHOT_SUPERPOWERS_PATH` | the plugin dir the two linked skills come from; default read from `~/.claude/plugins/installed_plugins.json` |
| `ONESHOT_GIT_AUTHOR_NAME` / `_EMAIL` | the session's commit identity, set in its environment |
| `ONESHOT_OPERATOR` / `ONESHOT_CLAIM_STALE_HOURS` / `ONESHOT_CLAIM_SETTLE_MS` | how the claim note names this desk (default the OS user); how old a claim with no stop note may be and still count (24 h); how long a fresh claim waits for a simultaneous claimant's note before it counts (15000) |
| `ONESHOT_DASHBOARD_PORT` / `ONESHOT_DASHBOARD_HOST` / `ONESHOT_DASHBOARD_TOKEN` | the dashboard's port (8787), bind address (default loopback) and the Basic-auth password it requires off loopback |
| `ONESHOT_PEER_STATE_DIRS` | `state/` dirs of other conductors on this machine; their `PAUSE-QUOTA` parks this desk too |
| `ONESHOT_PICKUP_LABEL` | a second label a ticket must also carry for this desk to work it (e.g. `Oneshot Solo` beside oneshot's `Oneshot`); a ticket without it is dropped silently. Doctor checks it exists. Unset = `Loop` alone |
| `ONESHOT_PICKUP_ANY_ASSIGNEE` | `1` takes a labelled ticket whoever it is assigned to (a server whose bot account is never the assignee); unset = only unassigned tickets or ones assigned to this desk's account |

Never set `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` or
`CLAUDE_CODE_USE_*` in the conductor's shell: the session runs on your subscription, the
session environment is an allowlist that strips them, and boot and doctor refuse them.

The app bring-up gets the same allowlisted environment as the session plus `app.cjs`'s own `.env` load; shell-only variables (for example `PG*`) do not reach Django — put them in `.env`.

`config/project.json` is everything about the project the URL does not say:

| field | |
|---|---|
| `labels` | `entry` (`Loop`), `exit` (`Merged`), `inReview` (`In Review`), `blocked` (`Needs Human`). Each must exist on the project; doctor checks |
| `preserveLabels` | never touched by a label swap |
| `branches` | `base` the MR targets, `protected` git-guard refuses to push to, `prefix` of run branches |
| `agents` | the project's own agents: `implement` (the agent per layer), `layers` (which paths belong to which layer) and `review` (each reviewer and the paths that bring it in). Only these and Solo's six can be dispatched |
| `bugReproduction` | bug-labelled tickets get a reproduction handoff first |
| `hookPack` | the project's guard pack under `hooks/packs/` |
| `seed` | `links` symlinked and `copies` copied from the seed into each worktree |

A run that finishes with an MR **hands off**: the entry label (and the pickup label) comes
off, `In Review` goes on, and the note reads `Oneshot Solo is done with this ticket: !N is
ready for review. Merging it is the team's call on GitLab.`, then the summary, the case
counts, assumptions, regressions and eval notes, and `Run \`r-…\`, … — complete.` Solo never
merges and never edits the MR: Draft or not, it is left as the session opened it. The run's
Django and webpack are stopped, and its worktree removed unless its branch has commits that
are not on GitLab. The label swap is tried three times; if it still fails, the ticket is
skipped by the watcher (so it cannot run again into a second MR) and the needs-action alert
says to fix the labels by hand.

The note lists, under **Look at this before merging**, whatever the readiness check found —
the conditions the old merge gate checked, now advice for the reviewer that decides
nothing (the ticket goes to `In Review` either way):

- the orchestrator finished (not blocked), `solo-mr` wrote its result file and it says what
  was left open, and there is an open MR on the run's branch;
- the MR post-check passed: it targets the base branch, its title has no conventional-commit
  prefix, its description carries `[closes <issue url>]`;
- `cases.json` could be read as written (below), at least one case passed and none failed;
- the ledger bears the run out: it records handoffs; a change that was committed was
  reviewed, by every reviewer the conductor named for the first round; each reviewer's last
  report is findings or its clean line, and any `[BLOCKER]` in it is listed in
  `openFindings`; the last commit was followed by a completed `solo-verify` handoff; and the
  last handoff is `solo-mr`;
- no review finding was left open, and every reported regression is listed in the MR
  description;
- the merge request's head is the worktree's HEAD, and no tracked file in the worktree has
  uncommitted changes, so what would merge is what was verified;
- GitLab does not report `conflict`, `broken_status`, `not_open` or `blocked_status`
  (waiting on approval, CI or a rebase click is the normal state of an MR under review).

A run whose orchestrator finished `blocked`, or that the machinery could not carry, goes to
`Needs Human` with a stop note instead.

`cases.json` is a top-level JSON array. Each case is an object with a string `id` and a
string `title`; `solo-verify` adds `verdict`, exactly one of `pass`, `fail`, `blocked`,
`skipped`, and `note`, a string. A verdict is read without regard to letter case; one that
is still none of the four words is reported and its case counted as `skipped`. A file that
is not such a list, an entry with no id or title, and an unreadable verdict each hold the
merge.

`seed.links` carries `staticfiles` for ERP on purpose: `local_settings.py` serves
`ManifestStaticFilesStorage` with `DEBUG=False`, so every `{% static %}` page fails until
`collectstatic` has run. It runs once in the seed and every worktree links the result,
like `venv` and `node_modules`.

## Evals

Every stage is graded by conductor code the moment its report comes back, against the
contract the agent was given, with no model and no network: reproduce (a verdict line, the
repro file, its evidence files on disk), design (every heading; the **Acceptance criteria**
numbered `AC-1`, `AC-2`, …), plan (`## Step <n>` headings matching the report, known layers,
files in the worktree or under their layer, every criterion on some step's `covers:` line, a
`migrations:` line), each implement step (a commit inside its layer, `step <n>:` subjects,
`lint:` and `tests:` lines, no unowned test failure), cases (a valid list, the count, unique
ids, no premature verdicts, every criterion covered), review (findings or the clean line,
paths in the diff), verify (known verdicts, no orphan ids, a note per verdict, screenshots on
disk, the counts line) and the MR (the result file, the `mr:` line, every reviewer's open
blocker listed). A failing grade reaches the orchestrator as `eval: failed — …` lines after
the `git:` lines; the stage is dispatched once more with them, and a second failure carries
on and goes to the MR under **Eval notes**, which never holds the merge. Every round is in
`state/runs/<iid>/evals.json`, beside `run.json`, and on the dashboard (above). The one retry
is shared with the retry rules that already exist: a dispatch is retried at most once for
any reason. See [docs/superpowers/specs/2026-11-20-solo-stage-evals-design.md](docs/superpowers/specs/2026-11-20-solo-stage-evals-design.md).

## Guardrails

The session and its agents hold Bash, the write tools and the MR tools for hours under
`bypassPermissions`, so seven core guards run on every tool call, in-process through the
SDK's `hooks` option and with nothing installed into `~/.claude`: `pause-check` (the
brake), `write-scope` (writes only in the worktree and the run's artifacts), `churn-guard`
(no whole-file rewrite of an existing file to change part of it; the run's own notes in
its artifacts directory are not judged), `git-guard` (push only the run's branch, never a
protected one, no force push, no `git stash`), `secret-guard` (no reading `.env`, its
backups or the token files), `mr-gate` (the MR title and `[closes …]` contract, this
project only, the run's branch into the base), and `handoff-guard` (the orchestrator can
dispatch only the roster, in a blocking call that carries only the agent, its description
and its brief; it is the one guard that denies when it cannot run). A project adds its own pack — ERP's lints
Python and JS, checks migrations and briefs the agents that need them on known traps.
The issue, label, merge and branch-admin GitLab tools are denied to the session outright; merging is conductor code.

[docs/HOOKS.md](docs/HOOKS.md) is the full account: which guard does what, how a pack is
declared, and how to add one. `npm run hooks:verify` runs the offline allow/deny suite.

## Stopping and resuming

- **`touch state/PAUSE`** stops claiming. In a run already in flight, `pause-check` denies
  every tool with side effects, in the agents as everywhere, while reads still work. The
  agent that was working reports that it could not go on; the orchestrator dispatches it
  once more and, with the pause still on, finishes `blocked`, so the ticket lands on
  `Needs Human` with that line as the reason. `rm state/PAUSE` lets the conductor claim
  again; it does not restart that run. Swap `Needs Human` back for `Loop` and the ticket
  is run again from scratch. The conductor writes `state/PAUSE` itself, with the reason,
  when the API refuses a session for a reason that is the machine's or the account's (an
  outdated Claude Code, a refused login, billing), or after two tickets in a row were
  blocked by an API error: every ticket would fail the same way. Fix the machine, then
  `rm state/PAUSE`; the ticket that was running is back at the head of the queue. `PAUSE-QUOTA` (a
  subscription usage limit; clears itself) and `PAUSE-NETWORK` (GitLab unreachable) are
  the conductor's own. With `ONESHOT_PEER_STATE_DIRS` set, another conductor's
  `PAUSE-QUOTA` in one of those directories parks this desk too, read-only: one
  subscription is one wall.
- **Claims across conductors.** A fresh claim posts `Oneshot claimed this ticket — run \`r-…\`
  (<operator>)` on the ticket, the phrase oneshot's own conductors read, and before claiming Solo
  reads the ticket's notes for another conductor's live claim (oldest live claim owns the
  ticket; a claim is live until a stop or finish note names its run, or for
  `ONESHOT_CLAIM_STALE_HOURS`, default 24). Such a ticket is skipped with the run named; a
  ticket whose notes cannot be read is held, not taken. `ONESHOT_OPERATOR` names this desk in
  the note (default: the OS user).
- **Ctrl-C once** stops claiming, withdraws the session — it ends `aborted`, which is
  resumable, and its ticket goes back to the head of the queue — and waits for the run to
  wind up. **Ctrl-C again** exits at once; the
  journal is left `running` under a dead pid, which the next boot resumes.
- **`npm start -- --ticket <iid>`** resumes a run that stopped mid-way: same run id,
  worktree and branch, and the same Claude conversation where a session id was recorded.
- **`Needs Human`** means the run stopped; the ticket note says why ("Oneshot stopped:
  **…**"). Fix the cause, then swap `Needs Human` back for `Loop` (the new run starts from
  scratch), or run
  `npm start -- --ticket <iid>`. The scan does not re-claim a blocked ticket within 30
  minutes of stopping; `--ticket` is the operator's say-so and bypasses that wait.
- **Sending a ticket back.** Swapping `Needs Human` or `In Review` for `Loop` starts a new
  run **from scratch**: a fresh branch cut from the base branch (stamped with the run id
  whenever an earlier run or a branch of the same name exists), empty artifacts, no digest
  of the earlier run. The earlier run's branch and MR are left as they are. Whatever the
  ticket's description or comments say about them is background the agents may read, never
  work they continue. Only the same run, interrupted, resumes where it was.
- **`npm run reap`** removes worktrees whose MR merged (`--all-done` also takes runs
  whose MR is still open; `--dry-run` only lists). A handed-off run already removed its
  own; a blocked run keeps its worktree until then, or until its ticket runs again.

## What it is not

Not in v1: Slack, the oneshot board, Langfuse/OTel, the Ready-For-Automation mode, human
review gates and the `Review` / `Design` / `TestCase Review` labels, the MR-feedback loop,
the design phase and design tokens, demo recording, memory and recall, cross-machine
claims, the port pool and the app warm pool, a fleet of conductors, promotions past `dev`,
the `DRY_RUN` shadow home, and run retention or archive sweeps.

## Lineage

Forked from [oneshot](https://github.com/HassamAzam/oneshot) at `49899db` (oneshot `main`,
2026-10-13), history kept; `upstream` is oneshot. The design, and why each thing was cut,
is in [docs/superpowers/specs/2026-10-13-oneshot-solo-design.md](docs/superpowers/specs/2026-10-13-oneshot-solo-design.md).

| oneshot | Solo |
|---|---|
| 17 phases in `config/phases.json`, each a fresh session with its own schema | one orchestrator session that only hands work to agents, one structured result |
| `recall → research → design → plan → implement → testcases ∥ review → verify → ui-evidence ∥ mr → merge` | `reproduce → design → plan → implement → cases → review → verify → MR` as handoffs from the orchestrator; `merge` is conductor code |
| SQLite (`runs`, `phase_runs`, `quota_usage`, `events`, `conductors`, `port_leases`, `promotion_lock`) | none: the per-run `run.json` journal plus a pid is the whole state |
| cross-machine claim notes, settle windows, fleet heartbeats | one desk, one ticket at a time, a pid file |
| Slack cards, oneshot-board collector, Langfuse/OTel export | nothing leaves the machine |
| 17 hooks | 7 core guards + an optional per-project pack of 7 |
| human review gates (`Review`, `Design`, `TestCase Review`), the MR-feedback loop, Ready-For-Automation mode | gone |
| `report.html` written at finish (9 MB per run) | rendered on demand by the dashboard |

Removed wholesale: `src/conductor/`, `src/phases/`, `src/automation/`, `src/mrfeedback/`,
the SQLite, Slack, OTel/Langfuse, promotion, claims, fleet and memory modules,
`config/{phases,models,budgets,slack,otel,reviewers,risk-modules,mr-feedback}.json`,
`scripts/board/`, the Langfuse compose file, `pm-loop/`, `evals/` and `docs/gates`.
The reasons in one line each: phases cost a fresh context and a handoff file per step that
one orchestrator carrying the run does not need; SQLite only ever held what `run.json` holds for one
desk; the claims and fleet machinery solved concurrency Solo does not have; and the
operator asked for nothing to leave the machine.
