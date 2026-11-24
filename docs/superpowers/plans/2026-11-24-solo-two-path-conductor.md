# Solo two-path conductor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split Solo's conductor into a watcher that queues every eligible labelled ticket and a worker that runs one ticket at a time to a hand-off at the open MR, with a fresh start per run, a stop on non-retryable API errors, and every artifact and eval on the ticket's Drive folder.

**Architecture:** One process, two loops (`src/conductor/watcher.ts`, `src/conductor/worker.ts`) sharing `state/queue/` (`src/lib/queue.ts`). The per-ticket path (`src/ticket/run.ts` → `session.ts` → `finish.ts`) keeps its shape; `finish` hands off instead of merging, `run.ts` loses the comeback path, `session.ts` stops on API errors. Drive changes are confined to `drivepack.ts` (pure mapping) and `drivesync.ts` (upload).

**Tech Stack:** TypeScript (ESM, `tsx`), Node ≥ 20, `node:test` + `node:assert/strict`, `@anthropic-ai/claude-agent-sdk` 0.3.296.

**Spec:** `docs/superpowers/specs/2026-11-24-solo-two-path-conductor-design.md` (read it; §-numbers below refer to it).

## Global Constraints

- Branch `claude/solo-two-path-conductor-fa9eb7` on top of `fable-lead` `18f16ee`. Commit after every task. Never push.
- `npm test` green after every task; `npm run check` (tsc + `node --check` on hooks) clean at the end.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Tests that touch `state/` import `../lib/test-scratch-home.js` (or `./test-scratch-home.js`) **first**, then `test-project-env.js`; GitLab, git, Drive and processes are injected through `deps`, never real.
- Solo never merges and never edits an MR's Draft state. No code path may call `acceptMergeRequest`, `rebaseMergeRequest` or `updateMergeRequest` after this change.
- Never print or read secrets (`.env`, `/etc/oneshot-solo/*.env`, tokens, `/etc/oneshot/gdrive-user.json`).
- Claim-note markers stay `<!-- oneshot:(claim|stop|note):<runId> -->`; the hand-off note contains `— complete` (`src/lib/claims.ts` `STOP_RE`).
- Drive keys already in use (`readme`, `ticket`, `repro`, `design`, `plan`, `testcases`, `verify`, `result`, `handoffs`, `evals`, `demo-pdf`, `shot:<file>`) and their names are unchanged.

## Review Focus

1. **GitLab unreachable or a GitLab error while tickets are queued** — the watcher must change nothing (no entry dropped). Test in Task 3: `a held scan removes nothing`.
2. **The conductor is restarted mid-run (SIGTERM, the 00:50 window stop)** — the ticket goes back to the head of the queue and resumes on its own branch, not from scratch. Tests in Task 8 (`an aborted run is re-queued at the head`) and Task 4 (`leaseFor: a resume re-attaches the recorded branch and worktree`).
3. **An operator asks on the board for a ticket the watcher already queued** — it moves to the operator band, once, and is not duplicated. Test in Task 1: `an operator request upgrades a label entry`.
4. **The hand-off label swap fails** — the ticket must not run again and open a second MR. Tests in Task 2 (`triage skips a ticket whose hand-off labels failed`) and Task 5 (`the swap is retried 3 times and recorded failed`).
5. **A huge or odd file in artifacts/, or a report that will not render** — the Drive pass skips it, says so in the README, and carries on. Tests in Task 10: `a file over 100 MB is listed as skipped, not uploaded` and `a report that throws leaves no report entry`.

---

### Task 0: A hermetic baseline

The baseline is 579/580: `src/lib/gitlab.test.ts` "issuesWithEntryLabel follows the pages…" passes only where a real GitLab token resolves (a checkout with `.env`).

**Files:**
- Modify: `src/lib/gitlab.test.ts:1-4`

- [ ] **Step 1:** Run `npx tsx --test src/lib/gitlab.test.ts` — expect `# fail 1`.
- [ ] **Step 2:** After the `test-project-env.js` import, set `process.env.ONESHOT_GITLAB_TOKEN = 'test-token';` (before `./gitlab.js` is imported — move the import below, or use a dynamic import inside the test).
- [ ] **Step 3:** Run `npm test` — expect `# pass 580`, `# fail 0`.
- [ ] **Step 4:** Commit `test(gitlab): the paging test sets its own token, so it passes in a checkout without .env`.

---

### Task 1: Queue bands, the `label` source, requeue

**Files:**
- Modify: `src/lib/queue.ts`
- Test: `src/lib/queue.test.ts`

**Interfaces:**
- Produces:
  - `QueueEntry = { iid: number; requestedAt: number; by: 'dashboard' | 'cli' | 'label' }`
  - `isOperator(e: QueueEntry): boolean` — `by !== 'label'`
  - `queued(): QueueEntry[]` — operator band first, then label band; each by `requestedAt` ascending
  - `enqueue(iid: number, by: QueueEntry['by'] = 'cli'): QueueEntry` — idempotent; an operator `by` on an existing `label` entry rewrites it as the operator's with `requestedAt` = max(now, last + 1); a `label` call never downgrades
  - `requeue(e: QueueEntry): void` — writes `e` back unchanged (atomic tmp + rename)
  - `takeNext(): QueueEntry | null` — null when any run journal is live (`allRuns().some(r => r.live)`), else `dequeue()` of the head of `queued()`
  - `takeQueued` is removed (its only caller, `src/index.ts`, is rewritten in Task 9).

