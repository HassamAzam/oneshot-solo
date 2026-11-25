# Handoff — running Oneshot Solo

Takes a GitLab ticket from `Loop` to an open MR, handed to the team for review, with nobody
watching: one conductor whose watcher queues labelled tickets and whose worker runs them one
at a time, one orchestrator session per ticket that hands the work to agents. The run ends
at the open MR; merging and deploying stay a person's job. [README.md](README.md) explains the design; this page is how to operate it.

## Standing authorization

A ticket labelled `Loop` is the operator's instruction to run it. A run writes to GitLab —
the branch, the MR, labels and a note. It never merges: the run ends when the MR is open,
the ticket `In Review`. Labelling the ticket is the consent to all of that: `Loop` is the
consent.
Whoever operates Solo, a person or an agent working from this page, preflights with
`npm run doctor`, launches, and reports; no menu of options goes to anyone first.

A human is asked only for what this page does not cover: a destructive action (deleting
data, rewriting published history, changing someone's credentials), or a change to any
system other than the GitLab project `GITLAB_REPO_URL` names and this repo. A run that stops
at `Needs Human` is not one of those: read the ticket note, fix the cause, carry on.

## Set it up on a new machine

1. **VPN.** GitLab is on a FortiClient-gated subnet; connect it. If `npm install` then
   hangs on `ETIMEDOUT` while `curl` to the registry works, Node is resolving to IPv6 the
   VPN black-holes: `NODE_OPTIONS="--require $PWD/scripts/ipv4-dns.cjs" npm install`.
2. **Sign in as yourself.** `claude login`. The session bills to whoever is signed in;
   `npm run doctor` prints the account's email under *Claude auth*.
3. **Superpowers.** `claude plugin install superpowers`. Boot refuses without it: Solo links
   its `brainstorming` and `writing-plans` skills into the agents that use them (the plugin
   itself is never loaded into a session).
4. **Your clone of the project**, at the default `~/Documents/<name>` unless `.env` says
   otherwise: `git clone git@gitlab.arbisoft.com:arbisoft/erp.git ~/Documents/erp`. It must
   be installed (venv, `node_modules`, `collectstatic` done) — worktrees borrow from it.
5. **Solo itself:**

   ```sh
   git clone <this repo> ~/Documents/oneshot-solo && cd ~/Documents/oneshot-solo
   npm install
   npm run setup      # GITLAB_REPO_URL, token, clone path, optional test login → .env (0600)
   npm run doctor     # must end "0 failed"; the probe sessions spend a few turns
   ```

   Rather keep the token out of the repo? `npm run token:set` writes
   `~/.config/oneshot/gitlab-token` (0600) and doctor stops warning about `.env`.

## Run it

```sh
npm start                        # watch the board; one ticket at a time
npm start -- --ticket 8420       # exactly this ticket, then exit
npm start -- --once              # one watcher tick, one worker take, awaited, exit
```

Label a ticket `Loop` and the next watcher tick (≤ 60 s) queues it, and the worker runs it
when it reaches the head of the queue (one ticket at a time), unless it carries `Merged`,
`In Review` or `Needs Human`, is assigned to someone other than this desk's GitLab user, was
blocked less than 30 minutes ago, or `ONESHOT_PICKUP_LABEL` is set and the ticket does not
also carry that label. One conductor per checkout: a second `npm start`
refuses while `state/conductor.pid` is alive.

Or with no command at all: `npm run dashboard`, type the ticket number into the box at the
top and press **Run**. That queues it (`state/queue/<iid>.json`), and the worker runs it
exactly as `--ticket` would — no `Loop` label needed — ahead of the labelled tickets in the
queue, one at a time, never while a run is live. The page says whether the conductor is running and
starts it when it is not (detached, output in `state/conductor.log`; stop it with
`kill $(cat state/conductor.pid)`). The run in flight is listed first, marked `● running`.

## Read it

```sh
npm run status                   # every run, one line each
npm run dashboard                # http://localhost:8787 — click a ticket
npm run report -- 8420           # one run as a single HTML file
```

`state/runs/<iid>/` holds `run.json`, the transcripts (`transcripts/ticket-lap<n>.jsonl`)
and, under `artifacts/`, what the run wrote: `<iid>-ticket.md` (the ticket, written by the
conductor for the agents to read), `<iid>-repro.md` (Bug runs), `<iid>-design.md`,
`<iid>-plan.md`, `cases.json`, `<iid>-verify.md`, `<iid>-handoffs.md` (the ledger: every
handoff that started, in order, with its brief, its report and how it ended — `completed`,
`failed` when the tool call errored, `interrupted` when the session ended first),
`<iid>-result.json` (written by `solo-mr`) and screenshots.
Each attempt's page has a **Sessions** table with one row per session, orchestrator and
handoffs, and a handoff row opens to its brief and report.
The ticket note says how it ended: "Oneshot Solo is done with this ticket: !N is ready for
review…" (with **Look at this before merging** when the readiness check found something),
or "Oneshot stopped: **<why>**".

## The three things that stop a run

| what you see | what it is | what to do |
|---|---|---|
| `Needs Human` on the ticket, journal `blocked` | the orchestrator finished `blocked` with an agent's own line as the reason, hit `[ACTION REQUIRED]`, ran out of turns without an MR, or the machinery failed twice | read the note's reason, fix it (ticket text, environment, config), then swap `Needs Human` back for `Loop` or `npm start -- --ticket <iid>` |
| `parked after a subscription usage limit until …` in the log; `state/PAUSE-QUOTA` | the subscription hit its limit; the run ended `aborted` | nothing. It clears at the reset time and the ticket resumes from its journal on the next tick |
| `GitLab unreachable — network breaker OPEN`, then `tick  holding — network …` in the log; `state/PAUSE-NETWORK` | GitLab unreachable — almost always the VPN | reconnect. The breaker probes with backoff and resumes by itself |
| `worker paused (state/PAUSE): the API refused the session: …` in the log, a `paused` alert | the API refused a session for a reason that is the machine's or the account's — an outdated Claude Code (`claude_code_version_too_old`), a refused login, billing — or two tickets in a row were blocked by an API error | fix the machine (update Claude Code, sign in), then `rm state/PAUSE`; the ticket that was running is at the head of the queue and resumes |

Your own brakes: `touch state/PAUSE` and Ctrl-C. A pause stops claiming, and in a run in
flight it denies every tool with side effects: the agent at work reports that it could not
go on, the orchestrator tries it once more and then finishes `blocked`, and the ticket lands
on `Needs Human`. `rm state/PAUSE` lets the conductor claim again but does not restart that
run; send the ticket back to `Loop` and it runs again from scratch. Ctrl-C once withdraws
the session, which ends `aborted`, and puts its ticket back at the head of the queue; twice exits now, and the
run is resumed on the next boot.
A handed-off run removes its own worktree; `npm run reap` removes the rest whose MR merged.

## Sending a ticket back

Swap `Needs Human` or `In Review` for `Loop` and the ticket runs again **from scratch**: a
fresh branch cut from the base branch (stamped with the run id when an earlier run or a
branch of that name exists), empty artifacts, and no digest of the earlier run. The earlier
run's branch and MR are left as they are; close the old MR yourself if the new one replaces
it. Whatever the ticket's description or comments say about earlier work — an MR, a branch —
is background the agents may read, never work they continue, so edit the ticket first if
the reason it came back is in it. Only the same run, interrupted (Ctrl-C, a quota park, a
dead conductor), resumes where it was.

## The first live run

No ticket has run live on the orchestrator yet. A run never merges: it ends at the open MR,
`In Review`, and the team merges on GitLab.
Pick a small ticket for the first one, then read it against the checklist below:

```sh
npm run doctor                     # 0 failed, the Orchestrator section all PASS
npm start -- --ticket <small iid>
npm run dashboard                  # open /run/<iid>
```

Check, on that page and the ticket:

- [ ] **The orchestrator's row is small** — a few percent of the run's weighted tokens
      (the header's orchestrator share, and `orch%` in `npm run status`).
- [ ] **Every handoff row has exact tokens** — no `~` on any count. A `~` means that
      session's transcript could not be read or was incomplete.
- [ ] **The rows add up** — the total is unmarked and equals the **SDK total** row under
      it, and *other* (compaction and the CLI's helper calls) is small. A `~` on the total
      with the two rows differing means a row is over-counted.
- [ ] **One commit per plan step** — one `step <n>:` commit per implement handoff, visible
      as `git:` lines in the ledger (`<iid>-handoffs.md`, linked from the page).
- [ ] **Reviewers dispatched together** — the review rows start within the same second.
- [ ] **Guard denials 0** — the header count. A denial is a dispatch the guard refused.
      A refused dispatch never started, so it is not in the ledger: open the attempt's
      transcript on the run page and read the refused `Agent` call and the guard's reason.
- [ ] **Evals all pass or repaired** — the header's `evals` count equals its graded count and
      shows no `unresolved`; an unresolved grade is under **Eval notes** on the MR and the
      ticket note, and the row's findings open under the handoff on the run page.
- [ ] **MR post-check clean** — the MR targets the base branch, its title has no
      `feat:`-style prefix, and its description carries `[closes <issue url>]`. A problem
      here is named in the ticket note. Draft or not is left as the session opened it.
- [ ] **Hand-off** — the ticket is `In Review` without the entry label, and the note reads
      "Oneshot Solo is done with this ticket: !N is ready for review…"; anything under
      **Look at this before merging** is a finding to read against the run. The run's
      Django and webpack are gone, and so is its worktree (unless the log says commits were
      not on GitLab).

## If the orchestrator probe fails

`npm run doctor`'s *Orchestrator* section first checks that the superpowers plugin
directory holds the two skills Solo links in. Unless you pass `--no-probe` it then runs one
real short session built from a run's own options on Haiku, with a probe agent, a run's
own callbacks around the dispatch writing to a scratch ledger, and one dispatch outside the
roster; then one turn on the orchestrator's model. It spends subscription turns. A probe
with a failing line keeps its frames, its ledger and the transcript paths it recorded in a
temporary directory and prints the path. Each failing line, as doctor prints it, and what
it means:

| line | what it means |
|---|---|
| `superpowers not installed` / `superpowers dir lacks skills` | the plugin directory is missing or lacks `skills/brainstorming/SKILL.md` or `skills/writing-plans/SKILL.md`; the probes are skipped |
| `probe session did not finish` | the session errored or did not finish within three minutes; the detail has the error and the CLI's stderr. Check `claude login` and the network |
| `orchestrator not verified` | the probe session emitted no init frame, so nothing could be checked. Read the line above it |
| `main thread holds tools beyond dispatch` | the tools list is not being honoured and the orchestrator could do work itself. `npm install` for the pinned SDK |
| `main thread has no dispatch tool` | the orchestrator cannot hand anything off |
| `MCP servers other than gitlab in the session` | `strictMcpConfig` is not being honoured. (A WARN, `the session holds no MCP server`, means no GitLab token reached it, so `solo-mr` could not open the merge request) |
| `no dispatch came back` | the orchestrator never handed off to the probe agent, or the hand-off was refused |
| `the dispatch ran in the background` | the guard's rewrite to a blocking call did not apply, and a run would settle before its agents finish. Run `npm run hooks:verify` |
| `the agent's own tool did not run` | an agent dispatched from the restricted main thread lost its own tools |
| `brainstorming preload not verified` | no heading could be read from the plugin's `brainstorming/SKILL.md`, so the preload could not be compared |
| `brainstorming was not preloaded into the agent` | the agent did not recite the skill file's first and last heading. Check that `.claude/skills/brainstorming` links into the plugin directory (the conductor re-composes `.claude` at boot) |
| `agent facts did not reach the agent` | the agent did not give back the marker the conductor injected as it started, so an agent in a run would start without the run's facts or its report contract. Check the SubagentStart callback in `src/ticket/hooks.ts`; the line carries what the agent answered |
| `after-facts did not reach the orchestrator` | the orchestrator's result did not carry the marker handed back with the agent's report, so in a run it would see no `git:` or `reviewers:` line and read every implement step as failed. Check the PostToolUse callback on the dispatch tool in `src/ticket/hooks.ts` |
| `the ledger entry was not written from the dispatch's response` | the scratch ledger does not hold exactly one `completed` entry for the probe agent with a report: the dispatch tool's response is no longer in the shape `src/ticket/handoffs.ts` reads, or a refused dispatch was recorded. A finished run could not be confirmed from such a ledger, and its hand-off note would say so |
| `the transcript paths were not named` | the hook payloads did not carry the session's or the agent's transcript path, or the file is not on disk, so every row of the Sessions table would be an estimate (`~`) |
| `a dispatch outside the roster was not refused` | the allowlist or the guard let an unlisted agent through, or the probe never tried |
| `no structured result` | the orchestrator settled without its structured result |
| `orchestrator model <model> not accepted` | the configured model is not accepted: set `ONESHOT_MODEL` to one this account can use |

If the plugin directory is not found, set `ONESHOT_SUPERPOWERS_PATH` to it (the one holding
`skills/brainstorming/SKILL.md`).

Outside the probe, doctor's *Config* section fails with `roster agent '<name>' has no agent
file the session will load` when `config/project.json` names an agent that has no
`context/agents/<name>.md`, whose file names itself differently, or that Solo keeps out of
the session. A dispatch to it would fail mid-run.

## Status (2026-11-11)

- **Tests:** `npm test` 426/426; `bash scripts/verify-hooks.sh` 196 hook cases, 0 failed;
  `npm run check` clean.
- **Orchestrator probe:** passed all 15 lines on this desk on 2026-11-11 (CLI 2.1.296), the
  four that exercise the callbacks around a handoff among them. No ticket has run live on
  the orchestrator yet.
- **The run ends at the open MR** (2026-11-24): Solo never merges; `In Review`, a complete
  note, the app and worktree freed. `ONESHOT_MERGE` and `merge.mode` are gone.
- **The first live run** is the ticket number typed into the dashboard, or
  `npm start -- --ticket <small iid>`. Read it against the checklist under *The first live
  run*, above.
- **Rotate the GitLab token** if the implementation transcripts are ever shared.
