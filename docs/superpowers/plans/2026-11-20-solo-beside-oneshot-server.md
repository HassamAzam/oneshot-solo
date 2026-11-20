# Oneshot Solo beside Oneshot on 172.30.1.64 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Oneshot Solo (this repo, branch `fable-lead`) on the UAT server next to the Oneshot that already runs there, with its own dashboard, its own data, a disjoint ticket board and no way to touch Oneshot's databases, ports, worktrees or tickets — on the one `oneshot` Claude subscription they share.

**Architecture:** Solo is installed as a second, fully separate tree (`/srv/oneshot-solo`, `/srv/erp-solo`, `/srv/erp-solo-wt`, `/etc/oneshot-solo`) run by the *same* service user `oneshot`, so the Claude login, the `.pgpass`, the git credential helper and the Playwright cache are shared and nothing else is. Solo gets its own Postgres database (`hrdb_solo`, cloned from Oneshot's `hrdb_baseline` template), its own Redis index (20), its own ports (8200/9200 app, 8788 dashboard) and its own systemd units (`oneshot-solo-*`). Ticket ownership is made disjoint twice over: a `Loop Solo` opt-in label that Solo requires (as Oneshot requires `Loop Server`), and claim notes in Oneshot's exact format so each conductor can see the other's claim. Solo's own dashboard is Solo's board; no second `oneshot-board` instance is installed in this round.

**Tech Stack:** TypeScript on Node ≥ 20 via `tsx`, `node:test`; bash for the server script and the window helper; systemd units; Postgres 14 and Redis 6.2 already on the host.

**Spec:** There is no separate spec document. The brief is the operator's request relayed by the `dashboard` session on 2026-11-20 (reproduced in §Brief below), plus what this plan's survey found in the two checkouts (§Status). Executors read §Brief and §Status before any task.

## Brief

Verbatim requirements from the operator, as relayed:

1. Both harnesses on server 172.30.1.64: two dashboards, two boards (or a reasoned "Solo's dashboard is its board"), one Claude plan.
2. Must not collide with Oneshot's layout: units `oneshot-conductor`, `oneshot-dashboard` (8787), `oneshot-window.timer`, `oneshot-board` (3100, `/srv/oneshot-board`, branch `self-host`), `oneshot-board-collector`; env `/etc/oneshot/oneshot.env` and `/etc/oneshot/board.env`; user `oneshot`; `/srv/erp`, `/srv/erp-wt`; run DBs `oneshot_run_<iid>_<id>` from `hrdb_baseline` (1.1 GB each); Redis DB per port; `PORT_POOL=8100-8103`; `ONESHOT_CONCURRENCY=3`; 98 GB disk (~56 GB free); 15 GB RAM.
3. Shared quota: Oneshot parks on `state/PAUSE-QUOTA`; say what Solo does and how the two coexist.
4. GitLab: same ERP bot token. Oneshot picks up `Loop` + `Loop Server`; ownership across conductors is by claim notes (`src/lib/claims.ts`). Solo scans `Loop`. The two must never claim the same ticket.
5. Decide with exact values: service user; directories, worktree root and run-DB naming; port pool and Redis indices; dashboard and board ports (8788/3101 unless something argues otherwise); second `oneshot-board` or not; unit names and run window; setup script change or a separate one; the env file; rollback.
6. Say how Oneshot's phases would move to Fable too (`config/phases.json` pins, `modelFor` in `src/lib/config.ts`) and the cost/quota consequence of two Fable-driven harnesses on one plan.
7. Planning only. Nothing deployed, nothing pushed.

## Status: where Oneshot Solo stands (survey of 2026-11-20)

Repo `/Users/hassam.azam/Documents/oneshot-solo`, branch `fable-lead` (also on `origin/fable-lead`), 653 commits, first 2026-08-25, last `45101a5` on 2026-11-11. Fork of oneshot at `49899db` (2026-10-13).

**Built and proven by tests (not live):**

- The Fable orchestrator session contract — one `query()` whose main thread holds only `Agent(<roster>)` and `StructuredOutput`, Solo's six agents plus the ERP's file-defined agents, the `handoff-guard` hook (fail-closed), SubagentStart/PostToolUse callbacks, the handoffs ledger (`<iid>-handoffs.md`), a digest for comebacks, exact per-session token telemetry read from each transcript, the result assembled by conductor code, the deterministic merge gate. Commits `190f905` … `45101a5`, 2026-11-10/11, from plan `docs/superpowers/plans/2026-11-10-solo-fable-orchestrator.md` (0 of its 97 checkboxes are ticked in the file, but every task's code and tests are in the tree).
- `npm test` 426/426 (re-run 2026-11-20, 6.1 s), `scripts/verify-hooks.sh` 196 hook cases, `npm run check` clean (per HANDOFF.md status of 2026-11-11).
- `npm run doctor`'s orchestrator probe passed all 15 lines on the desk on 2026-11-11 (CLI 2.1.296): one short real session on Haiku with a probe agent and a scratch ledger, one turn on the orchestrator's model.
- `config/project.json` carries `merge.mode: "auto"` since `45101a5`: a run whose gate passes merges itself.

**Never run live on the orchestrator.** HANDOFF.md §Status (2026-11-11) says so in words; `state/runs/` bears it out. Every run on disk is from the *pre-orchestrator* Solo of 2026-10-14 (one do-everything Opus session, `model: claude-opus-5-5`):

| run | ticket | status | when | what it shows |
|---|---|---|---|---|
| `r-mv7rv8k2-c279eb` | #8886 Part-time vs Full-time Employees | done, 123 turns, 28 min | 2026-10-14 07:12 | design.md, plan.md, cases.json, 4 pass screenshots |
| `r-mv7uyizx-fb20bc` | #8888 Part-time/full-time on organogram | done (lap 1 after an aborted lap 0), 153 turns, 44 min | 2026-10-14 08:38 | design, plan, cases, 5 pass screenshots, test-data.json |
| `r-mv7una4l-56c3a3` | #8878 Working Hours Visibility | aborted by SIGTERM at 8 min | 2026-10-14 08:30 | the last line of `state/conductor.log` |
| `r-mv7rrrqm-d192dc`, `r-mv7ukngm-f7c56b`, `r-mv7ulypa-cce3a6` | #8764 #8765 #8770 | blocked within 20 s of claim | 2026-10-14 | no artifacts |
| `8783/` | | journal `running` under a dead pid | pre-fork (oneshot-era files: plan.json, research.json, report.html) | leftover from the oneshot checkout this repo was cut from |

So: Solo has shipped a ticket to an MR end to end (**twice, on 2026-10-14, with the old single-session design, `merge.mode` was not auto then**), and has **not** run any ticket with the Fable orchestrator. Whether those two MRs merged is not in the journals (`run.json` has no `mrIid` for them). `state/oneshot.db` is a 0-byte leftover; `state/hook-events.jsonl` (1.6 MB) is the hook test suite's output of 2026-11-11.

**What `npm run dashboard` shows** (`scripts/serve.ts`, loopback 127.0.0.1:8787, no auth, no polling): an index of every run (live and archived) with status, duration, attempts, handoffs, orchestrator share and estimated tokens; a **Run** box that queues a ticket (`state/queue/<iid>.json`) and a **Start it** button that launches a conductor; `/run/<iid>` with a **Sessions** table per attempt (orchestrator row, one row per handoff, *other*, total, SDK total; model, turns, tool uses, four token counts, cost estimate), compaction markers, the whole transcript with agents attributed, and `/artifacts/<iid>/<file>`. It does **not** show the pause/quota park state (Oneshot's fleet dashboard does).

**What the handoff notes say is unfinished** (HANDOFF.md §Status, §The first live run): the first live run and its 8-point checklist (orchestrator share small, exact tokens on every handoff row, rows add up, one commit per plan step, reviewers dispatched together, 0 guard denials, MR post-check clean, gate verdict read); rotate the GitLab token if transcripts are shared. README §What it is not lists what Solo deliberately lacks and this plan has to supply or work around on a server: cross-machine claims, the port pool, per-run databases, a fleet, run retention.

**Server-relevant gaps found in the survey** (each becomes a task below):

- `src/ticket/scan.ts` reads only the entry label; there is no second-label opt-in (Oneshot's `ONESHOT_PICKUP_LABEL`).
- Solo posts **no claim note**. It posts `Oneshot stopped: **…** <!-- oneshot:stop:r-… -->`, `Oneshot merged !N <!-- oneshot:merged:r-… -->` and `Oneshot opened !N — … <!-- oneshot:note:r-… -->` (`src/ticket/finish.ts:122,145-153`). Oneshot's `claims.ts` would recognise a Solo claim if Solo posted one (`CLAIM_RE = /claimed this ticket — run \`(r-[a-z0-9-]+)\`/`), and already reads Solo's stop notes as ending a claim (`STOP_RE = /Oneshot stopped|— complete/`, run ids `r-<base36>-<hex>` match `RUN_ID_RE`). Solo reads nobody's claims.
- `scripts/serve.ts:330` binds `127.0.0.1` and has no authentication; the queue POST is protected only by an Origin check.
- The app runs on one fixed port (`ONESHOT_PORT`, default 8000; webpack +1000) and `finish.ts` **kills whatever holds that port** when a run ends (`reapPortServer`), so the port must be Solo's alone.
- Worktrees copy the seed's `hrdb/local_settings.py` unchanged (`config/project.json seed.copies`): every Solo run uses **the seed's database and Redis index**. Seeded from `/srv/erp`, Solo would write into `hrdb`, the database Oneshot's `hrdb_baseline` is built from.
- `src/lib/quota.ts` parks Solo on its own `state/PAUSE-QUOTA` after a usage limit, with parse of "resets 3:45pm", 60 min default, 6 h for weekly; it knows nothing of Oneshot's park file.
- `scripts/doctor.ts:534` reads `~/.claude.json` `oauthAccount` to say "signed in"; a server that authenticates with `CLAUDE_CODE_OAUTH_TOKEN` (which `BASE_ENV` forwards) would fail that line spuriously.
- `scripts/setup.ts` is interactive only (no `--from-env`); boot refuses without `ROOT/.env`; `scripts/app.cjs` inside a session loads `ONESHOT_HOME/.env`, so the env file has to be on disk as `.env`, not only in systemd.
- Boot refuses without the superpowers plugin (`~/.claude/plugins/installed_plugins.json` or `ONESHOT_SUPERPOWERS_PATH`).

## Decisions (exact values)

| question | decision | why |
|---|---|---|
| service user | **`oneshot`**, the same | both harnesses must bill the one subscription; on Linux the login is `/home/oneshot/.claude/.credentials.json` (no keychain), and a second user would need a second login of the same account for no isolation gain — the isolation comes from directories, database names and ports, not from uid. Also shares `~/.pgpass`, the `credential.https://gitlab.arbisoft.com.helper` (answers with the same bot token from `/srv/oneshot/.env`) and `~/.cache/ms-playwright`. |
| Solo checkout | `/srv/oneshot-solo`, branch `fable-lead` | mirrors `/srv/oneshot` |
| env file | `/etc/oneshot-solo/solo.env` (0700 dir, 0600 file, owner `oneshot`), installed verbatim as `/srv/oneshot-solo/.env` | one source read by systemd (`EnvironmentFile=`) and by the conductor (dotenv), same format; a separate directory so a Solo `rm -rf /etc/oneshot-solo` can never take `/etc/oneshot` |
| seed clone | `/srv/erp-solo` (`WORK_REPO`, `ONESHOT_SEED_FROM`, `CONTEXT_REPO`) | its `hrdb/local_settings.py` must name Solo's DB and Redis index; the seed is copied into every worktree, so it cannot be `/srv/erp` |
| worktrees | `/srv/erp-solo-wt` (`WT_ROOT`), dirs `t<iid>-r-…`; `/srv/erp-solo-wt/logs` and `/srv/logs` exist for Django | Oneshot's `rundb sweep` and `npm run reap` never look here |
| Postgres | **`hrdb_solo`**, created once with `CREATE DATABASE hrdb_solo OWNER oneshot TEMPLATE hrdb_baseline`; no per-run copies | Solo runs one ticket at a time and has no rundb; the name does not match `^oneshot_run_\d+_[a-z0-9]+$`, so Oneshot's sweep (`src/lib/rundb.cjs:33,371`) cannot drop it, and Solo has no sweep. Refresh by hand: `DROP DATABASE hrdb_solo; CREATE … TEMPLATE hrdb_baseline` while no Solo run is live (documented, not automated). +1.1 GB disk. |
| Redis | `REDIS_URL=redis://127.0.0.1:6379/20` | Oneshot: 0 seed, 1–11 runs (slot+1, skipping 15), 15 local tests, max 31 (`rundb.cjs:35-36`). 20 is unused and inside `databases 32`. |
| app ports | `ONESHOT_PORT=8200` (webpack 9200) | Oneshot holds 8100–8103/9100–9103, 8010–8012/9010–9012, 8030/9030. `finish.ts` reaps by port, so it must be nobody else's. |
| Solo dashboard | `oneshot-solo-dashboard.service`, `0.0.0.0:8788`, Basic auth with `ONESHOT_DASHBOARD_TOKEN` (Task 4) | 8788 as proposed; nothing argues against it |
| Solo board | **none in this round.** Solo's dashboard is Solo's board. Port **3101** and database name **`oneshot_board_solo`** are reserved and written into `solo.env.example` as commented keys. | The `oneshot-board` collector (`scripts/board/index.mjs`) reads Oneshot's shapes — `run.json` with phases/laps/gates, `design-eval.json`, `verify-eval.json`, `hook-events.jsonl` — and the board's pages are phases, gates, evals and interventions. Solo has one phase (`ticket`), no gates, no evals, and its own thing the board has no column for: the orchestrator/handoff Sessions table. A second instance would show one 8-segment pipeline strip with one segment and empty cards, for a second `next build` (~500 MB RAM) and a collector port. Revisit when Solo has run ten tickets and someone wants fleet-wide stats across both. |
| systemd | `oneshot-solo-conductor.service`, `oneshot-solo-dashboard.service`, `oneshot-solo-window.service` + `.timer` | prefix `oneshot-solo-` sorts beside Oneshot's and collides with nothing |
| run window | **same value, own copy**: `ONESHOT_WINDOW=01:10-00:50` in `solo.env`, applied by Solo's own `scripts/window.sh` (UNIT = `oneshot-solo-conductor.service`) | the 01:00 reboot is the same for both; Solo's conductor handles SIGTERM as "stop claiming, abort the session (resumable), wind up" (`src/index.ts` shutdown) and resumes a `running` journal under a dead pid on the next scan (`decideClaim`). Separate copy so Oneshot's `window.sh` is untouched. |
| setup script | **separate**: `scripts/setup-server-solo.sh` in this repo, which *assumes* Oneshot's `setup-server.sh` has run (packages, Python 3.12, Node 22, Claude CLI, user, Postgres, Redis, GitLab reachability, credential helper) and refuses otherwise | Oneshot's script is 1000 lines of Oneshot assumptions (`/srv/oneshot`, `oneshot-*.service`, board); parameterising it for two installs would touch the deployed branch for Oneshot's sake and is not needed |
| seed provisioning | reuse Oneshot's `node /srv/oneshot/scripts/provision-seed.cjs --env-file /etc/oneshot-solo/solo.env` once `hrdb_solo` exists | it clones `WORK_REPO`, builds venv/node_modules, renders `hrdb/local_settings.py` from `config/erp/local_settings.template.py` with `DB_NAME`/`REDIS_URL`, runs `migrate`, `collectstatic`, the test user — exactly the seed Solo needs. Its template writes plain literals, which is also fine for Solo (Solo never rewrites them). Risk: it is Oneshot's file; pinned by the deploy branch, verified by `--check`. |
| labels | Solo keeps `labels.entry = Loop` and requires `ONESHOT_PICKUP_LABEL="Loop Solo"` (Task 1); the label is created on the project; Oneshot keeps `Loop Server` | the operator chooses the harness per ticket by one extra label; a ticket carrying both is an operator error, caught by the claim notes below |
| claims | Solo posts Oneshot's claim note at claim and refuses a ticket with a live foreign claim (Task 2) | the backstop for the label rule, and it makes Solo's runs visible to Oneshot's `claims.ts` for free |
| quota | each conductor keeps its own park; Solo additionally reads Oneshot's `/srv/oneshot/state/PAUSE-QUOTA` (Task 3) | one limit is the account's: when Oneshot parks, Solo's next session would die against the same wall. Reading the peer file saves that session. Oneshot reading Solo's is a change to `hassam/server-deploy` and is listed as a follow-up, not a task here. |
| rollback | `systemctl disable --now oneshot-solo-conductor oneshot-solo-dashboard oneshot-solo-window.timer`; nothing of Oneshot's is referenced by any Solo unit, file or database name, so Oneshot keeps running | §Rollback below has the full list |

## Global Constraints

- Planning branch is `fable-lead`; every code task commits there; **nothing is pushed** and **nothing is run on the server** until the operator confirms the three risk decisions (§Riskiest decisions).
- No new npm dependency; SDK stays `0.3.296`.
- Every env name follows Oneshot's spelling where Oneshot has one (`ONESHOT_PICKUP_LABEL`, `ONESHOT_DASHBOARD_HOST`, `ONESHOT_DASHBOARD_TOKEN`, `ONESHOT_WINDOW`, `ONESHOT_OPERATOR`), so an operator reading both env files reads one vocabulary.
- Hook scripts stay plain `.cjs`, fail open except `handoff-guard`.
- Every task leaves `npm test`, `npm run check` and `npm run hooks:verify` green.
- `src/lib/*` never imports from `src/ticket/*`.
- Solo never gains a merge, label or issue tool in a session; everything GitLab-side added here is conductor code.

## Review Focus

Inputs the brief implies that no existing test exercises, most likely to bite first. Each has a test in the task named.

1. **A ticket carrying `Loop`, `Loop Server` and a live Oneshot claim note** (an operator added `Loop Solo` by mistake, or Solo's label check is misconfigured): Solo must not claim it, and must say why once, not every tick. → Task 2.
2. **Oneshot's park file is present but stale** (`until` in the past, or unparseable): Solo must not stand down on it, and must never delete a file that is not its own. → Task 3.
3. **The dashboard is asked to bind `0.0.0.0` with no token**: it must refuse to start, not serve the queue POST to the LAN. → Task 4.
4. **A pickup label that does not exist on the project**: doctor must fail with the label's name, because the scan would otherwise silently see nothing forever. → Task 1.
5. **A claim note Solo posted, then the run resumed after a dead pid**: the resumed run's own claim must not read as foreign (same `runId` from the journal), and no second claim note is posted. → Task 2.

---

### Task 1: The pickup label (`ONESHOT_PICKUP_LABEL`)

**Files:**
- Modify: `src/lib/config.ts` (after `mergeMode()`, ~line 508)
- Modify: `src/ticket/scan.ts:46-75` (`triage`)
- Modify: `src/index.ts` (`banner()`, the `labels` line)
- Modify: `scripts/doctor.ts:697` (the label list)
- Modify: `.env.example`, `README.md` §Config table, `HANDOFF.md` §Run it
- Test: `src/lib/config.test.ts`, `src/ticket/scan.test.ts`

**Interfaces:**
- Produces: `pickupLabel(): string | null` in `src/lib/config.ts` — `envOr('ONESHOT_PICKUP_LABEL').trim() || null`.
- Produces: `requiredLabels()` gains `{ name: <pickup>, why: 'a ticket must also carry it for this desk to work it (ONESHOT_PICKUP_LABEL)' }` when set.
- Changes: `triage(issues, me, required = pickupLabel())` — a ticket without `required` is **dropped silently** (no skip line), exactly as Oneshot's `watcher.ts:118-120` does and for the reason it gives.

- [ ] **Step 1: Write the failing tests**

```ts
// src/lib/config.test.ts
test('pickupLabel is null when unset and the trimmed label when set', () => { /* ONESHOT_PICKUP_LABEL='' → null; ' Loop Solo ' → 'Loop Solo' */ });
test('requiredLabels lists the pickup label when set', () => { /* names include 'Loop Solo' */ });
// src/ticket/scan.test.ts
test('triage drops a ticket without the pickup label silently', () => {
  const r = triage([issue({ iid: 1, labels: ['Loop'] }), issue({ iid: 2, labels: ['Loop', 'Loop Solo'] })], 'me', 'Loop Solo');
  assert.deepEqual(r.candidates.map((c) => c.iid), [2]);
  assert.deepEqual(r.skipped, []);
});
test('triage with no pickup label behaves as before', () => { /* both candidates */ });
```

- [ ] **Step 2: Run them, expect FAIL** — `npx tsx --test src/lib/config.test.ts src/ticket/scan.test.ts` → `pickupLabel is not a function` / triage signature mismatch.

- [ ] **Step 3: Implement** `pickupLabel()` and the `requiredLabels()` row in `config.ts`; the third parameter and the silent drop in `triage`; `banner()` prints `labels     "Loop" + "Loop Solo" in -> …` when set; doctor's existing loop over `requiredLabels(cfg)` picks the new row up with no change beyond reading it (verify by reading `scripts/doctor.ts:697-701`).

- [ ] **Step 4: Run tests, expect PASS** — the two files, then `npm test`, `npm run check`.

- [ ] **Step 5: Document** in `.env.example` (`ONESHOT_PICKUP_LABEL=` with the two-harness sentence), README §Config, HANDOFF §Run it ("unless … or `ONESHOT_PICKUP_LABEL` is set and the ticket does not carry it").

- [ ] **Step 6: Commit** — `feat(scan): a second label a ticket must carry for this desk to work it (ONESHOT_PICKUP_LABEL)`

### Task 2: Claim notes in Oneshot's format, read and written

**Files:**
- Create: `src/lib/claims.ts`
- Create: `src/lib/claims.test.ts`
- Modify: `src/lib/gitlab.ts` (export the `IssueNote` shape `issueNotes()` returns, if not already exported; check line 180)
- Modify: `src/ticket/run.ts:398-440` (`runTicket`: after the journal is written `claimed`, post the note; before claiming, refuse on a foreign live claim)
- Modify: `src/ticket/scan.ts` (`scan()`: after `triage`, drop candidates with a foreign live claim, with one skip line)
- Modify: `README.md` §Stopping and resuming (one paragraph: the claim note, and what another conductor's claim does)
- Test: `src/ticket/run.test.ts`, `src/ticket/scan.test.ts`

**Interfaces:**
- Produces (pure, ported from Oneshot `src/lib/claims.ts` with the same regexes and the same rule "oldest live claim owns the ticket"):
  - `claimNoteBody(runId: string, operator: string): string` → `` `Oneshot claimed this ticket — run \`${runId}\` (${operator}).\n\n<!-- oneshot:claim:${runId} -->` ``
  - `parseClaims(notes: IssueNote[]): Claim[]` with `Claim = { noteId: number; runId: string; author: string | null; createdAt: number }`, sorted by `noteId`
  - `stoppedRuns(notes: IssueNote[]): Map<string, number>` — `STOP_RE = /Oneshot stopped|— complete/`, system notes ignored
  - `activeClaims(notes, now = Date.now(), stale = staleMs()): Claim[]` — live = no later stop note **and** younger than `ONESHOT_CLAIM_STALE_HOURS` (default 24)
  - `foreignOwner(iid: number, mine: string | null): Promise<Claim | null>` — the oldest live claim whose `runId !== mine`; `null` when GitLab could not be read (callers treat null as "cannot tell" and **do not claim**: return `'refuse'`-equivalent with the reason `claims unreadable`).
- Produces: `operatorName(): string` in `src/lib/config.ts` — `envOr('ONESHOT_OPERATOR') || userInfo().username || 'oneshot'` (Oneshot's rule).
- Consumes: `readJournal(iid)?.runId` from `src/lib/journal.ts` as `mine`.

- [ ] **Step 1: Write the failing tests** (fixtures inline, note bodies copied from Oneshot's formats)

```ts
// src/lib/claims.test.ts
test('a Oneshot claim note parses to its run id and note id');
test('a claim followed by a later "Oneshot stopped" note naming its run is not live');
test('a claim older than ONESHOT_CLAIM_STALE_HOURS with no stop note is not live');
test('a system note that quotes "stopped" and a run id ends nothing');
test('claimNoteBody carries the phrase Oneshot CLAIM_RE matches and the hidden marker');
// src/ticket/scan.test.ts
test('scan drops a candidate whose oldest live claim is another run, with one skip line naming that run');
test('scan keeps a candidate whose only live claim is this desk\'s own journal run');
// src/ticket/run.test.ts
test('a fresh claim posts exactly one claim note with the run id');
test('a resume (journal running under a dead pid) posts no second claim note');
test('a ticket with a foreign live claim is not claimed and the journal is untouched');
```

- [ ] **Step 2: Run, expect FAIL** — `npx tsx --test src/lib/claims.test.ts src/ticket/scan.test.ts src/ticket/run.test.ts`.

- [ ] **Step 3: Implement** `src/lib/claims.ts` (port; keep Oneshot's doc comment on *why oldest live claim*, trimmed), `operatorName()`, the `addIssueNote(iid, claimNoteBody(runId, operatorName()))` call in `runTicket` on the `fresh` path only (`resuming === false`), the refusal before `decideClaim` (`foreignOwner(iid, existing?.runId ?? null)`), and the scan filter (async, one skip line `claimed by run r-… (another conductor)`). DRY_RUN: the note is not posted (gitlab.ts already refuses writes under DRY_RUN — confirm, else guard).

- [ ] **Step 4: Run tests, expect PASS**; `npm test`, `npm run check`.

- [ ] **Step 5: Commit** — `feat(claims): Solo posts Oneshot's claim note and will not claim a ticket another conductor's live claim is on`

### Task 3: Peer quota park

**Files:**
- Modify: `src/lib/quota.ts` (`quotaParked()`)
- Modify: `src/lib/config.ts` (new `peerStateDirs(): string[]` from `ONESHOT_PEER_STATE_DIRS`, comma-separated absolute paths)
- Modify: `src/index.ts` `tick()` log line (say *whose* park)
- Modify: `.env.example`, `README.md` §Stopping and resuming (PAUSE-QUOTA sentence)
- Test: `src/lib/quota.test.ts` (new file; `quota.ts` has no test today)

**Interfaces:**
- Changes: `quotaParked(): { until: number; owner: 'self' | string } | null` — own file first (unchanged semantics: a corrupt or expired own file is removed); then each `<peerDir>/PAUSE-QUOTA`: parsed, counted only when `until` is a finite number in the future, **never removed or written**; the earliest-ending live park wins. Callers (`tick()`, `runsession`) adjust to the object.
- Produces: `peerStateDirs(): string[]`.

- [ ] **Step 1: Write the failing tests** — own file expired → null and removed; peer file with future `until` → parked, file still present; peer file unparseable → ignored, still present; peer file expired → ignored, still present; own and peer both live → the earlier `until`.
- [ ] **Step 2: Run, expect FAIL** — `npx tsx --test src/lib/quota.test.ts`.
- [ ] **Step 3: Implement**; the tick log reads `parked after a subscription usage limit (${owner === 'self' ? 'this desk' : owner}) until …`.
- [ ] **Step 4: Run tests, expect PASS**; `npm test`, `npm run check`.
- [ ] **Step 5: Commit** — `feat(quota): a usage-limit park on a peer conductor's state dir parks this desk too (ONESHOT_PEER_STATE_DIRS)`

### Task 4: Dashboard host binding and token

**Files:**
- Modify: `scripts/serve.ts` (`PORT` block ~line 37; `listen` ~line 325-330; the request handler's first lines)
- Modify: `deploy/systemd/oneshot-solo-dashboard.service` (Task 6 consumes the two env names)
- Modify: `.env.example`, `README.md` §Reading a run
- Test: `scripts/serve.test.ts`

**Interfaces:**
- Produces in `serve.ts`: `const HOST = envOr('ONESHOT_DASHBOARD_HOST', '127.0.0.1')`, `const TOKEN = envOr('ONESHOT_DASHBOARD_TOKEN')`; exported `authorised(req: IncomingMessage, token: string): boolean` — true when `token === ''`, else when the request carries `Authorization: Basic base64(<anyuser>:<token>)`, compared with `timingSafeEqual`; exported `refusalForBinding(host: string, token: string): string | null` — a message when `host` is not loopback and `token === ''`, else null. Every route, the queue POST included, returns `401` with `WWW-Authenticate: Basic realm="oneshot-solo"` when not authorised.

- [ ] **Step 1: Write the failing tests** — `refusalForBinding('0.0.0.0','')` is a string naming `ONESHOT_DASHBOARD_TOKEN`; `refusalForBinding('127.0.0.1','')` is null; `authorised` with no token always true; with token: correct header true, wrong password false, missing header false.
- [ ] **Step 2: Run, expect FAIL** — `npx tsx --test scripts/serve.test.ts`.
- [ ] **Step 3: Implement**; at startup `if (refusalForBinding(HOST, TOKEN)) { console.error(msg); process.exit(1); }`; `server.listen(PORT, HOST, …)`; the Origin check on POST stays and additionally accepts the configured host.
- [ ] **Step 4: Run tests, expect PASS**; `npm test`, `npm run check`; start it locally with `ONESHOT_DASHBOARD_HOST=0.0.0.0 ONESHOT_DASHBOARD_TOKEN=x npm run dashboard` and `curl -u a:x -s -o /dev/null -w '%{http_code}' localhost:8787/` → `200`; without `-u` → `401`.
- [ ] **Step 5: Commit** — `feat(dashboard): bind a host and require a token off loopback (ONESHOT_DASHBOARD_HOST, ONESHOT_DASHBOARD_TOKEN)`

### Task 5: Doctor accepts a token login

**Files:**
- Modify: `scripts/doctor.ts:526-536`
- Test: `scripts/doctor.test.ts`

**Interfaces:**
- Changes: the *Claude auth* section passes with `signed in to Claude: CLAUDE_CODE_OAUTH_TOKEN (subscription)` when `BASE_ENV.CLAUDE_CODE_OAUTH_TOKEN` is set, else the existing `~/.claude.json` read. The existing `auditAuth().credential` string is the source.

- [ ] **Step 1: Write the failing test** — with `CLAUDE_CODE_OAUTH_TOKEN` set and no `~/.claude.json` in the scratch home, the section reports PASS.
- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: PASS**, `npm test`.
- [ ] **Step 5: Commit** — `fix(doctor): a CLAUDE_CODE_OAUTH_TOKEN login is a login`

### Task 6: Deploy files — env example, units, window helper, server script, docs

**Files:**
- Create: `deploy/solo.env.example`
- Create: `deploy/systemd/oneshot-solo-conductor.service`, `oneshot-solo-dashboard.service`, `oneshot-solo-window.service`, `oneshot-solo-window.timer`
- Create: `scripts/window.sh` (copy of Oneshot's `scripts/window.sh` with `UNIT=oneshot-solo-conductor.service`)
- Create: `scripts/setup-server-solo.sh`
- Create: `docs/SERVER-SETUP.md`
- Test: `bash -n` on both scripts; `shellcheck` where installed; `scripts/setup-server-solo.sh --check` runs to a verdict on the desk (every step `due`, exit 1, no change).

**Interfaces (the values every later step uses):**

`deploy/solo.env.example` — required keys, with these values on 172.30.1.64:

```
GITLAB_REPO_URL=https://gitlab.arbisoft.com/arbisoft/erp
GITLAB_TOKEN=glpat-REPLACE_ME                 # the same ERP bot token Oneshot uses
ONESHOT_PICKUP_LABEL="Loop Solo"
ONESHOT_OPERATOR=server-1-solo
WORK_REPO=/srv/erp-solo
ONESHOT_SEED_FROM=/srv/erp-solo
WT_ROOT=/srv/erp-solo-wt
CONTEXT_REPO=/srv/erp-solo
DB_NAME=hrdb_solo
DB_USER=oneshot
DB_PASSWORD=REPLACE_ME                        # Oneshot's DB_PASSWORD (same role)
DB_HOST=127.0.0.1
DB_PORT=5432
REDIS_URL=redis://127.0.0.1:6379/20
ONESHOT_PORT=8200
ONESHOT_TEST_LOGIN=oneshot-test@example.com:REPLACE_ME
ONESHOT_MODEL=claude-fable-5-1
ONESHOT_STAGE_MODEL=opus
ONESHOT_MAX_TURNS=80
ONESHOT_TIMEOUT_MIN=240
ONESHOT_IDLE_MIN=15
ONESHOT_DASHBOARD_HOST=0.0.0.0
ONESHOT_DASHBOARD_PORT=8788
ONESHOT_DASHBOARD_TOKEN=REPLACE_ME            # openssl rand -hex 32
ONESHOT_WINDOW=01:10-00:50
ONESHOT_PEER_STATE_DIRS=/srv/oneshot/state
ONESHOT_SUPERPOWERS_PATH=/srv/superpowers     # a git clone of github.com/obra/superpowers, see below
ONESHOT_GIT_AUTHOR_NAME=Oneshot Solo
ONESHOT_GIT_AUTHOR_EMAIL=
# reserved for a later Solo board: BOARD_PORT=3101  BOARD_DB_NAME=oneshot_board_solo
# never: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_USE_*
```

Units (shape copied from Oneshot's, paths and names swapped):
- `oneshot-solo-conductor.service`: `User=oneshot`, `WorkingDirectory=/srv/oneshot-solo`, `EnvironmentFile=/etc/oneshot-solo/solo.env`, `Environment=HOME=/home/oneshot NO_COLOR=1`, `ExecCondition=/srv/oneshot-solo/scripts/window.sh check`, `ExecStart=/usr/bin/node /srv/oneshot-solo/node_modules/tsx/dist/cli.mjs src/index.ts`, `Restart=on-failure`, `KillSignal=SIGTERM`, `KillMode=mixed`, `TimeoutStopSec=2h`.
- `oneshot-solo-dashboard.service`: `ExecStartPre` refusing a placeholder `ONESHOT_DASHBOARD_TOKEN`, `ExecStart=… scripts/serve.ts`, `Restart=always`.
- `oneshot-solo-window.service` (`Type=oneshot`, `ExecStart=/srv/oneshot-solo/scripts/window.sh apply`) and `.timer` (`OnBootSec=2min`, `OnCalendar=*-*-* *:00/10:00`).

`scripts/setup-server-solo.sh` — idempotent, `--check` / `--start` / `--env-file`, root required, `SOLO_DIR=/srv/oneshot-solo`. Steps, each check-then-do with one `ok/did/due/FAIL` line, in order:
1. Env file exists at `/etc/oneshot-solo/solo.env` (else write the example, 0600, and stop); every required key set, no `REPLACE_ME`; every path absolute; `DB_NAME` is a plain identifier **and is not** `hrdb`, not `hrdb_baseline`, not matching `^oneshot_run_`.
2. Oneshot prerequisites present: user `oneshot`, `python3.12`, `node` ≥ 22, `claude`, `psql`, `redis-cli ping`, `/srv/oneshot/scripts/provision-seed.cjs`, the git credential helper configured for the origin (`git config --global --get credential.https://gitlab.arbisoft.com.helper` as `oneshot`). Any missing → `FAIL: run /srv/oneshot/scripts/setup-server.sh first`.
3. Directories: `/srv/oneshot-solo` is a checkout (`package.json`), `/srv/erp-solo-wt`, `/srv/erp-solo-wt/logs`, `/srv/logs`, `/etc/oneshot-solo` (0700); all owned by `oneshot`.
4. **Collision check**: `ONESHOT_PORT` and `ONESHOT_PORT+1000` and `ONESHOT_DASHBOARD_PORT` are not in Oneshot's `PORT_POOL`, `ONESHOT_APP_PORTS`, `ONESHOT_LOCAL_TESTS_PORT`/`_FE_PORT`, `ONESHOT_DASHBOARD_PORT`, `BOARD_PORT` (read from `/etc/oneshot/oneshot.env`, +1000 pairs included) and not currently listening (`ss -ltn`); `REDIS_URL`'s index is not 0, not 1–11, not 15, < 32; `WORK_REPO`/`WT_ROOT` differ from Oneshot's. Any hit → FAIL naming both values.
5. Postgres: `hrdb_baseline` exists (else FAIL: Oneshot's baseline is the template); `hrdb_solo` exists, else `CREATE DATABASE hrdb_solo OWNER oneshot TEMPLATE hrdb_baseline` as `postgres` (FAIL with the fix line if the template has connections). `~oneshot/.pgpass` already has the `oneshot` role line (Oneshot wrote it); verify.
6. Redis index `20` is empty (`redis-cli -n 20 dbsize` = 0) or warn.
7. Superpowers: `ONESHOT_SUPERPOWERS_PATH` holds `skills/brainstorming/SKILL.md` and `skills/writing-plans/SKILL.md`; else, as `oneshot`, `git clone --depth 1 https://github.com/obra/superpowers <path>` (the CLI route `claude plugin install superpowers` is **not** used: the server's CLI may be the 2.0.77 pin for a CPU without SSE4.2, see Oneshot's `setup-server.sh:582-592`).
8. `npm ci` in `/srv/oneshot-solo` as `oneshot` when `package-lock.json`'s hash differs from `node_modules/.oneshot-lock.sha256` (Oneshot's stamp pattern); Playwright chromium present in `~oneshot/.cache/ms-playwright` (Oneshot installed it) else install.
9. `.env`: `install -m 0600 -o oneshot /etc/oneshot-solo/solo.env /srv/oneshot-solo/.env` when they differ.
10. Seed: `runuser -u oneshot -- node /srv/oneshot/scripts/provision-seed.cjs --env-file /etc/oneshot-solo/solo.env` (`--check` under `--check`). Expected `ok`/`did` lines: credentials (skip, helper present), clone, venv, npm, settings (renders `/srv/erp-solo/hrdb/local_settings.py` with `hrdb_solo` and Redis 20), configjs, logs, database (ok: exists), migrate (`--check` passes: the template is migrated), collectstatic, testuser.
11. Units: install the four files to `/etc/systemd/system/` when changed, `daemon-reload`, `enable oneshot-solo-conductor oneshot-solo-dashboard oneshot-solo-window.timer`; `--start` restarts them (the conductor only inside the window).
12. Verdict: `runuser -u oneshot -- npm run --silent doctor -- --no-probe` in `/srv/oneshot-solo` must print `0 failed`; exit 1 otherwise. (The probe is run by hand once, step D below; it spends subscription turns.)

`docs/SERVER-SETUP.md` — the walkthrough: prerequisites (Oneshot installed), the four commands (clone, script, edit env, script `--start`), the collision table (this plan's Decisions table), day-two commands, the `hrdb_solo` refresh, the first-live-run checklist pointer (HANDOFF.md), and §Rollback.

- [ ] **Step 1: Write `deploy/solo.env.example` and the four units** exactly as specified.
- [ ] **Step 2: Copy `scripts/window.sh`** from `/Users/hassam.azam/Documents/oneshot-wt-deploy/scripts/window.sh`, change `UNIT`, keep the rest byte-identical; `bash -n scripts/window.sh`; `ONESHOT_WINDOW=always scripts/window.sh check; echo $?` → `0`; `ONESHOT_WINDOW=bogus … ; echo $?` → `2`.
- [ ] **Step 3: Write `scripts/setup-server-solo.sh`** with the twelve steps; reuse Oneshot's `load_env`/`cfg`/`is_placeholder`/`ok did due die` helpers verbatim (copy, not source: the two scripts must not depend on each other at run time).
- [ ] **Step 4: Verify offline** — `bash -n`, `shellcheck -x` if available; on the desk `scripts/setup-server-solo.sh --check --env-file deploy/solo.env.example` exits 1 with a `due` for the env placeholders and every prerequisite, and changes nothing (`git status` clean).
- [ ] **Step 5: Write `docs/SERVER-SETUP.md`**; add a line to README §Quick start pointing at it.
- [ ] **Step 6: Commit** — `feat(deploy): Solo on a server beside Oneshot — env example, oneshot-solo-* units, window helper, setup-server-solo.sh, docs`

### Task 7: On the server (operational — after the operator confirms §Riskiest decisions; nothing here is code)

**Files:** none in this repo. Commands below are the deliverable; each has an expected output.

- [ ] **A. GitLab label.** Create `Loop Solo` on project `arbisoft/erp` (UI, or `POST /projects/:id/labels` with the bot token; colour of the operator's choosing). Expected: `npm run doctor` on the desk, with `ONESHOT_PICKUP_LABEL="Loop Solo"` exported, passes the label row.
- [ ] **B. Clone and configure.**
  ```
  sudo git clone -b fable-lead <this repo> /srv/oneshot-solo
  sudo /srv/oneshot-solo/scripts/setup-server-solo.sh          # writes /etc/oneshot-solo/solo.env, stops
  sudo $EDITOR /etc/oneshot-solo/solo.env                       # token, DB password, test login, dashboard token
  sudo /srv/oneshot-solo/scripts/setup-server-solo.sh --check   # expect only "due" lines for things the next run does
  ```
- [ ] **C. Install.** `sudo /srv/oneshot-solo/scripts/setup-server-solo.sh` (no `--start`). Expected: `did created database hrdb_solo (TEMPLATE hrdb_baseline)`, the seed's eleven lines `ok`/`did`, `enabled oneshot-solo-conductor …`, `Server ready.` Check RAM headroom before starting anything: `free -m` while Oneshot has three runs live; if available memory < 3 GB, lower `ONESHOT_CONCURRENCY` to 2 in `/etc/oneshot/oneshot.env` and restart `oneshot-conductor` when nothing is mid-phase (the `evals-on-board` note of 2026-11-18 describes how to tell).
- [ ] **D. Doctor with the probe**, once, by hand: `sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run doctor'` → `0 failed`, Orchestrator section all PASS (15 lines). A `superpowers dir lacks skills` line means step 7 of the script did not run; `orchestrator model claude-fable-5-1 not accepted` means this subscription cannot use Fable from this account — stop and report.
- [ ] **E. Start.** `sudo systemctl start oneshot-solo-dashboard oneshot-solo-window.timer && sudo /srv/oneshot-solo/scripts/window.sh apply`. Expected: `curl -u a:$TOKEN -s -o /dev/null -w '%{http_code}' http://172.30.1.64:8788/` → `200`; `journalctl -u oneshot-solo-conductor -n 20` shows the banner with `labels "Loop" + "Loop Solo"`, `port 8200`, `superpowers /srv/superpowers`, and `tick  no tickets carry the entry label` or `0 claimable`. `sudo ufw allow from 172.30.1.0/24 to any port 8788 proto tcp` if ufw is active.
- [ ] **F. First live ticket.** Pick a small ticket, add `Loop` **and** `Loop Solo` (never `Loop Server`). Watch `/run/<iid>` on :8788 and read it against HANDOFF.md §The first live run. Confirm on the ticket: one `Oneshot claimed this ticket — run r-… (server-1-solo)` note, and that Oneshot's `journalctl -u oneshot-conductor` never mentions that iid. Confirm `psql -l` still lists `hrdb`, `hrdb_baseline`, `hrdb_solo` and only Oneshot's `oneshot_run_*`.
- [ ] **G. Cross-check the other direction.** On a ticket Oneshot is working (`Loop` + `Loop Server`, a live claim note), add `Loop Solo` for one tick and remove it: Solo's log must show `skip #<iid> claimed by run r-… (another conductor)` and no claim note of its own.

### Task 8: Oneshot's phases on Fable (separate, later, on `hassam/server-deploy`)

**Files (in `/Users/hassam.azam/Documents/oneshot-wt-deploy`):**
- Modify: `config/models.json` only.
- Nothing in `config/phases.json` (phases name a **tier**, never a model) and nothing in `src/lib/config.ts` (`modelFor(phase)` at line 883 resolves `overrides[phase.name] ?? phase.tier` through `models.json tiers`).

**What the change is:**

```json
"tiers": { "heavy": "claude-fable-5-1", "standard": "claude-sonnet-5", "light": "claude-haiku-4-5-20251001" }
```

moves the 7 heavy phases (recall is light; research, design, plan, testcases, review, remediate, mr-feedback are heavy; implement, review-fix, verify, base-check, ui-evidence, mr, demo-recording, local-tests-scope are standard) to Fable 5.1. Moving `standard` too would put implement/verify (the two biggest token consumers, 220 and 450 turn caps) on Fable. A per-phase experiment goes in `overrides` (`"plan": "lead"` with a fourth tier `"lead": "claude-fable-5-1"`) without touching the tier the others use.

- [ ] **Step 1:** edit `models.json` (heavy only, first).
- [ ] **Step 2:** `npx tsx --test src/lib/config.test.ts` → PASS (the test suite reads tiers by name, not by model id; confirm with `grep -n opus src/lib/*.test.ts`).
- [ ] **Step 3:** deploy = `git pull` in `/srv/oneshot` and `systemctl restart oneshot-conductor` when nothing is mid-phase; a running phase keeps its session's model, the next phase picks the new one up.
- [ ] **Step 4:** measure before widening: the Sessions/phase rows on the board for the first three Fable-heavy runs against the 2026-11 baselines in `phases.json` `_why_turns` (research median 44 turns, plan ≤ 115, review 70).

**Cost and quota consequence of two Fable-driven harnesses on one plan.** List prices (this skill's model table, cached 2026-11-03): Fable 5.1 $10 in / $50 out per MTok; Opus 5 $5 / $25; Sonnet 5 $2 / $10; Haiku 4.5 $1 / $5. Subscription usage is metered in the same proportion, so per token Fable spends **2× Opus 5 and 5× Sonnet 5**. Oneshot's run on #9174 was about 20.9M weighted tokens over 85 phase records (the `9174-failure-analysis` note); with heavy on Fable that run's heavy phases roughly double in quota terms, and with standard on Fable the whole run does. Solo is cheaper by design — the orchestrator's own share is meant to be "a few percent" (HANDOFF checklist) and the six Solo agents stay on `ONESHOT_STAGE_MODEL=opus` — so **Solo on Fable costs about what Solo on Opus costs plus a few percent**; it is Oneshot's phase move that multiplies spend. The rolling 5-hour and 7-day windows are the account's: with `ONESHOT_CONCURRENCY=3` plus Solo's one session there are up to **four** Claude sessions (and their sub-agents) drawing on the one login at once. Expect `PAUSE-QUOTA` parks to become routine rather than rare; Task 3 keeps Solo from spending a session discovering a park Oneshot already hit. Recommendation: (1) deploy Solo on Fable first and watch the 7-day meter for a week; (2) then move Oneshot's `heavy` tier only, (3) never `standard` without a measured reason, and drop `ONESHOT_CONCURRENCY` to 2 if the weekly limit is hit more than once.

## Rollback (stop Solo without touching Oneshot)

```
sudo systemctl disable --now oneshot-solo-conductor oneshot-solo-dashboard oneshot-solo-window.timer oneshot-solo-window.service
```

That is the whole operational rollback: Oneshot's units, env, databases, worktrees and ports are not referenced by anything Solo installed. A Solo run in flight ends `aborted` (resumable) and its ticket keeps `Loop` + `Loop Solo`; remove `Loop Solo` (or both) so nothing claims it. To remove Solo entirely, in this order: `sudo -u postgres psql -c 'DROP DATABASE hrdb_solo'` (never `hrdb`, `hrdb_baseline` or `oneshot_run_*`); `redis-cli -n 20 flushdb`; `rm -rf /srv/erp-solo-wt /srv/erp-solo /srv/oneshot-solo /etc/oneshot-solo /etc/systemd/system/oneshot-solo-*`; `systemctl daemon-reload`; `ufw delete allow 8788/tcp` if added; delete the `Loop Solo` label. `/srv/superpowers` can stay. Oneshot's `rundb sweep`, `reap`, baseline refresh and board are unaffected throughout because none of them see Solo's names.

## Follow-ups (not in this plan)

- Oneshot reading Solo's park (`ONESHOT_PEER_STATE_DIRS` in Oneshot's `quota.ts` on `hassam/server-deploy`) — the symmetric half of Task 3.
- A Solo view on the oneshot-board (`oneshot_board_solo`, :3101, a collector that reads the handoffs ledger as sessions) — revisit after ten live Solo tickets.
- `hrdb_solo` drift: a `scripts/reset-db.sh` that re-clones from `hrdb_baseline` between runs, if verify's test data starts colliding across tickets.
- Solo dashboard showing the park state (own and peer).

## Riskiest decisions for the operator to confirm

1. **Same `oneshot` user and one shared login, with up to four sessions on one Max plan.** The alternative, a second user with its own login of the same account, isolates nothing the subscription cares about but would let a future second plan be swapped in. Confirm: shared.
2. **`Loop Solo` opt-in label plus Oneshot-format claim notes; Solo keeps `Loop` as its entry label.** The alternative, `labels.entry = "Loop Solo"` in `config/project.json` (no Task 1 code, one label), would make a Solo ticket invisible to anyone filtering the board on `Loop`, and Solo's own exit/blocked swaps would remove `Loop Solo` and leave `Loop` on a finished ticket for Oneshot's scan to find (Oneshot still needs `Loop Server`, so it would not claim, but the board would read wrong). Confirm: `Loop` + `Loop Solo`.
3. **`hrdb_solo` as one long-lived clone of `hrdb_baseline` (no per-run databases) and reuse of Oneshot's `provision-seed.cjs` for `/srv/erp-solo`.** Cheapest path and no Solo code, but the database drifts with every verify and the seed step depends on a file in Oneshot's checkout. The alternative, porting rundb into Solo, is a week of work Solo's design explicitly cut. Confirm: long-lived clone, manual refresh.

## Self-review (done 2026-11-20)

- **Brief coverage:** 1 → Decisions (dashboard, board), Task 4, Task 6. 2 → Decisions table, Task 6 step 4 (collision check). 3 → Decisions (quota), Task 3, Task 8 §Cost. 4 → Decisions (labels, claims), Tasks 1–2, Task 7 F–G. 5 → every row of the Decisions table has a value. 6 → Task 8. 7 → Global Constraints, Task 7 gated on confirmation.
- **Step scan:** Task 2's `foreignOwner` null case was "cannot tell" without saying what the scan does — fixed (do not claim, reason `claims unreadable`). Task 6 step 10 now lists the eleven seed lines expected so a `FAIL` there is recognisable.
- **Names:** `pickupLabel`, `operatorName`, `peerStateDirs`, `quotaParked` return shape, `authorised`/`refusalForBinding` are each defined once and used by that name in Tasks 1–6 and the units.
- **Review Focus:** items 1–5 map to Tasks 2, 3, 4, 1, 2; each named test is in that task's Step 1.
- **Proportion:** no function bodies; the only long block is the env example, which is the deliverable.