- [ ] **Step 1: Failing tests** (keep the existing ones; replace the `takeQueued` test with `takeNext`):
  - `operator entries come before label entries, each oldest first`: `enqueue(10,'label'); enqueue(11,'label'); enqueue(12,'dashboard'); enqueue(13,'cli')` → `queued().map(q=>q.iid)` deep-equals `[12, 13, 10, 11]`.
  - `an operator request upgrades a label entry`: `enqueue(20,'label'); enqueue(21,'dashboard'); const up = enqueue(20,'dashboard')` → `up.by === 'dashboard'`, `queued().map(q=>q.iid)` is `[21, 20]`, and `readdirSync(QUEUE_DIR).filter(f=>f==='20.json').length === 1`; then `enqueue(20,'label').by === 'dashboard'` (never downgraded).
  - `requeue puts an entry back at the head of its band`: `enqueue(30,'label'); enqueue(31,'label'); const e = takeNext()!; requeue(e)` → `queued()[0].iid === 30`.
  - `a label entry file is read back`: write `{iid:40,requestedAt:5,by:'label'}` to `40.json` → `queued()` contains it with `by: 'label'`.
  - `takeNext leaves the queue alone while a run is live` (the existing live-journal fixture, `takeNext()` in place of `takeQueued()`).
- [ ] **Step 2:** `npx tsx --test src/lib/queue.test.ts` — expect the new tests to FAIL.
- [ ] **Step 3:** Implement. `read()` accepts `by === 'label'`.
- [ ] **Step 4:** Run the file — PASS. Run `npx tsx --test scripts/serve.test.ts scripts/board-feed.test.ts` — PASS (they call `enqueue(iid,'dashboard')` and `queued()`).
- [ ] **Step 5:** Commit `feat(queue): operator and label bands, requeue, takeNext`.

---

### Task 2: Triage verdicts the watcher can act on

**Files:**
- Modify: `src/ticket/scan.ts`
- Test: `src/ticket/scan.test.ts`

**Interfaces:**
- Consumes: `decideClaim(existing: RunJournal | null, opts?): 'fresh'|'resume'|'refuse'` and `CLAIM_COOLDOWN_MS` from `src/ticket/run.ts`; `RunJournal.handedOff`, `RunJournal.handoffLabels` (added to `src/lib/journal.ts` in this task: `handedOff?: boolean; handoffLabels?: 'ok' | 'failed'; handoffFindings?: string[]; stoppedBy?: 'api-error'`).
- Produces: `WatchResult.skipped: Array<{ iid: number; why: string; hold?: true }>`. `hold: true` marks "cannot tell yet" — the identity-unknown skip in `triage` and the `claims unreadable` skip in `withoutForeign`. Two new skip lines in `triage`, checked after `isClaimed`:
  - journal `status === 'done' && handedOff && handoffLabels === 'failed'` → `hand-off label swap failed — fix the labels on GitLab`
  - `decideClaim(readJournal(iid)) === 'refuse'` with status `blocked` → `blocked <n> min ago — queued in <m> min` (same arithmetic as `refusal()` in run.ts)

- [ ] **Step 1: Failing tests** (fixtures: write journals under the scratch `RUNS`, as `run.test.ts` does):
  - `triage skips a ticket whose hand-off labels failed`: journal `{status:'done', handedOff:true, handoffLabels:'failed'}` for a labelled issue → not in `candidates`; `skipped[0].why` matches `/hand-off label swap failed/`.
  - `triage queues a handed-off ticket whose swap succeeded and was re-labelled`: same with `handoffLabels:'ok'` → in `candidates`.
  - `triage holds a fresh block back for the cooldown`: journal `{status:'blocked', stoppedAt: Date.now() - 5*60_000}` → skipped, why matches `/^blocked 5 min ago — queued in 25 min$/`.
  - `the cannot-tell skips carry hold`: an assigned issue with `me = ''` → `skipped[0].hold === true`; `withoutForeign` with a lookup returning `{claim:null, unknown:true}` → that skip has `hold: true`; a foreign claim skip has no `hold`.
