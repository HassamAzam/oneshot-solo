# Oneshot Solo — a watcher that queues, a worker that hands off at the open MR

Date: 2026-11-24. Status: draft for the operator's approval. Extends
[2026-11-10-solo-fable-orchestrator-design.md](./2026-11-10-solo-fable-orchestrator-design.md)
(the orchestrator session, the handoffs, the ledger) and the Drive folder added in `a7d099a`.
Changes nothing about the agents, the roster, the hooks or the stage evals.

## 1. Intent

The operator's words, 2026-11-24: "The Solo conductor should have two paths. One is the
deterministic code that is running: it waits for the tickets and adds tickets to its queue.
The other part is the Oneshot Solo ticket: it takes the ticket, just does it, and takes it to
the Merge state. I want to post artifacts and evals results on those files on Google Drive
too, per the ticket." Earlier the same day: one ticket at a time.

Settled in conversation the same day:

- **"The Merge state" is the open MR, handed to the team.** Solo never merges. It stops when
  its MR is open: entry label off, `In Review` on, a note naming the MR. Merging is the team's
  call on GitLab. (This replaces the 2026-11-11 `merge.mode: "auto"` behaviour.)
- **Solo leaves its own MR's Draft state alone.** Whatever the session opened — Draft or not —
  is what the reviewer gets.
- **Earlier work is ignored; every run starts from scratch.** A ticket that comes back after
  an earlier run (blocked, or handed off and re-labelled) gets a fresh branch from base and
  empty artifacts. An MR, branch or other context the ticket's description or comments
  mention is background the agents may read, never work they continue.
- **Approach A** (§4): one process, two loops.

Why (as far as it was said, plus the context it was said in): Solo runs unattended on a
shared server beside Oneshot, and the board should show truthfully what is waiting. Today a
labelled ticket that arrives while a run is live is skipped every tick and appears nowhere;
the operator wants a visible queue fed by plain code and a worker that does one ticket at a
time, and a Drive folder per ticket that holds everything the run produced so people can
browse it without the server.

## 2. Goals, non-goals, anti-goals

Goals:

1. **Watcher**: deterministic code, every tick, puts every eligible labelled ticket into
   `state/queue/` (deduped), and takes an entry out again when its ticket stops being
   eligible. It never runs a ticket.
2. **Worker**: takes the queue's head, runs it to its end, then takes the next. One ticket at
   a time by construction.
3. **Hand-off at the open MR**: a finished run leaves the MR open, the ticket `In Review`, a
   complete note naming the MR, syncs Drive once, and frees its port, its Django, its
   webpack and its worktree. Nothing more is asked of the AI on that ticket.
4. **Fresh start**: no comeback carries an earlier run's branch, artifacts, eval rounds or
   digest into a new run.
5. **Drive**: every file the run leaves in its artifacts dir, every eval round, and the run
   report reach the ticket's folder when the run ends.
6. **API errors**: a non-retryable API error ends the attempt at once instead of burning the
   turn cap (observed 11-24: `400 claude_code_version_too_old` on every turn, 80 turns in
   23 s).

Non-goals:

- Merging, waiting for a merge, or watching the MR after the hand-off.
- Two services or a process per ticket (approaches B and C, §4).
- Changing the agents, prompts beyond the one fresh-start rule, the stage graders, or the
  Drive folder's existing files and names.
- Deploying. Solo cannot run on the UAT server until the CPU is fixed; this is code and
  tests on `fable-lead`.

Anti-goals (would make this a failure even if it works):

- Solo merging anything, or editing an MR's Draft state.
- Two tickets running at once, or a ticket running twice.
- A run continuing on an earlier run's branch or commits.
- The watcher dropping a ticket silently: a labelled ticket that is not queued must say why
  in the tick log, as the scan's skip lines do today.
- A dashboard-queued ticket lost from the queue because a run was interrupted.
- Drive failing a run: Drive stays best-effort, never throws (as today).

## 3. Constraints

- Build on `fable-lead` at `18f16ee`; commit as we go; never push.
- `npm test` is 580/580 at the start and stays green; new behaviour comes with tests
  (`node:test` via `tsx --test`, the existing style: pure functions plus injected deps).
