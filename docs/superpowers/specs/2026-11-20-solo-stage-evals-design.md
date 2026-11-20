# Oneshot Solo — an eval for every stage, and two dashboards that say what they are

Date: 2026-11-20. Status: draft for the operator's approval; builder check answered (§5.3, §5.5). Extends
[2026-11-10-solo-fable-orchestrator-design.md](./2026-11-10-solo-fable-orchestrator-design.md)
(the orchestrator, the handoffs, the ledger, the telemetry) and
[2026-11-20-solo-beside-oneshot-server.md](../plans/2026-11-20-solo-beside-oneshot-server.md)
(Solo and oneshot on one server, two dashboards). Changes nothing about the claim, the
worktree, the agents' tools or the merge gate.

## 1. Intent

The operator's words, 2026-11-20: "make sure it has evals for every stage", then "Will it
show on the dashboard", then: make the two dashboards a little different, with a top bar that
says which harness is deterministic and which is not, under a clever name each.

Read as three requirements:

1. Every stage of a Solo run — reproduce, design, plan, each implement step, cases, review,
   verify, MR — is **graded by code the moment its report comes back**, against the contract
   that stage was given, and the grade is recorded with the run. A stage that fails its
   grade is given one chance to repair, with the findings as feedback, before the run goes
   on. Today Solo's only checks are at the end, in `assembleResult` and the merge gate
   (`src/ticket/result.ts`, `src/ticket/merge.ts`): a hollow plan or an empty case list is
   discovered after implement and verify have spent their tokens.
2. The grades **show on Solo's dashboard**: per handoff, per run, and on the index.
3. The two dashboards on the server carry **a name and a one-line character in their top
   bar**, and differ a little in look, so nobody mistakes :8787 for :8788. Oneshot is
   **Score** — a score is written out and played the same way every night: seventeen phases
   in a fixed order, each a fresh session with a fixed schema. Solo is **Jam** — players
   improvising off each other: one Fable orchestrator deciding the next handoff from the
   agents' reports.

Why: an unattended run with `merge.mode: "auto"` has no person between a stage's output and
the next stage's input. The evals are the per-stage honesty check that stands in for one,
the way oneshot's `design-eval` and `verify-eval` do (`src/lib/designeval.ts`,
`src/lib/verifyeval.ts` on `hassam/server-deploy`), and the dashboard is where the operator
reads whether a stage was honest without opening a transcript.

## 2. Goals, non-goals, anti-goals

**Goals**

- One deterministic grader per stage, run by conductor code (no model), recorded one round
  per handoff in `state/runs/<iid>/evals.json`, outside every directory the session can
  write.
- Feedback to the orchestrator as a report line (`eval:`), in the same way `git:` and
  `reviewers:` lines reach it today, so routing stays a line-match and the orchestrator
  judges nothing.
- One repair per failed grade; then the run carries on and the record says `unresolved`.
  The merge gate is unchanged and remains the final word: an unresolved grade is written
  into the MR under its own heading, **Eval notes**, which `solo-mr` does not copy into
  `openFindings`, so it never holds an auto-merge. The operator's rule is no gates and
  straight to merge; the evals are feedback and evidence, not a gate.
- The dashboard shows every grade: a column on the Sessions table, a count in the run
  header, a summary column on the index.
- A top bar on each dashboard: `Jam · non-deterministic · one orchestrator · <host>:<port>`
  on Solo's, `Score · deterministic pipeline · 17 phases · <host>:<port>` on oneshot's, with
  a different accent colour each.

**Non-goals (this round)**

- A model judge. Every check here is structural. A judged rubric for plan and cases
  ("does the plan address criterion 3, not merely cite it?") is a later, flagged addition;
  the operator chose deterministic-only to spend no quota on the shared subscription.
- Shipping evals to the oneshot-board. Solo has no board in this round (the deploy plan).
- Grading the orchestrator itself (turn count, token share). The telemetry already shows it.
- Blocking a run on a failed grade. The only grades that block are the ones that already
  do today through the existing rules: an implement **step** dispatch with no new commit, and
  a report missing the line a routing rule reads (a reproduce with no `verdict:`, a plan
  with no `step` lines, a verify with no counts). Every other check repairs once and carries
  on.