- [ ] **Step 2:** `npx tsx --test src/ticket/scan.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file — PASS.
- [ ] **Step 5:** Commit `feat(scan): hand-off-label and cooldown skips; cannot-tell skips are marked hold`.

---

### Task 3: The watcher

**Files:**
- Create: `src/conductor/watcher.ts`
- Test: `src/conductor/watcher.test.ts`
- Modify: `package.json` `test` script — add `src/conductor/*.test.ts`

**Interfaces:**
- Consumes: Task 1 (`enqueue`, `queued`, `remove`, `isOperator`), Task 2 (`WatchResult` with `hold`).
- Produces:
  ```ts
  export interface WatchDeps {
    scan(): Promise<WatchResult>;
    queued(): QueueEntry[];
    enqueue(iid: number, by: 'label'): QueueEntry;
    remove(iid: number): boolean;
  }
  export interface WatchTick { enqueued: number[]; removed: Array<{ iid: number; why: string }>; result: WatchResult }
  export async function watchOnce(deps?: WatchDeps): Promise<WatchTick>;
  ```
  `watchOnce` does not probe or log the tick line itself; Task 9's loop does both around it. It logs one line per enqueued (`queued     #<iid> (label)`) and per removed (`unqueued   #<iid>  <why>`) ticket.

Rules (§5.2): enqueue every candidate not already queued, in candidate order. Reconcile only when `result.held` is unset: each `label` entry whose iid is not a candidate is removed — unless its skip line has `hold`. `why` = its skip line's `why`, else `no longer carries the entry label (or no longer this desk's)`. Operator entries are never removed.

- [ ] **Step 1: Failing tests** (in-memory fake deps over a `Map<number, QueueEntry>`):
  - `every candidate is queued once, in scan order`: candidates `[7, 3, 9]`, queue empty → `enqueued` deep-equals `[7, 3, 9]`; a second `watchOnce` with the same scan → `enqueued` is `[]`.
  - `a label entry whose ticket lost the label is removed`: queue `{5:label}`, scan candidates `[]`, skipped `[]` → `removed` deep-equals `[{ iid: 5, why: 'no longer carries the entry label (or no longer this desk\'s)' }]`.
  - `a label entry now In Review is removed with the scan's reason`: skipped `[{iid:5, why:'carries In Review'}]` → `removed[0].why === 'carries In Review'`.
  - `a held scan removes nothing`: queue `{5:label}`, scan `{candidates:[], skipped:[], held:'network down'}` → `removed` is `[]`, queue still has 5.
  - `a cannot-tell skip keeps the entry`: skipped `[{iid:5, why:'claims unreadable — GitLab did not answer', hold:true}]` → `removed` is `[]`.
  - `operator entries are never removed`: queue `{8:dashboard}`, scan empty → `removed` is `[]`.
- [ ] **Step 2:** `npx tsx --test src/conductor/watcher.test.ts` — FAIL (module missing).
- [ ] **Step 3:** Implement; default deps are `scan` from `src/ticket/scan.ts` and the queue functions.
- [ ] **Step 4:** Run the file — PASS; `npm test` — PASS.
- [ ] **Step 5:** Commit `feat(conductor): the watcher — every eligible labelled ticket queued, stale label entries removed`.

---

### Task 4: Fresh start — no comebacks

**Files:**
- Modify: `src/ticket/run.ts` (remove `isComeback`, `carryForward`, `recordComeback`, `carryEvals`, `earlierOf`, `earlierRunOf`, the `mrState`/merged branch of `leaseFor`, `LeaseDeps.mrState`, `LeaseDeps.deleteLocalBranch`; `AttemptContext` loses `earlier`)
- Modify: `src/ticket/handoffs.ts` (remove `EarlierRun`, `earlierMark`, the `earlier` parameter of `digestOf` and `DigestSource`)
- Modify: `src/ticket/session.ts` (`SessionInput` loses `earlier`; the compaction digest call drops it)
- Modify: `src/ticket/prompt.ts` (replace the "A ticket that comes back" paragraph; add the fresh-start rule)
- Modify: `src/lib/worktrees.ts` (add `branchExists`)
- Modify: `src/lib/journal.ts` (doc comments on `continues`/`earlier`/`earlierEntries`: "read from old runs, never written")
- Test: `src/ticket/run.test.ts`, `src/ticket/handoffs.test.ts`, `src/ticket/prompt.test.ts`

**Interfaces:**
- Produces:
  - `branchExists(branch: string): boolean` in `worktrees.ts` — true when `refs/heads/<branch>` exists in `WORK_REPO`, or `git ls-remote --exit-code --heads origin <branch>` exits 0; false on any error.
  - `LeaseDeps = { leaseWorktree; reapWorktree; exists(path): boolean; branchExists(branch): boolean }`
  - `leaseFor(iid, runId, title, existing, resuming, deps?): Promise<Lease>`:
    - `resuming && existing?.branch` → `leaseWorktree(runId, existing.branch, existing.worktree ? basename(existing.worktree) : worktreeName(iid, runId))`
    - otherwise: if `existing?.worktree` and `deps.exists(existing.worktree)` → `deps.reapWorktree(existing.worktree, existing.runId)`; `titled = branchFor(prefix, iid, title)`; `branch = existing || deps.branchExists(titled) ? suffixed(titled, runId) : titled`; `leaseWorktree(runId, branch, worktreeName(iid, runId))`
  - `FRESH_START_RULE: string` exported from `prompt.ts`, exactly: `This run's branch was cut fresh from the base branch. The ticket may mention a merge request, a branch or earlier work on it: that is background to read, never work to continue — do not check it out, push to it, comment on it or edit it.` Included in `orchestratorPrompt` (in place of the comeback paragraph, followed by the kept sentence `A digest in your first message is an earlier attempt of this same run: carry on from its last handoff, dispatching it again unless it finished. Fix rounds are counted afresh.`) and in `agentFacts` for every agent (as its own block after `runFacts`).
- `runTicket` keeps archiving the earlier run on a fresh claim; it no longer computes `earlier` and passes none.

- [ ] **Step 1: Failing tests** — delete the comeback/carry tests (`run.test.ts` lines ~132–198, 243–252, 284–313, 333–375, 388–403, 466+; `handoffs.test.ts` earlier-mark tests; `prompt.test.ts:151-156`) and add:
  - `leaseFor: a resume re-attaches the recorded branch and worktree` — `existing {branch:'oneshot/ticket-5-x', worktree:'/wt/t5-r-old'}`, `resuming=true` → lease called with `('r-new', 'oneshot/ticket-5-x', 't5-r-old')`; `reapWorktree` not called.
  - `leaseFor: a fresh claim after an earlier run reaps its worktree and cuts a run-stamped branch` — `existing {runId:'r-old', branch:'oneshot/ticket-5-x', worktree:'/wt/old'}`, `exists → true`, `resuming=false`, runId `'r-mv7uyi1'` → `reapWorktree('/wt/old','r-old')` called; lease branch `=== 'oneshot/ticket-5-x-mv7uyi'` (titled from the title passed).
  - `leaseFor: a first run whose titled branch already exists on GitLab is stamped` — `existing=null`, `branchExists → true` → stamped branch; with `branchExists → false` → the plain titled branch.
  - `the orchestrator prompt and every agent's facts carry the fresh-start rule, and no comeback rule` — `orchestratorPrompt(c).includes(FRESH_START_RULE)`, `!orchestratorPrompt(c).includes('A ticket that comes back')`, and for each agent in `stageAgents(c)` keys plus `'backend-agent'`: `agentFacts(c, a).includes(FRESH_START_RULE)`.
  - `digestOf has no earlier mark` — `digestOf([e1], {artifacts:[],commits:[]})` contains no line starting `— the earlier run`.
- [ ] **Step 2:** `npx tsx --test src/ticket/run.test.ts src/ticket/handoffs.test.ts src/ticket/prompt.test.ts` — FAIL.
- [ ] **Step 3:** Implement. `npx tsc --noEmit` must be clean (removed exports have no other callers; `src/lib/report.ts:608` reads `round.earlier` from old eval records and stays).
- [ ] **Step 4:** Run the three files — PASS; `npm test` — PASS.
- [ ] **Step 5:** Commit `feat(run): every run starts from scratch — no comeback, a fresh branch, the ticket's MR is background`.

---

### Task 5: The hand-off at the open MR

**Files:**
- Modify: `src/ticket/merge.ts` (replace `mergeGate`/`autoVerdict`/`mergeNow`/`MergeDeps` with `readiness`)
- Modify: `src/ticket/finish.ts`
- Modify: `src/lib/appserver.ts` (add `stopRunApp`)
- Modify: `src/lib/worktrees.ts` (add `unpushedCommits`)
- Modify: `src/lib/gitlab.ts` (delete `acceptMergeRequest`, `rebaseMergeRequest`, `mergeRefusal` and their types if nothing else uses them)
- Modify: `src/lib/config.ts` (delete `mergeMode`; `ProjectConfig` loses `merge`), `config/project.json` (drop `merge` and the `_comment`'s merge sentence), `scripts/doctor.ts:562-565` (the merge line becomes `pass('hand-off', 'runs stop at the open MR; the team merges')`), `src/lib/config.test.ts` (drop `merge` from the key list and the mergeMode test)
- Test: `src/ticket/merge.test.ts` (rewrite), `src/ticket/finish.test.ts` (rewrite the `done` tests), `src/lib/appserver.test.ts`

**Interfaces:**
- Produces:
  - `readiness(result: TicketResult, mr: MergeRequest, problems: string[]): string[]` — the findings, in this order: `problems` minus `'MR is still marked Draft'`; `<n> case(s) failed: <ids>`; `no case recorded a pass` (only when no fail); `review finding(s) left open: <first 3 joined '; '>`; `regression(s) not listed in the MR: <…>`; `GitLab says <status>` only for `conflict`, `broken_status`, `not_open`, `blocked_status`. Empty = ready.
  - `stopRunApp(worktree: string | undefined, port: number | undefined, run?: (args: string[]) => void): void` — `node scripts/app.cjs down --worktree <worktree>` (spawnSync, 30 s timeout, stdio ignored) when `worktree` is set, then `reapPortServer(port)` and `reapPortServer(port + 1000)`; never throws.
  - `unpushedCommits(worktree: string): number` — `git -C <wt> rev-list --count HEAD --not --remotes=origin`; `-1` when git fails.
  - `FinishDeps = { editIssueLabels; addIssueNote; stopRunApp; reapWorktree; unpushedCommits; notifyNeedsAction; sleep(ms): Promise<void> }`
  - `handoffNote(o: { runId: string; mr: MergeRequest; result: TicketResult; findings: string[]; elapsedMs: number }): string` (exported for tests), exact shape (blank-line separated, empty parts dropped):
    1. `Oneshot Solo is done with this ticket: !<iid> is ready for review. Merging it is the team's call on GitLab.`
    2. `mdText(result.summary)`
    3. `casesLine(result)`
    4. findings non-empty: `Look at this before merging:\n- <finding>` (each `mdText`)
    5. `bullets('Assumptions:', …)`, `bullets('Regressions (not caused by this change):', …)`, `bullets('Eval notes:', …)`
    6. ``Run `<runId>`, <dur> — complete.``
    7. `<!-- oneshot:note:<runId> -->`
- `finish(iid, runId, outcome, deps)` for `done`: `updateJournal({mrIid, mrUrl})` → `findings = readiness(...)` → labels `{ remove: [entry, pickupLabel()?, blocked], add: [inReview] }` tried up to 3 times, `deps.sleep(5_000)` between → note → `updateJournal({ status:'done', stoppedAt, handedOff:true, merged:false, handoffFindings: findings, handoffLabels: ok ? 'ok' : 'failed' })` → worktree: `unpushedCommits(wt) === 0` → `reapWorktree(wt, runId)`, else `log.warn` → `notifyNeedsAction(run, 'handoff', findings.length ? `!N is open for review — ${findings.join('; ')}` : `!N is open for review`)`; when the swap failed the alert reason starts `the label swap failed — fix the labels on #<iid> by hand; `.
- Every status: `deps.stopRunApp(j.worktree, j.port)` where `reapPortServer(j.port)` is called today.

- [ ] **Step 1: Failing tests**
  - `merge.test.ts`: `readiness is empty for a passing run on a Draft MR` (problems `['MR is still marked Draft']`, `detailed_merge_status:'draft_status'`, one pass case → `[]`); `readiness lists failed cases, open findings, unlisted regressions` (exact strings above); `only conflict, broken_status, not_open and blocked_status are GitLab findings` (`not_approved`, `need_rebase`, `ci_must_pass` → `[]`; `conflict` → `['GitLab says conflict']`).
  - `finish.test.ts` (deps per the existing `deps()` helper, with `stopRunApp`, `reapWorktree`, `unpushedCommits`, `sleep` recorded):
    - `done: hands off — never merges, In Review, complete note, journal handed off`: labels call deep-equals `{ remove: ['Loop', 'Needs Human'], add: ['In Review'] }` (no pickup label set); note matches `/^Oneshot Solo is done with this ticket: !9 is ready for review\./` and `/— complete\./` and `/<!-- oneshot:note:r-1 -->/`; journal `status 'done'`, `handedOff true`, `merged false`, `handoffLabels 'ok'`; no call named `merge`, `undraft` or `updateMergeRequest` exists on deps.
    - `done with a pickup label set takes it off too`: `process.env.ONESHOT_PICKUP_LABEL = 'Solo Server'` → `remove` includes `'Solo Server'`.
    - `done with findings: still In Review, the note says look at this before merging`: a failing case → labels add `['In Review']`; note includes `Look at this before merging:\n- 1 case(s) failed: 1`; journal `handoffFindings` length 1.
    - `the swap is retried 3 times and recorded failed`: `editIssueLabels` always `{ok:false}` → 3 label calls, 2 sleeps of 5000, journal `handoffLabels 'failed'`, alert reason starts `the label swap failed`.
    - `the worktree is freed at the hand-off unless it has unpushed commits`: `unpushedCommits → 0` → `reapWorktree(<wt>, 'r-1')`; `→ 2` → not called.
    - `every ending stops the run's app: Django, webpack, and the down command`: for `blocked`, `infra`, `aborted`, `done` → `stopRunApp` called once with `(worktree, 8000)`.
  - `appserver.test.ts`: `stopRunApp runs down for the worktree and reaps both ports` — injected `run` records `['scripts/app.cjs','down','--worktree','/wt/x']` (path may be absolute; assert `endsWith`), and with `worktree` undefined `run` is not called. (Port reaping is exercised through `reapPortServer(0)` returning 0 — pass `port: undefined`.)
- [ ] **Step 2:** `npx tsx --test src/ticket/merge.test.ts src/ticket/finish.test.ts src/lib/appserver.test.ts` — FAIL.
- [ ] **Step 3:** Implement. `grep -rn "mergeMode\|mergeNow\|acceptMergeRequest\|rebaseMergeRequest\|ONESHOT_MERGE" src scripts` returns only the boot warning added in Task 9 (none yet).
- [ ] **Step 4:** `npm test` — PASS; `npx tsc --noEmit` — clean.
- [ ] **Step 5:** Commit `feat(finish): hand off at the open MR — In Review, a complete note, app and worktree freed; Solo never merges`.

---

### Task 6: Non-retryable API errors stop the attempt

**Files:**
- Modify: `src/ticket/session.ts` (`classifyApiError`, `FrameFold.apiError`, `foldFrame`, end-of-session status)
- Modify: `src/ticket/run.ts` (`attemptLoop` never retries an `apiError`; `outcomeOf` maps it)
- Modify: `src/ticket/outcome.ts` (`Outcome`: `{ kind: 'blocked'; why: string; apiError?: true }`, `{ kind: 'aborted'; pause?: string }`)
- Create: `src/lib/pause.ts`
- Modify: `src/ticket/finish.ts` (aborted with `pause`; blocked with `apiError`)
- Modify: `src/lib/actionalert.ts` (`StopKind` adds `'paused'`; `gateForStop('paused')` → `{ key: 'paused', label: 'Solo paused — the machine needs a person', role: 'dev' }`)
- Test: `src/ticket/session.test.ts`, `src/ticket/run.test.ts`, `src/ticket/finish.test.ts`, `src/lib/actionalert.test.ts`, `src/lib/pause.test.ts`

**Interfaces:**
- Produces:
  - `type ApiErrorScope = 'machine' | 'ticket' | 'retryable'`
  - `classifyApiError(tag: string, text: string): { scope: ApiErrorScope; message: string } | null` — null unless `text` matches `/^API Error: (\d{3})\b/`. Parses the JSON after the status best-effort for `error.type`, `error.message`, `error.details.error_code`. `message` = `error.message` or the first 200 chars of `text`. Scope, first match wins:
    - `machine`: tag in `['authentication_failed','oauth_org_not_allowed','account_on_hold','verification_required','billing_error','model_not_found','cloud_credential_error']`; or `error_code === 'claude_code_version_too_old'`; or text matches `/claude code \S+ does not support|version \S+ or newer is required|claude[_ ]code[_ ]version/i`; or `error.type` in `['authentication_error','permission_error','billing_error']`
    - `retryable`: status 429, 500, 529, or `error.type` in `['rate_limit_error','api_error','overloaded_error']`
    - `ticket`: status 400 with `error.type === 'invalid_request_error'`
    - otherwise `retryable`
  - `FrameFold.apiError?: { scope: 'machine' | 'ticket'; message: string }`; `SessionOutput.apiError?` the same.
  - `foldFrame`: on an assistant frame whose `error` is set or whose `message.model === '<synthetic>'`, after today's rate-limit check: `classifyApiError(errTag, texts)`; `machine` → set `apiError`, return `'stop'` (any frame); `ticket` → only when the frame is the orchestrator's own (`!msg.parent_tool_use_id && !agent_id`), set `apiError`, return `'stop'`; else continue.
  - After the stream: when `fold.apiError` is set, `out.apiError = fold.apiError`, `out.error = \`api_error (${scope}): ${message}\``, `out.status = scope === 'machine' ? 'infra' : 'failed'`, and `shouldPark` is not consulted.
  - `attemptLoop`: returns at once when `out.apiError` is set.
  - `outcomeOf`: before `classify`: `machine` → `{ kind: 'aborted', pause: \`the API refused the session: ${message}\` }`; `ticket` → `{ kind: 'blocked', why: \`the API refused the session: ${message}\`, apiError: true }`.
  - `pause.ts`: `pauseWorker(reason: string): void` writes `state/PAUSE` (`PAUSE` from config) with `${new Date().toISOString()} ${reason}\n`; `pauseReason(): string | null` reads it (null when absent; `'paused'` when empty).
  - `finish`: aborted with `pause` → `pauseWorker(pause)` + `notifyNeedsAction(run, 'paused', pause)` (deps gain `pauseWorker`); blocked with `apiError` → journal `stoppedBy: 'api-error'` (recorded before the label swap).

- [ ] **Step 1: Failing tests**
  - `session.test.ts` fixture — the real 11-24 frame in SDK shape:
    ```ts
    const VERSION_TEXT = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.0.77 does not support this model; version 2.1.251 or newer is required. Run \'claude update\', or update the Claude desktop app, then try again.","details":{"error_code":"claude_code_version_too_old"}},"request_id":"req_011ChMXG4HW7pcFSAqKzTWRh"}';
    const versionFrame = { type: 'assistant', error: 'unknown', parent_tool_use_id: null, session_id: 's', uuid: 'u',
      message: { id: 'm1', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: VERSION_TEXT }] } };
    ```
    - `classifyApiError: the 11-24 version error is machine-level although tagged unknown` → `{ scope: 'machine', message: 'Claude Code 2.0.77 does not support this model; version 2.1.251 or newer is required. Run \'claude update\', or update the Claude desktop app, then try again.' }`
    - `classifyApiError: a plain invalid request is ticket-level; overloaded and 500 are retryable; prose is not an API error` (`'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}'` → `ticket`; `'API Error: 529 {…overloaded_error…}'` → `retryable`; `'The API Error: 400 page'` → `null`)
    - `foldFrame stops on the first version-error frame, before any re-prompt` → returns `'stop'`; `f.apiError.scope === 'machine'`; folding the Stop-hook user frame and 78 more error frames is never reached (assert the first call returns `'stop'`).
    - `a ticket-level error inside an agent does not stop the session` → frame with `parent_tool_use_id: 'toolu_1'` and the prompt-too-long text → `'continue'`, `f.apiError` undefined; the same frame on the main thread → `'stop'`.
    - `runSessionWith on a version-error stream ends infra with apiError, without parking` (scripted stream: init, versionFrame) → `out.apiError.scope === 'machine'`, `out.status === 'infra'`, `pauseReason() === null` *(the session does not pause; finish does)*, and `state/PAUSE-QUOTA` not written.
  - `run.test.ts`: `attemptLoop never retries an API error` (fake run returns `{status:'infra', apiError:{scope:'machine',message:'m'}}` → called once); `outcomeOf maps machine to a paused abort and ticket to an API-error block`.
  - `finish.test.ts`: `an abort with pause writes PAUSE and alerts paused` (no label call, no note, journal `aborted`, `pauseWorker` called with the reason, alert `paused`); `an API-error block records stoppedBy` (journal `stoppedBy === 'api-error'`, `Needs Human` added).
  - `actionalert.test.ts`: `gateForStop('paused', '')` deep-equals the gate above.
  - `pause.test.ts`: `pauseWorker writes the reason; pauseReason reads it back`.
- [ ] **Step 2:** Run those five test files — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` — PASS.
- [ ] **Step 5:** Commit `fix(session): a non-retryable API error ends the attempt at once — a machine error pauses the worker, a ticket error blocks the ticket`.

---

### Task 7: `runTicket` says whether it claimed

**Files:**
- Modify: `src/ticket/run.ts`
- Test: `src/ticket/run.test.ts` (a `runTicket` seam: export `runTicketWith(deps, iid, opts)` taking `{ getIssue, claimTicket, run(iid, runId, claimed, opts) }` if a seam does not exist; keep `runTicket(iid, opts)` as the real-deps wrapper)

**Interfaces:**
- Produces: `export interface RunTicketResult { status: RunJournal['status']; claimed: boolean; retry?: true }`; `runTicket(iid, opts): Promise<RunTicketResult>`:
  - issue unreadable → `{ status: 'aborted', claimed: false, retry: true }`
  - claim refused → `{ status: readJournal(iid)?.status ?? 'aborted', claimed: false }`
  - claimed → `{ status: <ended(iid)>, claimed: true }`

- [ ] **Step 1: Failing tests:** `runTicket reports an unreadable ticket as retry`; `runTicket reports a refused claim as not claimed, whatever the old journal says` (old journal `aborted` + live foreign claim → `{claimed:false}`, no `retry`).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `npm test` PASS (Task 9 updates `src/index.ts`; until then `npx tsc --noEmit` reports index.ts — fix its two call sites minimally here: `(await runTicket(...)).status`).
- [ ] **Step 5:** Commit `refactor(run): runTicket says whether it claimed and whether to try again`.

---

### Task 8: The worker

**Files:**
- Create: `src/conductor/worker.ts`
- Test: `src/conductor/worker.test.ts`

**Interfaces:**
- Consumes: Task 1 (`takeNext`, `requeue`, `QueueEntry`, `isOperator`), Task 6 (`pauseWorker`, `pauseReason`, `notifyNeedsAction(...,'paused',...)`), Task 7 (`RunTicketResult`), Task 2 (`triage`).
- Produces:
  ```ts
  export interface WorkerDeps {
    takeNext(): QueueEntry | null;
    requeue(e: QueueEntry): void;
    runTicket(iid: number, opts: { signal?: AbortSignal; force?: boolean }): Promise<RunTicketResult>;
    /** Label entries only: re-read the ticket and triage it alone. 'unknown' when GitLab did not answer. */
    eligible(iid: number): Promise<{ ok: true } | { ok: false; why: string } | 'unknown'>;
    held(): string | null;            // PAUSE reason, quota park line, or 'network <state>'; null to work
    readJournal(iid: number): RunJournal | null;
    pauseWorker(reason: string): void;
    alertPaused(j: RunJournal, reason: string): Promise<void>;
  }
  export interface WorkerControl { stopping(): boolean; nap(ms: number): Promise<void>; signal?: AbortSignal; once?: boolean }
  /** One take: 'idle' (nothing to do or held), or the iid it ran or dropped. */
  export async function workOnce(deps: WorkerDeps, ctl: WorkerControl, streak: { n: number }): Promise<'idle' | number>;
  export async function workerLoop(ctl: WorkerControl, deps?: WorkerDeps): Promise<void>;
  ```
  `workerLoop`: `while (!ctl.stopping())` → `workOnce`; `'idle'` → `ctl.nap(TICK_MS)`; stops after one take when `ctl.once`. Logs `held` once per change of its text.

`workOnce` rules (§5.3): `held()` → `'idle'`. `takeNext()` null → `'idle'`. Label entry: `eligible` → `'unknown'` → `requeue` + `'idle'`; `{ok:false}` → log `dropped    #<iid>  <why>`, return iid. Run `runTicket(iid, { signal, force: isOperator(e) })`. Then: `(claimed && status === 'aborted') || retry` → `requeue(e)`. Streak: `claimed && status === 'blocked' && readJournal(iid)?.stoppedBy === 'api-error'` → `n += 1`, else `n = 0` when claimed; at `n >= 2` → `pauseWorker('two tickets in a row were blocked by an API error — check the machine: <blockedWhy>')`, `alertPaused`, `n = 0`.

