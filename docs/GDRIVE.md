# Google Drive ticket folders

Oneshot Solo can keep one Google Drive folder per ticket, holding everything a
run produces, so the team has one place to browse per ticket — like a
Confluence space beside the GitLab issue. GitLab notes stay the timeline; the
Drive folder is the shelf. It is **off by default**.

The module is oneshot's (`src/lib/gdrive.ts`, `drivesync.ts`, `drivepack.ts`),
with the file mapping rewritten for what a Solo run leaves behind. The two
harnesses use the same root folder, the same credential and the same Drive
properties, so a ticket both have run shares one folder, and the README says
which harness wrote the current contents.

## What the folder holds

Under the configured root, one folder per ticket named `<iid> — <title>` (the
folder's description is the full GitLab issue URL):

| File | From | Format |
|---|---|---|
| `00 README` | the run journal | Google Doc: "Run by: Oneshot Solo", issue URL, MR URL, branch, how the run ended, the attempts table, contents |
| `01 Ticket` | `<iid>-ticket.md` | Google Doc — the ticket as the orchestrator read it |
| `02 Reproduction` | `<iid>-repro.md` | Google Doc |
| `03 Design` | `<iid>-design.md` | Google Doc |
| `04 Plan` | `<iid>-plan.md` | Google Doc |
| `05 Test cases` | `cases.json` | Google Sheet: ID, Title, Passes, Blast, Precondition, Steps, Expected, Verdict, Note |
| `06 Verification` | `<iid>-verify.md` | Google Doc |
| `07 Result` | `<iid>-result.json` | Google Doc: summary, assumptions, regressions, open findings, eval notes |
| `08 Handoffs` | `<iid>-handoffs.md` | Google Doc — the orchestrator's ledger: every brief, report and the facts added |
| `09 Stage evals` | `evals.json` | Google Doc: a line per grading round, the issues under each |
| `09 Stage evals (raw).json` | `evals.json` | the record as written, every round and issue |
| `10 Demo — screenshots.pdf` | the `.png`/`.jpg` files in `artifacts/` | PDF: a cover, then one screenshot per page, captioned by its case when the file name opens with the case id (`C1-pass.png`) |
| `Screenshots/` | the same images | the individual files |
| `Files/` | every other file in `artifacts/`, subfolders included (test data, timings, recordings) | as-is; dotfiles skipped; a file over 100 MB is named in the README as skipped |

An artifact the run never wrote has no file; the README lists what is there. For a run
handed off at the open MR it says "!N handed over for review; merging is the team's call"
and lists, under **Look at this before merging**, what the readiness check found.
The run report (`report.html`) and the transcripts are not uploaded: they hold
full session content and stay on the desk.

Every run of a ticket starts from scratch, but they share the folder: a file the new run
writes again replaces the earlier one in place (Drive keeps the old content as a revision),
and a file only an earlier run wrote — an old screenshot, an old `Files/` entry — is left
where it is. A pass never deletes or moves anything.

## The ticket index

Beside the ticket folders, the root holds one spreadsheet, **Oneshot ticket
index**, with a row per ticket — oneshot's sheet, with oneshot's columns:

| Ticket | Title | Status | Current phase | Last updated | Plan | Research | Test cases | Demo PDF | Demo video | MR | Drive folder |
|---|---|---|---|---|---|---|---|---|---|---|---|

Solo writes **Current phase** as `solo · attempt <n>` and leaves **Research**
and **Demo video** blank (it has no counterpart of either). A ticket's row is
found by its issue URL, so a re-run — by either harness — rewrites it rather
than adding a second one. A pass with nothing new writes nothing. The index is
updated by the same pass as the folder, in its own `try`: if Sheets refuses,
the folder still syncs and a `drive: ticket index not updated` warning is logged.

## How it updates

Solo has one session per ticket, so the conductor syncs **once, when the run
ends** (`src/ticket/run.ts`, for a run handed off at the open MR or blocked; an aborted run
is resumable and syncs when it finally ends). `npm run drive:sync -- <iid>`
does the same pass by hand.

It reconciles rather than queues: the pass maps the artifacts to files
(`src/lib/drivepack.ts`), hashes each one, and uploads only what changed since
the hash recorded in `run.json` under `drive`. A changed file is replaced in
place — same file, same link, and Drive keeps the old content as a revision.
The PDF is rebuilt only when a screenshot or caption changes.

Files are found by Drive `appProperties` (`oneshotTicket = <project>:<iid>` on
the folder, `oneshotKey` on each file), not by name. A ticket's second run
starts with a fresh journal and still finds the same folder and files, and a
title change renames the folder instead of making a new one. A file someone
deleted by hand is recreated on the next pass. The keys Solo shares with
oneshot (`readme`, `plan`, `testcases`, `demo-pdf`) point at the same Drive
files, so on a ticket both ran the later run's plan replaces the earlier one's.

Edits made by hand to the Docs are overwritten the next time that artifact
changes. Comment on them instead.

Drive failures never fail or block a run. Each is logged as a `drive:` warning
and the pass moves on; after three consecutive failures (a bad credential fails
every call alike) the pass stops and the next one tries again. Under `DRY_RUN`
nothing is uploaded.

## Setup

Same two ways in as oneshot, told apart by the credential file. On the server
Solo points at oneshot's credential and root, so nothing is created twice:

```
ONESHOT_GDRIVE_ROOT=<oneshot's root folder id>
ONESHOT_GDRIVE_CREDENTIALS=/etc/oneshot/gdrive-user.json
```

(`/etc/oneshot/gdrive-user.json` is readable by the `oneshot` user, which both
harnesses run as.)

### Option B — your own sign-in, `drive.file` scope

1. In Google Cloud, enable the **Google Drive API** and the **Google Sheets
   API** (both free, no billing). On the **OAuth consent screen**, choose user
   type **Internal** and add the scope `.../auth/drive.file`. Under
   **Credentials**, create an **OAuth client ID** of type **Desktop app** and
   download its JSON.
2. On a machine with a browser, sign in once:

   ```bash
   npm run drive:login -- --client ~/Downloads/client_secret.json --out ~/.config/oneshot/gdrive-user.json
   ```

   It opens Google's consent page, saves the refresh token to `--out` with
   mode 600, creates a root folder "Oneshot tickets" at the top of your My
   Drive (`--root-name` to change it), and prints the two `.env` lines. On a
   server with no browser, add `--no-browser`: it prints the sign-in address;
   open it on your Mac, allow access, and paste back the whole address the
   browser lands on. Your password only ever goes to Google's own page.
3. Put those two lines in `.env` (on the server, in `/etc/oneshot-solo/solo.env`).

### Option A — service account

1. In a Google Cloud project, enable the **Google Drive API** and the **Google
   Sheets API**, create a **service account**, and create a **JSON key** for it.
2. Pick (or create) the root folder **inside a Shared Drive** (a service account
   has no storage of its own), and share that one folder with the account as
   **Contributor**. No domain-wide delegation.
3. Put the key on the desk, readable only by the conductor's user
   (`install -m 600 /path/to/key.json ~/.config/oneshot/gdrive-sa.json`), and
   set `ONESHOT_GDRIVE_ROOT` to the folder id and `ONESHOT_GDRIVE_CREDENTIALS`
   to that path.

### Check it, and backfill

```bash
npm run drive:sync -- 8888
```

With no iid it walks every run under `state/runs/`. It prints each folder's
link and is safe to repeat. `npm run doctor` reports whether Drive is on and
whether the credential file is readable.

The PDF is printed by Playwright's Chromium, which the desk already has for
verify. If it cannot launch, the PDF is skipped with a warning and everything
else still uploads.

## Implementation map

- `src/lib/drivepack.ts` — pure: folder name, file mapping, the cases CSV, the
  result / evals / README markdown, and the PDF page HTML. Tested in
  `drivepack.test.ts`.
- `src/lib/gdrive.ts` — the Drive REST client (oneshot's, unchanged).
- `src/lib/drivesync.ts` — the reconcile pass, `packInputFor` over
  `state/runs/<iid>/`, the PDF build and the `journal.drive` ledger. Tested in
  `drivesync.test.ts`.
- `scripts/drive-sync.ts` — `npm run drive:sync`.
- `scripts/drive-login.ts` — `npm run drive:login`, the one-time sign-in for option B.