**Anti-goals (a failure even if it works)**

- A grader that can be satisfied by a report line without the file behind it. Every check
  reads the artifact on disk or the git state, and takes the report only as the index.
- A grader that quotes ticket text into the orchestrator's context. Findings name criterion
  numbers, case ids, paths and line counts, never ticket prose (the existing rule: ticket
  text is data and never reaches the orchestrator).
- A second repair. One, like oneshot's `MAX_VERIFY_EVAL_RETRIES = 1`; past it the run goes
  on and the record is the evidence.
- Two different wordings of one rule. The text a grader checks against is the text the
  agent was told (the same `REPORT_ROWS` and file contracts in `src/ticket/prompt.ts`), so a
  finding is never two wordings disagreeing.

## 3. Constraints

- TypeScript on Node ≥ 20 via `tsx`, `node:test`; no new dependency; SDK pinned at
  `0.3.296`.
- `src/lib/*` never imports from `src/ticket/*`. The graders read ledger entries and files,
  so they live in `src/ticket/evals.ts`; the record reader the dashboard uses lives in
  `src/lib/evalsrecord.ts` and reads only the JSON file.
- Hooks stay in-process callbacks (`src/ticket/hooks.ts`), fail open except `handoff-guard`.
- The orchestrator's tools, the agents' tools and the write scopes do not change. The
  record file sits beside `run.json`, which the session cannot write.
- The two dashboards are in two repositories: Solo's `scripts/serve.ts` and
  `src/lib/report.ts` here; oneshot's `scripts/dashboard/page.ts` on `hassam/server-deploy`
  in `/Users/hassam.azam/Documents/oneshot-wt-deploy`. The oneshot change is a separate
  step on that branch and is made only when the operator says to touch it.
- Every task leaves `npm test`, `npm run check` and `npm run hooks:verify` green.

## 4. Approaches considered

**A. Deterministic graders in the conductor, feeding an `eval:` line (chosen).** Each
handoff's report, once the ledger entry is written (`handoffs.onReport`, the PostToolUse
callback in `src/ticket/hooks.ts`), is graded against its stage's contract by reading the
files and git. The verdict is appended to the report the orchestrator reads, as `git:` and
`reviewers:` lines are today, and written to `evals.json`. Costs no model turn. The
orchestrator gets one new routing rule. Fits the existing design exactly: conductor code
around every handoff, the orchestrator routing on lines.

**B. A model judge per stage.** A Haiku or Sonnet session grades each report and artifact
against a rubric. Catches what structure cannot (a plan that cites a criterion and does
not address it). Costs a session per handoff on a subscription already shared by up to
four conductors' sessions, and the judge's own honesty would need checking. Rejected for
this round; the design keeps a seam for it (§5.6).

**C. End-of-run only.** Already exists: `assembleResult` and the merge gate hold a finished
run to its ledger and its files. Too late to be feedback: the tokens are spent. Kept as the
final word; not an answer to "every stage".

## 5. The design

### 5.1 Where a grade happens

`handoffs.onReport(dispatchId, toolResponse)` already parses the agent's report, appends the
`git:` and `reviewers:` facts and writes the ledger entry. The grade joins the facts step:
`gradeHandoff(entry, ctx)` in `src/ticket/evals.ts` returns `EvalRound`, the round is
appended to `evals.json`, and when it fails the lines `eval: failed — <issue>` (one per
issue, at most five) are appended **to the facts** after the `git:` lines, so they reach the
orchestrator's report and the ledger entry alike. `ROUTING_LINE` in `handoffs.ts` gains
`eval:` so a digest rebuilt after a compaction or on a comeback still shows a pending repair
or an unresolved grade, and `solo-mr`, which reads the ledger, sees them without being
told. A passing grade appends nothing: the report the orchestrator reads is unchanged from
today.

