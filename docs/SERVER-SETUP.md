# Server setup: Solo beside oneshot

Oneshot Solo runs on the same host as oneshot (172.30.1.64), as the same `oneshot` user,
on the same Claude subscription and the same GitLab bot token, in a tree of its own:
nothing it installs is referenced by anything of oneshot's, and nothing of oneshot's is
written by Solo. One script does it: `scripts/setup-server-solo.sh`. It is idempotent —
every step checks first and does nothing when the host already has it — so re-running it
is always safe, and re-running it is also how you upgrade (`git pull`, then run it again).
`--check` only reports what is missing.

**It requires oneshot to be installed first** (`/srv/oneshot/scripts/setup-server.sh`,
see oneshot's `docs/SERVER-SETUP.md`): the packages, Python 3.12, Node 22, the Claude CLI,
the `oneshot` user, Postgres with the `hrdb_baseline` template, Redis, and the git
credential helper all come from there, and the script refuses when any is missing.

```sh
sudo git clone -b fable-lead <solo repo> /srv/oneshot-solo
sudo /srv/oneshot-solo/scripts/setup-server-solo.sh            # 1st run: writes the env template, stops
sudo $EDITOR /etc/oneshot-solo/solo.env                        # fill in every REPLACE_ME
sudo /srv/oneshot-solo/scripts/setup-server-solo.sh --check    # what the next run will do
sudo /srv/oneshot-solo/scripts/setup-server-solo.sh            # installs everything, enables the units
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run doctor'   # once, with the probe: 0 failed
sudo systemctl start oneshot-solo-board oneshot-solo-window.timer && sudo /srv/oneshot-solo/scripts/window.sh apply
```

Options: `--env-file <path>` (default `/etc/oneshot-solo/solo.env`), `--start` (otherwise
the units are only enabled), `--check`.

## Before you start: the label

Solo works a ticket only when it carries `Oneshot Solo` (`ONESHOT_ENTRY_LABEL`, which replaces
the generic `Loop` on this server); oneshot on the same host is picked up by `Oneshot` the same
way, and a bare `Loop` is nobody's. Create `Oneshot Solo` on the GitLab
project once (Labels page, or `POST /projects/:id/labels` with the bot token); doctor fails
by name until it exists. Never put both opt-in labels on one ticket — if it happens, the
claim note is the backstop: each conductor posts `Oneshot claimed this ticket — run r-…` and
neither claims a ticket the other's live claim is on.

## The env file

`deploy/solo.env.example` lists every key, with the values chosen for this host. It is
copied to `/etc/oneshot-solo/solo.env` (directory 0700, file 0600, owned by `oneshot`) and
installed verbatim as `/srv/oneshot-solo/.env`, which the conductor, the guard hooks and
`scripts/app.cjs` read; systemd reads the same file through `EnvironmentFile=`. Plain
`KEY=value` lines with absolute paths; systemd expands neither `~` nor `$VAR`, and a `#` on
a value's line is part of the value.

## What is Solo's and what is shared

| | oneshot | Solo | shared |
|---|---|---|---|
| checkout | `/srv/oneshot` (`hassam/server-deploy`) | `/srv/oneshot-solo` (`fable-lead`) | |
| env | `/etc/oneshot/oneshot.env`, `board.env` | `/etc/oneshot-solo/solo.env`, `board.env` | |
| user, Claude login, `~/.pgpass`, git credential helper, Playwright cache | | | `oneshot`, `/home/oneshot` |
| ERP seed clone | `/srv/erp` | `/srv/erp-solo` | |
| worktrees | `/srv/erp-wt` | `/srv/erp-solo-wt` | |
| Postgres | `hrdb`, `hrdb_baseline`, `oneshot_run_<iid>_<id>` per run | `hrdb_solo`, one long-lived clone of `hrdb_baseline` | the server, the `oneshot` role |
| Redis | 0 (seed), 1–11 (runs), 15 (local tests) | 20 | the server (`databases 32`) |
| app ports | 8100–8103 / 9100–9103, 8010–8012 / 9010–9012, 8030 / 9030 | 8200 / 9200 | |
| operator UI | `oneshot-board` :3100 (+ `oneshot-board-collector`) | `oneshot-solo-board` :3101: the same board app with `BOARD_FLAVOR=solo`, database `oneshot_board_solo`, top bar `Jam · non-deterministic · one orchestrator · <host>:3101` | the checkout `/srv/oneshot-board` (built by oneshot's setup) and the sign-in (`/login`; board accounts, or the accounts of each harness's `state/dashboard-users.json`) |
| retired dashboards | `oneshot-dashboard` :8787 — removed, nothing listens | `oneshot-solo-dashboard` :8788 — removed, nothing listens | |
| units | `oneshot-conductor`, `oneshot-window.timer` | `oneshot-solo-conductor`, `oneshot-solo-window.timer` | the 01:00 reboot and the `01:10-00:50` window |
| quota park | `/srv/oneshot/state/PAUSE-QUOTA` | `/srv/oneshot-solo/state/PAUSE-QUOTA`, and it reads oneshot's (`ONESHOT_PEER_STATE_DIRS`) | the subscription's limit |

The script's *Collisions with oneshot* step reads `/etc/oneshot/oneshot.env` and refuses a
port, Redis index, path or database name that is oneshot's.

## What the script does, in order

1. **Env file.** Missing: writes the template and stops. Present: every required key set,
   paths absolute, `DB_NAME` a plain identifier that is not `hrdb`, not the baseline, not
   `oneshot_run_*`.
2. **oneshot prerequisites.** User, node, python3.12, claude, psql, redis, oneshot's
   `provision-seed.cjs`, oneshot's git credential helper for the GitLab origin (the same
   bot token answers Solo's sessions' fetches and pushes). Any missing: run oneshot's setup.