- [ ] **Step 1: Failing tests** (fake deps over an array queue; `runTicket` scripted):
  - `one ticket at a time: the second waits until the first has ended` — queue `[1, 2]`; `runTicket` for 1 resolves only when the test releases it; after `workOnce` starts, `takeNext` has been called once; after release and a second `workOnce`, ran `[1, 2]` in order and never overlapping (track `inFlight` max === 1).
  - `an aborted run is re-queued at the head` — `runTicket → {status:'aborted', claimed:true}` → `requeue` called with the same entry object.
  - `a refused claim is not re-queued; an unreadable ticket is` — `{status:'aborted', claimed:false}` → no requeue; `{status:'aborted', claimed:false, retry:true}` → requeue.
  - `operator entries run with force, label entries without`.
  - `a label entry that lost its eligibility is dropped, not run`; `when eligibility cannot be read the entry goes back`.
  - `held work takes nothing` — `held → 'paused'` → `takeNext` not called, returns `'idle'`.
  - `two API-error blocks in a row pause the worker; a success in between resets` — sequence blocked(api), done, blocked(api) → no pause; blocked(api), blocked(api) → `pauseWorker` once with a reason matching `/^two tickets in a row were blocked by an API error/`.
- [ ] **Step 2:** `npx tsx --test src/conductor/worker.test.ts` — FAIL.
- [ ] **Step 3:** Implement; default deps: queue functions, `runTicket`, `eligible` = `getIssue` + `triage([issue])` (candidate → ok; skipped → its why; dropped → `no longer carries the entry label (or no longer this desk's)`), `held` = `pauseReason()` ?? quota park line (`quotaParked()`) ?? (`isReachable()` ? null : `network ${netState()}`).
- [ ] **Step 4:** Run the file — PASS; `npm test` — PASS.
- [ ] **Step 5:** Commit `feat(conductor): the worker — the queue's head, run to its end, one at a time`.