Which grader runs is decided from the ledger entry's `agent` and brief: Solo's six by name;
an implement agent by the `agents.implement` map; a reviewer by the `agents.review` list. An
agent that is none of those (none can be dispatched) is not graded.

### 5.2 The record

`state/runs/<iid>/evals.json`:

```json
{ "iid": 9174, "rounds": [
  { "n": 3, "agent": "solo-plan", "stage": "plan", "attempt": 0, "at": "2026-11-20T10:12:03Z",
    "pass": false, "issues": [ { "kind": "criterion-uncovered", "detail": "criterion 4 is cited by no step" } ],
    "repaired": false, "unresolved": false },
  { "n": 4, "agent": "solo-plan", "stage": "plan", "attempt": 1, "at": "…", "pass": true, "issues": [], "repaired": true, "unresolved": false }
] }
```

`n` is the ledger entry number. `attempt` is 0 for the stage's first grade and 1 for the
grade of its repair. `repaired` is true on the attempt-1 round when the repair passed;
`unresolved` is true on the attempt-1 round when it did not. A stage dispatched again for
another reason (a review round, a verify fix round, a comeback) starts at attempt 0 again:
the eval grades each dispatch, and the repair budget is per dispatch.

On a comeback the earlier run's `evals.json` is carried with the other artifacts and its
rounds are marked `earlier: true`, as the ledger's are.

### 5.3 The routing rule, and how it meets the rules that exist

One rule added to the orchestrator's sequence (`src/ticket/prompt.ts`, beside the retry
rule for `could not:`):

> A report followed by one or more `eval: failed — …` lines is a stage that did not meet its
> contract. Dispatch the same agent once more, with those lines added to its brief. If the
> second report also carries `eval: failed` lines, carry on as if it had passed; the lines
> go to `solo-mr` for the merge request's **Eval notes** heading, which is not **Left open**.

**One retry per dispatch, never two.** Three retry rules already exist: a report lacking the
line a rule reads, a `could not:` line, and a reviewer whose report is neither findings nor
its clean line. Where an eval check and one of those overlap (`step-report-mismatch` and the
missing-`step`-lines rule, `counts-mismatch` and the missing-counts rule, `verdict-missing`
and the reproduce rule, `report-unparsable` and the reviewer rule), **the existing rule
wins**: it decides retry and block as today, and the eval only records the round. The eval
rule adds behaviour only where no existing rule speaks. The budgets do not stack: the
orchestrator is told that a dispatch is retried at most once for any reason.

**Implement.** A **step** dispatch (brief names `plan step <n>`) with no new commit is the
existing failed handoff: retried once, a second failure finishes `blocked`. Every other
implement issue (`commit-outside-layer`, `subject-mismatch`, `lint-missing`,
`tests-missing`, `tests-failing`) follows the eval rule: repair once, then carry on. A **fix**
dispatch (a finding or a failing case pasted) is graded and recorded but never repaired,
as the existing rule says fix handoffs are never retried; `no-commit` is not an issue for a
fix, because disputing a finding legitimately commits nothing. The conductor tells a step
from a fix by the brief, which is the only channel there is: the handoff-guard already
rewrites every dispatch to carry exactly the agent, description and brief.

**Reproduce.** `verdict-missing` is the existing `could not:`-class retry. `evidence-missing`
and `repro-file-missing` follow the eval rule.

**Recognising a repair.** A dispatch whose brief carries `eval: failed` lines is the repair
of the previous round of that stage: it is graded as attempt 1 and its round carries
`repaired` or `unresolved`. Any other dispatch of the same agent is attempt 0 of a new
round.

### 5.4 The eight graders

Every grader takes the ledger entry, the artifacts directory, the worktree, the base branch
and the ticket's acceptance criteria (§5.5), and returns `issues: { kind, detail }[]`. The
`detail` is one line naming ids, paths, numbers, never ticket prose.