3. **Collisions.** Ports (each Django port and its +1000 webpack pair), Redis index, paths,
   database name against oneshot's env; a warning when a port is already listening.
4. **Directories.** `/srv/erp-solo-wt`, `/srv/erp-solo-wt/logs`, `/srv/logs`,
   `/etc/oneshot-solo`; the checkout owned by `oneshot`.
5. **Postgres.** `CREATE DATABASE hrdb_solo OWNER oneshot TEMPLATE hrdb_baseline` when it
   does not exist (the template must exist: oneshot builds it). `~oneshot/.pgpass` has the
   role.
6. **Redis.** Says whether index 20 is empty.
7. **superpowers.** Clones github.com/obra/superpowers into `ONESHOT_SUPERPOWERS_PATH`
   (`/srv/superpowers`) when `skills/brainstorming/SKILL.md` or
   `skills/writing-plans/SKILL.md` is missing. The CLI route (`claude plugin install`) is
   not used: the server's CLI may be the 2.0.77 pin for a CPU without SSE4.2.
8. **`npm ci`** in `/srv/oneshot-solo` when `package-lock.json` changed (a hash stamp in
   `node_modules`); Playwright chromium in the shared cache.
9. **`.env`.** `solo.env` installed as `/srv/oneshot-solo/.env` (0600).
10. **Seed.** `node /srv/oneshot/scripts/provision-seed.cjs --env-file /etc/oneshot-solo/solo.env`:
    clones `/srv/erp-solo`, builds venv and `node_modules`, renders
    `hrdb/local_settings.py` with `hrdb_solo` and Redis 20, `migrate --check` (the template
    is already migrated), `collectstatic`, the test user. Each step prints `ok`, `did` or
    `FAIL` with a fix line.
11. **Solo board.** Needs oneshot's built board checkout (`/srv/oneshot-board`, `ONESHOT_BOARD=1`
    in oneshot's env). Creates `BOARD_DB_NAME` (`oneshot_board_solo`) owned by `DB_USER`, writes
    `/etc/oneshot-solo/board.env` (mode 600: `DATABASE_URL`, `SESSION_SECRET` from
    `BOARD_SESSION_SECRET`, `PORT` from `BOARD_PORT` 3101, `BOARD_FLAVOR=solo`,
    `BOARD_HARNESS_HOME=/srv/oneshot-solo`, `BOARD_HARNESS_ENV_FILE`, `BOARD_DASHBOARD_USERS`,
    `BOARD_API_TOKEN` = `ONESHOT_DASHBOARD_TOKEN`), and applies the board's schema.