- Never print secrets: env files, tokens, `/etc/oneshot/gdrive-user.json`.
- Solo shares the "Oneshot tickets" Drive root, the ticket index sheet and GitLab with
  Oneshot: keys, index columns and claim-note markers stay compatible
  (`src/lib/claims.ts` `STOP_RE` recognises `— complete` and `<!-- oneshot:(stop|merged|note):`).

## 4. Approaches

- **A. One process, two loops (chosen).** `npm start` runs a watcher loop and a worker loop in
  the one conductor process. One pid file, one systemd unit, today's signal handling and
  drain. Cost: a worker that wedges the process stops the watcher too.
- **B. Two services** (`oneshot-solo-watcher`, `oneshot-solo-worker`) sharing only
  `state/queue/` and the journals. The watcher could run on the server before the CPU fix.
  Cost: two units, two pid files, two things for doctor and the board to report.
- **C. Watcher spawns a worker process per ticket** (`--ticket N`) and waits for it. Nothing
  leaks between sessions. Cost: the most new code (signal relay, drain, child lifecycle).

The operator picked A. The watcher and worker are separate modules, so B later is a second
entry point and a unit, not a rewrite.

## 5. Design

### 5.1 The queue (`src/lib/queue.ts`)

One directory, one file per ticket, as today. `QueueEntry.by` gains `'label'`.

- **Order**: operator requests (`dashboard`, `cli`) first, oldest first; then `label` entries,
  oldest first. *(My call: an operator who names a ticket on the board wants it next, which
  is what the board does today; a queue of labelled tickets can be hours long.)* `queued()`
  returns this order and the board's queue list shows it as is.
- **force**: operator entries run with `force` (bypass the blocked cooldown), as today;
  `label` entries never do.
- **Re-queue**: `requeue(entry)` puts an entry back with its original `requestedAt`, so it
  returns to the head of its band. Used by the worker for an interrupted run (§5.3).
- **Upgrade**: enqueuing a ticket that is already queued keeps the existing entry, except
  that an operator request for a ticket queued by `label` upgrades it to the operator's
  source (and so to the operator band). *(My call.)*

### 5.2 The watcher (`src/conductor/watcher.ts`, new)