| stage | agent | checks (each a `kind`) |
|---|---|---|
| reproduce | `solo-reproduce` | `verdict-missing` (no `verdict:` line in the set); `evidence-missing` (an `evidence:` file not on disk under artifacts); `repro-file-missing` (`<iid>-repro.md` absent or empty) |
| design | `solo-design` | `design-file-missing`; `heading-missing` (a heading the design contract in `prompt.ts` requires is absent — the list is exported from `prompt.ts` and read by the grader, one source); `criteria-missing` / `criteria-unnumbered` (§5.5) |
| plan | `solo-plan` | `plan-file-missing`; `step-report-mismatch` (the `step <n> \| <layer> \| <title>` lines do not match the file's `## Step <n> — <title>` headings, by count and order — recorded; the existing missing-lines rule decides the retry); `layer-unknown` (a step's `layer:` not in `agents.layers`); `file-unknown` (a path on a step's `files:` line neither in the worktree nor under a pattern of its layer); `criterion-uncovered` (an `AC-<n>` from the design's list on no step's `covers:` line); `migrations-line-missing` |
| implement | `agents.implement[layer]` | `no-commit` (a step handoff whose `git:` lines show no new commit — the existing failed-handoff case, now also recorded); `commit-outside-layer` (a changed path outside the step's layer patterns; test files for that layer are allowed); `subject-mismatch` (a step commit not `step <n>:` / a fix commit not `fix:`); `lint-missing` / `tests-missing` (no `lint:` / `tests:` line); `tests-failing` (a `tests:` line reporting a failure that is not marked pre-existing and no `could not:` line) |
| cases | `solo-cases` | `cases-file-invalid` (`readCaseFile` problems, reused); `count-mismatch` (`cases: <n>` differs from the file); `id-duplicate`; `verdict-premature` (a verdict before verify); `criterion-uncovered` (an `AC-<n>` from the design's list on no case's `covers`) |
| review | each reviewer | `report-unparsable` (neither findings lines nor the clean verdict — recorded; the existing reviewer rule decides the retry); `finding-path-unknown` (a finding's `path` not in `git diff --name-only origin/<base>...HEAD`). A reviewer that was named and never completed is not a per-handoff grade — there is no report to grade — and stays what it is today: `ledgerProblems` at the end |
| verify | `solo-verify` | `verdict-unknown` (a verdict outside pass/fail/blocked/skipped — reused from `readCaseFile`); `orphan-id` (an id in the verify report or file not in the case list before verify); `note-missing` (a case with no note); `screenshot-missing` (a file the verify notes name not on disk); `counts-mismatch` (the `pass: … fail: …` line against the file) |
| mr | `solo-mr` | `result-file-invalid` (`parseResultFile` null, reused); `mr-line-missing`; `left-open-mismatch` (the result file's `openFindings` against the ledger's open `[BLOCKER]` lines — the one `ledgerProblems` check a `solo-mr` repair can fix). The GitLab-side checks (`mrPostCheck`, mergeability) stay where they are, in `outcome` at the end: a grader reads files and git, never the network, and a repair cannot fix "no verify after the last commit" |

Nothing in the last column invents a new rule: every check is a contract an agent is
already told, or a check `result.ts` / `outcome.ts` already makes at the end, moved to the
moment the stage reports.

### 5.5 Acceptance criteria, and the plan file's shape

**The design's list is the authority.** `solo-design` is already told to build the ticket's
**Acceptance criteria** from the description, every comment (criteria are often amended
there) and the attached documents, and plan and cases are already told to map to that
list. The conductor derives nothing from the ticket. Two things are added to contracts the
agents already have, in one place each (`src/ticket/prompt.ts`), and the graders read the
same constants:

- The design's **Acceptance criteria** section is a numbered list whose items are
  `AC-1`, `AC-2`, … in document order. The design grader checks the heading and the
  numbering (`criteria-missing`, `criteria-unnumbered`). A ticket with nothing to list has
  `AC-0 — none stated`, and the plan and cases coverage checks are skipped and record why.
- The plan file's steps have one fixed shape: `## Step <n> — <title>`, then three lines,
  `layer: <layer>`, `files: <path>, <path>`, `covers: AC-<n>, AC-<n>` (or `covers: none` for
  a step that serves no criterion directly, such as a migration). The `writing-plans`
  skill the agent uses shapes the body of each step; these four lines are the index the
  grader and the implement agents read. `cases.json` entries carry `covers: ["AC-3"]` the
  same way.

So a comment that amends a criterion is answered where it is read today — by the design
agent — and the numbers it assigns are the numbers everything downstream cites and every
grader checks. No check parses free prose: `screenshot-missing` reads the paths the verify
notes name in backticks, and `tests-failing` reads the `tests:` line's leading token
(`passed` / `failed` / `pre-existing`), which the implement report contract already fixes.

### 5.6 The judge seam (not built)

`gradeHandoff` returns the deterministic round. A later `judgeHandoff(round, entry)` behind
`ONESHOT_EVAL_JUDGE=1` may add issues of kind `judged-*` from a cheap model's rubric pass;
the record, the routing rule and the dashboard already carry them. Not in this round.

### 5.7 The dashboard

Solo (`src/lib/report.ts`, `scripts/serve.ts`):

- **Sessions table**: an **Eval** column per handoff row: `pass`, `repaired` (attempt 1
  passed), `unresolved`, `—` for the orchestrator row and ungraded agents. Click opens the
  round's issues under the brief and report.
- **Run header**: `evals <passed>/<graded>` beside `guard denials`, and `unresolved <n>`
  when non-zero.
- **Index**: an **Evals** column per run, `<passed>/<graded>` with unresolved in amber.
- **Top bar** (every page): `Jam · non-deterministic · one orchestrator · <host>:<port>`,
  amber accent (`#b7791f` on light, lightened on dark), replacing the plain "Oneshot
  dashboard" heading. The host and port are the bound ones.

Oneshot (`scripts/dashboard/page.ts` on `hassam/server-deploy`, separate step, on the
operator's say-so): the top bar `Score · deterministic pipeline · 17 phases · <host>:<port>`
in a cool blue (`#2b6cb0`), nothing else changed. Seventeen is the count of phases in
`config/phases.json`; the bar reads it from the config at render time so it stays true.

Text sketch of Solo's run page header:

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Jam · non-deterministic · one orchestrator · 172.30.1.64:8788                │
├──────────────────────────────────────────────────────────────────────────────┤
│ #9174  Working Hours Visibility        ● running   attempt 0   2h 14m        │
│ 11 handoffs · orchestrator share 3% · guard denials 0 · evals 9/10 · unresolved 1 │
│                                                                              │
│ Sessions                                                                     │
│  #  agent             model   start  time   turns  tools  in  out  …  Eval   │
│  –  orchestrator      fable   10:01  2h14m  38     11                   —     │
│  1  solo-design       opus    10:02  9m     21     34    …             pass  │
│  2  solo-plan         opus    10:11  7m     18     22    …             repaired │
│  3  backend-agent     …       10:19  22m    61     88    …             pass  │
│  …                                                                           │
│  9  solo-verify       opus    12:01  31m    112    240   …             unresolved │
└──────────────────────────────────────────────────────────────────────────────┘
```

## 6. What is left to the builder

- The exact `EvalRound` TypeScript shape and the reader/writer (`src/lib/evalsrecord.ts`),
  including atomic writes and a malformed-file policy (a record that cannot be read is
  reported as such on the dashboard, never thrown over).
- Exporting the design headings list and the step-line regex from `prompt.ts` so the
  graders and the prompts share one source.
- Reading the design's numbered **Acceptance criteria** list and the plan's step index
  lines (`src/ticket/evals.ts`, with the constants exported from `prompt.ts`).
- How `commit-outside-layer` matches patterns (`agents.layers` globs via the same matcher
  the reviewer selection already uses).
- The dashboard CSS for the amber accent and the Eval column, in the existing inline style.
- Test fixtures: ledger entries and artifact files in the shapes above, one failing case per
  `kind`, plus the pass case per stage, in `src/ticket/evals.test.ts`; the routing rule's
  wording tested in `prompt.test.ts` as the other rules are; the report columns in
  `report.test.ts`.
- The oneshot top-bar change on `hassam/server-deploy` as its own commit, gated on the
  operator.