---

### Task 9: Wire the two loops into the conductor

**Files:**
- Modify: `src/index.ts`
- Test: none new (the loops are tested in Tasks 3 and 8); verified by `npm run check` and a dry boot below.

**Interfaces:**
- Consumes: `watchOnce` (Task 3), `workerLoop` (Task 8).
- `src/index.ts` keeps `bootChecks`, `banner`, pid file, signals; removes `running`, `runningIid`, `dispatch`, `takeQueued` use. Adds:
  - `watcherLoop()`: `while (!stopping)` { disk alert, `probe()`, `recheckIdentity` (today's tick head); `const t = await watchOnce()`; log `tick  ${describe(t.result)}  queue ${queued().length}` and each skip line; if `t.enqueued.length` wake the worker; `await nap(tickDelayMs())` } — once in `--once`.
  - The worker: `workerLoop({ stopping: () => stopping, nap: workerNap, signal: aborter.signal, once })`, where `workerNap` resolves early when the watcher wakes it or on shutdown.
  - `main()` runs `await Promise.all([watcherLoop(), workerLoop(...)])` (with `--once`: one watcher tick first, then one worker take); `--ticket <iid>` stays the one awaited path, unchanged except for `.status`.
  - Banner: `base <base>   hands off at the open MR   model …   port …`; when `process.env.ONESHOT_MERGE` is set: `log.warn('ONESHOT_MERGE is set and ignored: Solo never merges — the run stops at the open MR')`.
  - Shutdown: the first signal sets `stopping`, aborts the run (as today) and wakes both naps; `drain()` becomes awaiting the two loops.
  - Header comment rewritten for the two paths.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** `npm run check` — `check clean`.
- [ ] **Step 3:** `npm test` — PASS.
- [ ] **Step 4:** Dry boot without GitLab or Claude: `ONESHOT_STATE_DIR=$(mktemp -d) DRY_RUN=1 timeout 20 npx tsx src/index.ts --once` — expect either a boot-check refusal naming a missing prerequisite (no token / no WORK_REPO on this Mac) or the banner with `hands off at the open MR`; no stack trace. Record which in the commit message body.
- [ ] **Step 5:** Commit `feat(conductor): two paths in one process — the watcher queues, the worker runs one ticket at a time`.

---

### Task 10: Drive — every artifact, the raw evals, the run report

**Files:**
- Modify: `src/lib/drivepack.ts`
- Modify: `src/lib/drivesync.ts`
- Modify: `src/lib/journal.ts` (`DriveLedger.filesFolderId?: string`)
- Test: `src/lib/drivepack.test.ts`, `src/lib/drivesync.test.ts`

**Interfaces:**
- Produces in `drivepack.ts`:
  - `FILES_FOLDER = 'Files'`; `MAX_FILE_BYTES = 100 * 1024 * 1024`
  - `DriveEntry.folder?: 'shots' | 'files'` replaces `inShots` (`inShots: true` ≡ `folder: 'shots'`)
  - `PackInput` gains `others: Array<{ rel: string; path: string; bytes: number }>`, `evalsPath: string | null`, `reportHtml: string | null`, `handedOff?: boolean`, `handoffFindings?: string[]`
  - `mimeFor(name: string): string` — `.json` application/json, `.md` text/markdown, `.txt`/`.log` text/plain, `.csv` text/csv, `.html` text/html, `.png` image/png, `.jpg`/`.jpeg` image/jpeg, `.webm` video/webm, `.mp4` video/mp4, `.pdf` application/pdf, else application/octet-stream
  - `packEntries` additions, after `10 Demo` and its shots: `09 Stage evals (raw).json` (key `evals-raw`, `application/json`, `{kind:'file', path: evalsPath}`) right after `09 Stage evals`; `11 Run report.html` (key `report`, `text/html`, `{kind:'text', text: reportHtml}`); then one entry per `others` item with `bytes <= MAX_FILE_BYTES`: key `file:<rel>`, name `rel`, `mimeFor(rel)`, `folder: 'files'`, `{kind:'file', path}`. README contents add `Files/ (<n> file(s))` and, per oversized file, `Files/<rel> — skipped, <MB rounded> MB (over the 100 MB limit)`.
  - `runStatusText(status, merged, mrIid, handedOff?)`: `done` + `handedOff` → `done — !<mrIid> handed over for review; merging is the team's call`. README adds `## Look at this before merging` with the findings when any.
  - `indexStatus(status, merged, handedOff?)`: `done` + `handedOff` + not merged → `in review`.
- Produces in `drivesync.ts`:
  - `othersOf(dir: string, files: ArtifactFiles): Array<{ rel; path; bytes }>` — recursive walk of the artifacts dir, sorted by `rel`; excluded: dotfiles (any path segment starting `.`), the eight named artifact files, top-level `*.png|*.jpg|*.jpeg` (already shots).
  - `packInputFor(j)` fills `others`, `evalsPath` (`join(runDir(iid), EVALS_FILE)` when it exists), `reportHtml` (`renderHtml(buildReportModel(runDir(iid)))`, `null` when the model is null or either throws — logged as a warning), `handedOff`, `handoffFindings`.
  - The upload loop puts `folder: 'files'` entries in a `Files` subfolder found or made like `Screenshots` (`appProperties.oneshotKey = 'files'`, cached as `ledger.filesFolderId`).

- [ ] **Step 1: Failing tests**
  - `drivepack.test.ts`:
    - `every other artifact goes into Files/, in name order` — `others` `[{rel:'test-data.json',…},{rel:'notes/timing-after.txt',…}]` → entries with keys `file:notes/timing-after.txt`, `file:test-data.json` (sorted input order preserved), `folder: 'files'`, mimes `text/plain`, `application/json`.
    - `a file over 100 MB is listed as skipped, not uploaded` — `bytes: 150*1024*1024` → no `file:` entry; README text includes `Files/big.webm — skipped, 150 MB (over the 100 MB limit)`.
    - `the raw evals and the run report are in the folder` — keys `evals-raw` (name `09 Stage evals (raw).json`) and `report` (name `11 Run report.html`, `mime 'text/html'`, no `convertTo`).
    - `a handed-off run says so in the README and the index` — `runStatusText('done', false, 9, true) === 'done — !9 handed over for review; merging is the team\'s call'`; `indexStatus('done', false, true) === 'in review'`; README includes `## Look at this before merging` and the finding.
    - Existing `inShots` assertions become `folder === 'shots'`.
  - `drivesync.test.ts`:
    - `othersOf skips dotfiles, the named artifacts and top-level screenshots` — temp artifacts dir with `8888-plan.md`, `cases.json`, `C1-pass.png`, `._C1-pass.png`, `test-data.json`, `sub/C9.png`, `.DS_Store` → rels deep-equal `['sub/C9.png', 'test-data.json']`.
    - `a report that throws leaves no report entry` — `packInputFor` on a journal whose run dir has a corrupt transcript → `reportHtml === null` and `packEntries(...)` has no `report` key (no throw).
- [ ] **Step 2:** `npx tsx --test src/lib/drivepack.test.ts src/lib/drivesync.test.ts` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test` — PASS.
- [ ] **Step 5:** Commit `feat(drive): every artifact in Files/, the raw evals and the run report reach the ticket's folder; a handed-off run says so`.

---

### Task 11: Docs and the note for Hassam

**Files:**
- Modify: `README.md` (the flow diagram, the `merge.mode` section, the `ONESHOT_MERGE` row → removed; a "Two paths" section: watcher, worker, queue bands, hand-off), `HANDOFF.md` (lines ~4–10, 84–85, 121–127, 208 — the merge and comeback text becomes the hand-off and fresh start), `deploy/solo.env.example:85-86` (drop `ONESHOT_MERGE`; a comment that it is ignored), `docs/GDRIVE.md` (Files/, raw evals, run report, earlier runs' files are left in place)
- Create: `/Users/hassam.azam/Library/Application Support/Claude/side-session-notes/local_0da54158-b023-46b6-9f7a-c14b4fd975d9/solo-two-path-deploy-note.md` — what changed, what to deploy (files, env lines to remove: `ONESHOT_MERGE`), what waits on the CPU fix (any live run; the watcher alone could run but is not a separate unit), and the commits.

- [ ] **Step 1:** Edit the docs. `grep -rn "merge.mode\|ONESHOT_MERGE\|comeback\|comes back" README.md HANDOFF.md docs deploy` returns only historical spec/plan files under `docs/superpowers/`.
- [ ] **Step 2:** `npm test` and `npm run check` — PASS / `check clean`. Record the final test count.
- [ ] **Step 3:** Write the deploy note.
- [ ] **Step 4:** Commit `docs: two paths, the hand-off at the open MR, fresh start, Drive's Files/`.