Every tick (`TICK_MS`, backed off while GitLab is unreachable — today's `tickDelayMs`):

1. Disk alert, reachability probe, identity recheck (today's tick head).
2. `scan()` as today: `triage` + `withoutForeign`. The scan's skip lines are logged as today.
3. A ticket inside the blocked cooldown (`decideClaim` would refuse it) is a skip line
   (`blocked N min ago — queued in M min`), not an entry. The worker would only refuse it and
   drop it, and the watcher re-add it, every tick.
4. Every remaining candidate not already queued is enqueued `by: 'label'` (scan order:
   GitLab's `updated_at asc`).
5. **Reconcile**: when the scan answered (not `held`), every `label` entry whose ticket is not
   a candidate any more — label removed, now `In Review`/`Needs Human`/`Merged`, assigned to
   someone else, claimed by another conductor — is removed, with a log line naming why
   (the triage verdict when there is one, else "no longer carries the entry label").
   Operator entries are never removed by the watcher. A held scan (network, GitLab error)
   changes nothing.
6. Wake the worker when something was enqueued.

The watcher is **not** stopped by `state/PAUSE` or a quota park: those stop claiming, and
queueing is not claiming, so the board stays true while paused. It is stopped by shutdown.

The ticket the worker is running is never in the queue (it was taken off), and the scan
already skips it (`isClaimed` → "run already in flight"), so the watcher cannot re-add it.

### 5.3 The worker (`src/conductor/worker.ts`, new)

A loop, awaited end to end:

```
while not stopping:
  if PAUSE, quota park, or GitLab unreachable: log once per change, nap a tick, continue
  entry = takeNext()          // head of the queue; null if empty or a run is live elsewhere
  if none: nap until the watcher wakes it or a tick passes; continue
  if entry.by == 'label' and the ticket is no longer eligible (re-read, triage on the one
     issue): drop it with a log line; continue
  status = await runTicket(entry.iid, { signal, force: entry.by != 'label' })
  if status == 'aborted' and the run was claimed (not refused): requeue(entry)
```

- `takeNext()` keeps today's guard that no journal is live under another pid (a
  `--ticket` run in another terminal), and drops nothing while that holds.
- **Interrupted run**: a run that ends `aborted` (shutdown, quota park, §5.6 machine error) is
  put back at the head of its band, so a dashboard request survives a restart and the
  resume (§5.4) picks it up. A run that was *refused* (claimed elsewhere, cooldown) is not
  re-queued; a labelled one comes back through the watcher if it is still eligible.
- `npm start -- --once`: one watcher tick, then one worker take, awaited. `--ticket <iid>`:
  unchanged — runs exactly that ticket, no watcher, no queue.
- `src/index.ts` keeps boot checks, banner, pid file, signals and drain; it starts both loops
  and waits for both on shutdown. The banner's `merge auto` becomes `hands off at the open MR`.

### 5.4 Fresh start (`src/ticket/run.ts`, `handoffs.ts`, `prompt.ts`)

- **Removed**: `isComeback`, `carryForward`, `recordComeback`, `carryEvals`, `earlierOf`,
  `earlierRunOf`, the `EarlierRun` digest mark, and the prompt's "A ticket that comes back"
  rule (`src/ticket/prompt.ts:838`). The journal fields `continues`, `earlier`,
  `earlierEntries` stay readable (old runs on disk, the report) but are never written.
- **Kept**: resuming the *same* run — journal `aborted`, or `claimed`/`running` under a dead
  pid — keeps its run id, branch, worktree and attempts, and its digest of this run's own
  handoffs. That is an unfinished run, not earlier work. *(My call; the operator may want
  these restarted from scratch too.)*
- **Every fresh claim** archives the earlier run dir (as today), reaps the earlier run's
  worktree if it still exists (its branch is kept, locally and on GitLab), and leases a new
  worktree on a **new branch name** cut from base: `<titled branch>-<run stamp>` whenever an
  earlier journal exists or a branch of the titled name exists locally or on the remote;
  the plain titled name otherwise. The earlier MR is left untouched.
- **Prompt**: one rule added to the orchestrator and to every agent's brief preamble: the
  ticket may mention an MR, a branch or earlier work; read it as context; never check it out,
  push to it, comment on it or edit it; this run's branch was cut fresh from base.

### 5.5 The hand-off (`src/ticket/finish.ts`, `merge.ts`)

For a `done` outcome (the session finished and an MR exists):

1. Record `mrIid`, `mrUrl` (as today).
2. **Readiness check**: the merge gate's conditions, evaluated and reported, never acted on:
   the outcome's problems, failed cases, no passing case, open review findings, regressions
   not listed in the MR, GitLab's `detailed_merge_status`. The Draft problem is **not** a
   finding (the operator leaves Draft to the reviewer), and neither is GitLab's
   `draft_status`. No `updateMergeRequest`, no `acceptMergeRequest`, no rebase.
3. **Labels**: remove the entry label, the pickup label when one is set, and `Needs Human`;
   add `In Review`. Never `Merged`. `preserveLabels` untouched (atomic add/remove, as today).
4. **Note**:
   ```
   Oneshot Solo is done with this ticket: !N is ready for review. Merging it is the team's
   call on GitLab.

   <summary>

   cases: 5 pass, 0 fail, 0 blocked, 0 skipped

   Look at this before merging:            ← only when the readiness check found something
   - 1 case(s) failed: C3

   Assumptions: … / Regressions (not caused by this change): … / Eval notes: …

   Run `r-…`, 2 h 14 min — complete.
   <!-- oneshot:note:r-… -->
   ```
   A finding does not change the label: the MR exists and a reviewer is the right person to
   judge it. *(My call; offered as a choice, not answered.)*
5. Journal: `status: 'done'`, `handedOff: true`, `merged: false`, `handoffFindings: [...]`.
6. Needs-action alert `handoff`: `!N is open for review` (+ the findings line when any).
7. **The worktree is freed** (after the app is stopped, §5.6): the branch is on GitLab under
   the MR and no later run reuses it (§5.4), so nothing is lost. The local branch is kept.
   A worktree whose branch has commits not on GitLab (`git rev-list --count HEAD --not
   --remotes=origin` > 0) is not removed; the log says so, and the next fresh claim's reap
   (§5.4) tries again. Uncommitted changes are not a reason to keep it: the harness itself
   rewrites two tracked config files with the leased ports, so every worktree is dirty, and
   the session commits its work. After this the conductor watches nothing on
   the ticket. (Settled with the operator, relayed 2026-11-24: "merge state is it is for
   human to merge and no intervention from ai is needed anymore".)

A `blocked` run keeps its worktree for whoever looks at the block; the next fresh claim reaps
it (§5.4).

**A failed label swap must not re-run the ticket.** Under fresh start, a handed-off ticket that
still carries the entry label looks eligible, and a new run would open a second MR. So the
swap is retried (3 tries, a few seconds apart); if it still fails, the journal records
`handoffLabels: 'failed'`, the needs-action alert says "fix the labels on !N's ticket by
hand", and `triage` skips any ticket whose journal is `done`, `handedOff` and
`handoffLabels: 'failed'` ("hand-off label swap failed — fix labels on GitLab"). A person
fixing the labels takes the entry label off, which ends it. A person who deliberately
re-labels a ticket whose swap *succeeded* gets a fresh run, as designed. No label-event
history is read. *(My call.)*

Retired: `mergeNow`, `undraft`, `mergeMode()`, `ONESHOT_MERGE`, `merge.mode` in
`config/project.json`, and their doctor/README/env-example mentions. Boot logs a warning when
`ONESHOT_MERGE` is still set ("ignored: Solo never merges"). `blocked`/`infra`/`aborted`
endings are unchanged.

### 5.6 The run's app is stopped on every ending (`finish.ts`, `worktrees.ts`)

Today `reapPortServer(port)` kills only what listens on the Django port; webpack on
`port + 1000` (the harness convention, `scripts/app.cjs:198`) outlives the run. On every
terminal status: `node scripts/app.cjs down --worktree <worktree>` (kills both process groups
and clears the registry entry), then `reapPortServer(port)` and `reapPortServer(port + 1000)`
as a backstop for anything `down` did not find. Best-effort; never throws.

### 5.7 Non-retryable API errors (`src/ticket/session.ts`, `run.ts`)

The SDK tags an assistant frame's `error` (`SDKAssistantMessageError`). Today only
`rate_limit` (and limit-shaped text) stops the stream. Add:

- **Machine-level** — `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`,
  `verification_required`, `billing_error`, `model_not_found`, `cloud_credential_error`, and
  `invalid_request` whose text names the Claude Code version: the problem is the machine or
  account, and every ticket would hit it. Stop the stream at once; the attempt ends
  `aborted` (resumable, no label, no note); the worker writes `state/PAUSE` with the reason
  and fires the needs-action alert; the ticket is re-queued at the head. A person fixes the
  machine and removes PAUSE. *(My call.)*
- **Ticket-level** — any other `invalid_request` **on the orchestrator's own frames** (no
  `parent_tool_use_id`, no `agent_id`): stop at once, no infra retry; the run ends `blocked`
  with the API's message in the stop note. The same tag inside an agent's frames is left to
  that agent and the orchestrator's retry rule, as today: one oversized screenshot in verify
  must not block the ticket. *(My call.)*
- The machine-level list applies to **every** frame, agent or orchestrator: it is the same
  account and the same CLI.
- **What the 11-24 frame really was** (the 2.0.77 CLI's session log for #8901, relayed by the
  hand-off session): an assistant frame with `error: "unknown"` — **not** `invalid_request` —
  `isApiErrorMessage: true`, `model: "<synthetic>"`, zero usage, and one text block:
  `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude
  Code 2.0.77 does not support this model; version 2.1.251 or newer is required. …",
  "details":{"error_code":"claude_code_version_too_old"}},"request_id":"req_…"}`. The 80
  turns were not retries: after each such frame the SDK's structured-output Stop hook
  re-prompted ("You MUST call the StructuredOutput tool…"), 79 times, until
  `error_max_turns`.
- **Matcher**: an assistant frame is an API error when it carries any `error` tag, or its
  model is `<synthetic>`, **and** its text begins `API Error: <status> `. The JSON after the
  status is parsed (best effort) for `error.type` and `details.error_code`. The tag alone
  decides nothing — `unknown` is what the real one carried. Machine-level when: the tag is
  in the machine list; or `error_code` is `claude_code_version_too_old`; or the text names
  the Claude Code version (`/claude code \S+ does not support|version \S+ or newer is required|claude[_ ]code[_ ]version/i`);
  or `error.type` is `authentication_error`, `permission_error` or `billing_error`.
  Ticket-level when the status is 400 with `invalid_request_error` and none of those hold.
  429/`rate_limit_error` keeps today's park; 500/529 (`api_error`, `overloaded_error`) are
  left to the CLI as today.
- **Stop before the re-prompt**: `foldFrame` returns `stop` on the first matching frame and
  the stream is aborted there, so the Stop hook's re-prompt is never answered. The test
  fixture is the 11-24 frame above, in the SDK stream's shape (`SDKAssistantMessage` with
  `error`), checked against `sdk.d.ts`.
- **Safety net**: when two tickets in a row end `blocked` with an API-error stop, the worker
  writes `state/PAUSE` and alerts, as for a machine-level error — so an error the matcher
  misses can block at most two tickets, not the whole queue. *(My call.)*
- `overloaded`, `server_error`, `max_output_tokens`, `unknown` (non-limit text): unchanged —
  the CLI recovers from these itself.

### 5.8 Drive (`src/lib/drivepack.ts`, `drivesync.ts`)

When: once, when the run ends `done` (the hand-off) or `blocked` — `ended()` in `run.ts`, as
today. `npm run drive:sync <iid>` by hand. An aborted run syncs when it later ends.

Added to the folder (existing entries, keys and names unchanged):

- ~~`11 Run report.html`~~ — **not uploaded** (changed while building, 2026-11-25): the run
  report carries the session transcripts, and `docs/GDRIVE.md` has kept it and the
  transcripts off the shared folder since `a7d099a` for that reason. Put back on the
  operator's word (commit `f04cce8` had it).
- **`Files/`** subfolder (key `file:<relative path>`): every other file under the artifacts
  dir, recursively, that no numbered entry already covers — e.g. `test-data.json`,
  `timing-before.txt`. Uploaded as-is with a media type from its extension. Skipped:
  dotfiles, and files over 100 MB (named in the README's contents list as skipped, with
  their size). *(Cap is my call.)*
- **`09 Stage evals (raw).json`** (key `evals-raw`): `evals.json` as written, beside the
  rendered `09 Stage evals`.
- **A fresh re-run of a ticket** writes into the same folder: entries with the same key are
  replaced in place (Drive keeps the earlier content as revisions), and files only an earlier
  run produced (an old screenshot, an old `Files/` entry) are **left where they are** — the
  operator's choice, 2026-11-24. Sync never deletes or moves anything.
- **README** says the run was handed off ("!N handed over for review — merging is the team's
  call") and lists the readiness findings when there were any. The index row's status for a
  handed-off run is `in review`.

## 6. Left to the builder

- Module boundaries inside `src/conductor/` and how the worker is woken (a shared promise or
  an event emitter); how `--once` composes the two.
- Exact log wording, the `requeue` API shape, and whether reconcile reuses `triage`'s verdicts
  or re-derives them.
- How the board's queue list labels the source (`label` vs `dashboard`) — it already shows
  `queued()`.
- Test fixtures: drive the watcher with `triage` inputs and a temp `state/`, the worker with
  an injected `runTicket`, finish with injected GitLab deps (the existing patterns).

## 7. Calls made without the operator (check these)

1. Operator-queued tickets go ahead of labelled ones.
2. A resumed (interrupted, same-run) ticket keeps its branch and work.
3. A readiness finding still ends `In Review`, with "Look at this before merging" in the note.
4. Machine-level API errors pause the worker (`state/PAUSE`) and keep the ticket queued;
   two tickets in a row blocked by an API error pause it too.
5. `Files/` cap at 100 MB. (The run report is not uploaded — see §5.8.)
6. A ticket-level `invalid_request` stops the run only when it is the orchestrator's own;
   inside an agent it is left to the retry rule.
7. A hand-off label swap is retried, and a ticket whose swap failed is skipped, not re-run.