12. **systemd.** Installs and enables `oneshot-solo-conductor`, `oneshot-solo-board`,
    `oneshot-solo-window.timer`; `--start` restarts them (the conductor only inside the
    window). It disables and deletes the retired `oneshot-solo-dashboard.service` (:8788).
    **While the host CPU cannot run Fable, the conductor and timer stay disabled by hand**
    (`sudo systemctl disable --now oneshot-solo-conductor oneshot-solo-window.timer` after any run
    of the script without `--check`).
13. **Doctor** without the probe: must print `0 failed`.

Run the probe once by hand afterwards (it spends a few subscription turns):
`sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run doctor'`. The *Orchestrator*
section must be all PASS; `orchestrator model claude-fable-5-1 not accepted` means this
account cannot use Fable — stop and say so.

## The Claude executable on this host

The server's KVM CPU exposes only SSE2, so the Agent SDK's bundled native Claude Code binary
spins forever there (the probe shows no frame at all). `ONESHOT_CLAUDE_BIN=/usr/bin/claude`
in `solo.env` points the SDK at oneshot's pinned CLI 2.0.77 instead, which the SDK drives
without complaint. Leave the key unset on a host whose CPU runs the bundled binary.

## Run window

Same value as oneshot's, applied to Solo's own unit: `ONESHOT_WINDOW=01:10-00:50` in
`solo.env`, `oneshot-solo-window.timer` every ten minutes and two minutes after boot,
`scripts/window.sh apply`. The stop is `SIGTERM`: the conductor stops claiming, withdraws
the session (it ends `aborted`, resumable) and winds up; the run resumes from its journal
on the next scan. The board is not windowed.

## Memory and disk

Solo adds one Django + webpack app (about 1.5–2 GB while it builds), the conductor and the
board (one more `next start`, about 150 MB). On the 15 GB host, check `free -m` while oneshot has three runs live; if
available memory is under 3 GB, lower `ONESHOT_CONCURRENCY` to 2 in `/etc/oneshot/oneshot.env`
and restart `oneshot-conductor` when nothing is mid-phase. Disk: `hrdb_solo` is one
baseline (about 1.1 GB) plus the seed clone with its venv and `node_modules`; worktrees
link those and are small.

## Day two

```sh
sudo systemctl status oneshot-solo-board oneshot-solo-conductor oneshot-solo-window.timer
journalctl -u oneshot-solo-board -f                 # the board, and its feed's failures
journalctl -u oneshot-solo-conductor -f
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run status'
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run --silent board:feed -- runs'   # what the board's index draws
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run reap'          # worktrees whose MR merged
sudo /srv/oneshot-solo/scripts/setup-server-solo.sh --check
curl -u anyone:$ONESHOT_DASHBOARD_TOKEN http://172.30.1.64:3101/api/state
```

**The Solo board** (`http://172.30.1.64:3101`) is Solo's one operator UI. Its home is the runs index
(live first: duration, attempts, turns, handoffs, orchestrator share, evals, tokens, MR), with the
Run box that queues a ticket (`state/queue/`), the queue, and the conductor's state with a *Start
it* button. A run's page is `/run/<iid>` (Solo's report, from `src/lib/report.ts`; `?archived=<iid>-<runId>`
for an archived run), and its files are under `/artifacts/<iid>/<file>`. Everything is read and
done by `scripts/board-feed.ts` in this checkout; the board computes none of it. When the board
code changes, oneshot's setup rebuilds `/srv/oneshot-board`; restart this unit too:
`sudo systemctl restart oneshot-solo-board`.

**Accounts.** People sign in at `http://172.30.1.64:3101/login` with a board account (the Access
page; `cd /srv/oneshot-board/web && set -a && . /etc/oneshot-solo/board.env && npm run user:add -- <name>`
as `oneshot`) or an account of `/srv/oneshot-solo/state/dashboard-users.json` (mode 0600, the
same file format as oneshot's, so copy oneshot's across as root to share one set:
`install -m 0600 -o oneshot -g oneshot /srv/oneshot/state/dashboard-users.json /srv/oneshot-solo/state/dashboard-users.json`),
or manage Solo's own:

```sh
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run --silent dashboard-user -- add <username>'
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run --silent dashboard-user -- remove <username>'
sudo -u oneshot -H bash -c 'cd /srv/oneshot-solo && npm run --silent dashboard-user -- list'
```

The board re-reads the file when it changes, so no restart; a file account gets the role
`BOARD_DASHBOARD_USERS_ROLE` (default `admin`). Sessions last 12 hours and are signed with
`BOARD_SESSION_SECRET` (rotating it signs everyone out); the Solo board's cookie has its own name,
so one browser stays signed in to both boards. Five failed sign-ins lock an account for 15
minutes. Scripts present `ONESHOT_DASHBOARD_TOKEN` as the Basic-auth password.

**Slack and Drive.** Solo has oneshot's operator side effects, read from the same variable
names in `/etc/oneshot-solo/solo.env`: `ONESHOT_ACTION_CHANNEL` (+ `SLACK_BOT_TOKEN`) hears
when a run blocks or hands an MR over unmerged, and when the disk crosses 80 %/90 % (Solo's
alert opens "Solo server disk"; oneshot's "Oneshot server disk"); `ONESHOT_GDRIVE_ROOT` and
`ONESHOT_GDRIVE_CREDENTIALS` give each ticket a Drive folder ([GDRIVE.md](GDRIVE.md)) — point
at oneshot's credential file, never copy it. `npm run doctor` has a "Slack and Drive" section
saying which is on.

**Refreshing `hrdb_solo`.** It is one long-lived database: every verify writes into it and it
drifts from the baseline. When test data starts colliding across tickets, while no Solo run
is live:

```sh
sudo systemctl stop oneshot-solo-conductor
sudo -u postgres psql -c 'DROP DATABASE hrdb_solo' -c 'CREATE DATABASE hrdb_solo OWNER oneshot TEMPLATE hrdb_baseline'
sudo systemctl start oneshot-solo-conductor
```

Never drop `hrdb`, `hrdb_baseline` or any `oneshot_run_*`: those are oneshot's.

**The first live run.** Pick a small ticket, add `Oneshot Solo`, open
`http://172.30.1.64:3101/run/<iid>` and read it against the checklist in
[HANDOFF.md](../HANDOFF.md) §The first live run. On the ticket there must be exactly one
`Oneshot claimed this ticket — run r-… (server-1-solo)` note (posted about
`ONESHOT_CLAIM_SETTLE_MS`, 15 s, before the run starts), and oneshot's
`journalctl -u oneshot-conductor` must never mention that iid.

## Rollback: stop Solo without touching oneshot

```sh
sudo systemctl disable --now oneshot-solo-conductor oneshot-solo-board oneshot-solo-window.timer oneshot-solo-window.service
```

That is the whole operational rollback: no oneshot unit, env file, database, worktree or
port is referenced by anything Solo installed. A run in flight ends `aborted` (resumable);
take `Oneshot Solo` off its ticket so nothing claims it.

**Handing a Solo ticket to oneshot.** A Solo run that finished or blocked posted a note
that ends its claim. An `aborted` run did not: its claim note stays live, and oneshot on
this server (`ONESHOT_PICKUP_ANY_ASSIGNEE=1`) honours another conductor's claim however old
until a note names the run as stopped. So before swapping `Oneshot Solo` for `Oneshot` on
a ticket Solo abandoned, either let Solo finish it (`npm start -- --ticket <iid>`) or post a
comment on the ticket reading `Oneshot stopped: handed to oneshot — run \`r-<the run id>\``
(the run id is on the claim note and in `npm run status`). Without that line oneshot skips
the ticket every tick with `claimed by another conductor`.

To remove Solo entirely, in this order:

```sh
sudo -u postgres psql -c 'DROP DATABASE hrdb_solo'          # never hrdb, hrdb_baseline or oneshot_run_*
sudo -u postgres psql -c 'DROP DATABASE oneshot_board_solo'  # the Solo board's accounts; never oneshot_board
redis-cli -n 20 flushdb
sudo rm -rf /srv/erp-solo-wt /srv/erp-solo /srv/oneshot-solo /etc/oneshot-solo /etc/systemd/system/oneshot-solo-*
sudo systemctl daemon-reload
```

Delete the `Oneshot Solo` label when nothing needs it. `/srv/superpowers` can stay.
