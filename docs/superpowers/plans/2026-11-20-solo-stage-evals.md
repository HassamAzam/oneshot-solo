# Solo Stage Evals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Grade every Solo stage by conductor code the moment its report comes back, feed a failed grade to the orchestrator once as `eval:` lines, record every round in `state/runs/<iid>/evals.json`, and show the grades and a named top bar on the dashboard.

**Architecture:** A pure grader module (`src/ticket/evals.ts`) maps a ledger entry to a stage and checks the stage's files, git and report lines against the same constants the prompts are built from (`src/ticket/prompt.ts`). The ledger's `record` step (`src/ticket/handoffs.ts`) calls it after computing the git facts, appends `eval: failed — …` lines to the facts, and writes the round through `src/lib/evalsrecord.ts`. The dashboard (`src/lib/report.ts`, `scripts/serve.ts`) reads `evals.json` and joins rounds to Sessions rows by ledger number.

**Tech Stack:** TypeScript on Node ≥ 20 via `tsx`; `node:test`; no new dependency; SDK pinned `0.3.296`.

**Spec:** [docs/superpowers/specs/2026-11-20-solo-stage-evals-design.md](../specs/2026-11-20-solo-stage-evals-design.md). Read §5.3 (routing and retry precedence), §5.4 (the grader table) and §5.5 (criteria and the plan step index) before any task; this plan quotes their values and does not restate their reasons.

## Global Constraints

- `src/lib/*` never imports from `src/ticket/*`: the record reader/writer lives in `src/lib/evalsrecord.ts` and knows only JSON; the graders live in `src/ticket/evals.ts`.
- No model is called by any grader. No grader calls GitLab or the network. Graders read files under the artifacts dir and the worktree, and run `git` in the worktree only.
- Finding `detail` strings name ids, paths, `AC-<n>` numbers and counts; never ticket prose.
- A passing grade appends nothing to the report; a failing grade appends at most five `eval: failed — <detail>` lines.
- One retry per dispatch, never two (spec §5.3): the existing retry rules win where they overlap an eval check.
- An unresolved grade never enters `openFindings`; it goes under the MR's **Eval notes** heading.
- Record file: `state/runs/<iid>/evals.json`, beside `run.json`, outside every session write scope. Atomic writes (write `.tmp`, rename).
- Dashboard identity constants: Solo `name: 'Jam'`, `character: 'non-deterministic · one orchestrator'`, accent `#b7791f`; oneshot `name: 'Score'`, `character: 'deterministic pipeline · <n> phases'` (n read from `config/phases.json`), accent `#2b6cb0`. The names are placeholders the operator may change; each is one constant.
- Every task leaves `npm test`, `npm run check` and `npm run hooks:verify` green; commit after each task on `fable-lead`; never push.

## Review Focus

1. **A ledger write that fails mid-grade** (disk full, directory gone): the callback must still return the facts and never throw into the SDK hook. → Task 4.
2. **A design file whose Acceptance criteria list is numbered `1.`, `2.` instead of `AC-1`, `AC-2`**: the design grade fails `criteria-unnumbered` with the line numbers, and plan/cases coverage checks are skipped with `criteria: unreadable`, not run against an empty list that passes everything. → Task 3.
3. **A fix dispatch that commits nothing because it disputes the finding**: graded, recorded, no `no-commit` issue, no `eval:` lines. → Task 3.
4. **A reviewer report that is the clean line in a slightly different case or dash** (`Clean —` vs `Clean -`): `CLEAN_VERDICT` already accepts both; the grader must reuse it, not re-match. → Task 3.
5. **An `evals.json` that is malformed** (a crash mid-write before this plan's atomic writes existed, or a hand edit): the dashboard shows `evals: unreadable` and renders the rest of the page. → Task 1 and Task 6.

---

### Task 1: The record — `src/lib/evalsrecord.ts`

**Files:**
- Create: `src/lib/evalsrecord.ts`
- Create: `src/lib/evalsrecord.test.ts`
- Modify: `src/lib/config.ts` (one line beside `runDir`)

**Interfaces:**
- Produces:
  ```ts
  export const EVALS_FILE = 'evals.json';
  export type EvalStage = 'reproduce' | 'design' | 'plan' | 'implement' | 'cases' | 'review' | 'verify' | 'mr';
  export interface EvalIssue { kind: string; detail: string }
  export interface EvalRound {
    n: number; agent: string; stage: EvalStage; attempt: 0 | 1; at: string;
    pass: boolean; issues: EvalIssue[]; repaired: boolean; unresolved: boolean;
    /** Set on rounds carried from an earlier run of the ticket. */
    earlier?: true;
    /** Why a coverage check was skipped, e.g. 'criteria: none' | 'criteria: unreadable'. */
    skipped?: string[];
  }
  export interface EvalRecord { iid: number; rounds: EvalRound[] }
  export function evalsPath(runDir: string): string;                       // join(runDir, EVALS_FILE)
  export function readEvals(runDir: string): EvalRecord | 'unreadable' | null;  // null when absent
  export function appendRound(runDir: string, iid: number, round: EvalRound): void;  // atomic; creates the file
  export interface EvalsSummary { graded: number; passed: number; repaired: number; unresolved: number }
  export function summarise(rounds: EvalRound[]): EvalsSummary;
  export function verdictOf(roundsForN: EvalRound[]): 'pass' | 'repaired' | 'unresolved' | 'failed' | null;
  ```
  `summarise` counts one per **stage dispatch** (the attempt-0 round and its attempt-1 round are one graded item): `passed` = attempt-0 pass; `repaired` = attempt-1 pass; `unresolved` = attempt-1 fail; an attempt-0 fail with no attempt-1 yet counts in `graded` only. `verdictOf` gives the Sessions cell for the rounds of one ledger `n`: `pass`, `repaired`, `unresolved`, or `failed` (attempt 0 failed, repair pending).
- Modify `config.ts`: `export function evalsFile(iid: number): string { return join(runDir(iid), 'evals.json'); }`.

- [ ] **Step 1: Write the failing tests** in `src/lib/evalsrecord.test.ts` (use `test-scratch-home.js` first import): `readEvals` null when absent; `appendRound` twice yields two rounds in order and a parseable file; a file containing `{not json` reads as `'unreadable'`; `summarise` on `[pass(n=1), fail(n=2,a0), pass(n=3,a1,repaired), fail(n=4,a0), fail(n=5,a1,unresolved)]` → `{ graded: 3, passed: 1, repaired: 1, unresolved: 1 }` (n=2/3 are one item, n=4/5 are one item — pair by `agent`+`stage` adjacency: an attempt-1 round pairs with the nearest preceding attempt-0 round of the same stage); `verdictOf` for each shape.
- [ ] **Step 2: Run, expect FAIL** — `npx tsx --test src/lib/evalsrecord.test.ts` → module not found.
- [ ] **Step 3: Implement** the module and the `config.ts` line. Atomic write: `writeFileSync(tmp)` then `renameSync(tmp, file)`.
- [ ] **Step 4: Run, expect PASS**; `npm run check`.
- [ ] **Step 5: Commit** — `feat(evals): the per-run evals record — rounds, atomic append, summary`

### Task 2: The contracts the graders check — `src/ticket/prompt.ts`

**Files:**
- Modify: `src/ticket/prompt.ts` (design prompt ~line 150–160; `PLAN_RULES` ~261; cases file contract ~346–350; `REPORT_ROWS`/`IMPLEMENT_REPORT` ~1065–1070; orchestrator rules ~735–760; `MR` prompt ~980–1015)
- Test: `src/ticket/prompt.test.ts`

**Interfaces (exported constants the graders consume in Task 3):**
```ts
export const DESIGN_HEADINGS = ['Acceptance criteria', 'Code path', 'UI path', 'Blast radius', 'Unknowns'] as const;
export const CRITERION_RE = /^\s*(?:[-*]|\d+\.)\s*(AC-\d+)\b/;        // one list item of the design's Acceptance criteria section
export const NO_CRITERIA = 'AC-0 — none stated';
export const STEP_HEADING_RE = /^## Step (\d+) — (.+)$/;
export const STEP_INDEX_LINES = ['layer', 'files', 'covers'] as const;  // `layer: <layer>` · `files: a, b` · `covers: AC-1, AC-2 | none`
export const TESTS_LINE_RE = /^tests:\s*(passed|failed|pre-existing)\b/i;
export const EVAL_FAILED_PREFIX = 'eval: failed — ';
export const EVAL_NOTES_HEADING = 'Eval notes';
```
Contract text added (exact copy the spec fixes; the builder places each in the prompt it belongs to):
- Design: "Your **Acceptance criteria** section is a numbered list whose items begin `AC-1`, `AC-2`, … in document order; a ticket that states none has the single item `AC-0 — none stated`."
- Plan: "Every step is `## Step <n> — <title>` followed by three lines before anything else: `layer: <layer>`, `files: <path>, <path>`, `covers: AC-<n>, AC-<n>` (or `covers: none`). The `writing-plans` skill shapes the rest of the step."
- Cases: each case object also carries `covers`, an array of `AC-<n>` strings from the design's list (`[]` when the design says `AC-0`).
- Implement report: `tests:` line begins `passed`, `failed` or `pre-existing`, then the detail.
- Orchestrator rule (new, after the `could not:` retry rule): the §5.3 text verbatim, including "retried at most once for any reason".
- MR prompt: a section **Eval notes** carrying every `eval: failed` line from the ledger that was not followed by a passing repair; **not** copied into `openFindings`; the result file gains optional `evalNotes: string[]`.

- [ ] **Step 1: Write the failing tests** in `prompt.test.ts`: the design prompt contains `AC-1`; the plan prompt contains `## Step <n> — <title>` and `covers:`; the cases prompt contains `covers`; `IMPLEMENT_REPORT` mentions `passed`/`failed`/`pre-existing`; the orchestrator prompt contains `eval: failed` and `at most once for any reason`; the MR prompt contains `Eval notes` and says it is not `openFindings`; `STEP_HEADING_RE` matches `## Step 3 — Add the column` and not `### Step 3`; `CRITERION_RE` matches `1. AC-1 …` and `- AC-2 …` and not `1. The user …`.
- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: PASS**; `npm test` (the existing prompt snapshot tests, if any, are updated for the new text); `npm run check`.
- [ ] **Step 5: Commit** — `feat(prompt): the contracts the stage evals grade — AC numbering, the plan step index, covers, the eval retry rule, Eval notes`

### Task 3: The graders — `src/ticket/evals.ts`

**Files:**
- Create: `src/ticket/evals.ts`
- Create: `src/ticket/evals.test.ts`
- Modify: `src/ticket/result.ts` (`ResultFile` gains `evalNotes?: string[]`; `parseResultFile` reads it as an optional string list)

**Interfaces:**
- Consumes: `LedgerEntry` (`handoffs.ts`), `AgentsConfig` (`config.ts`), `readCaseFile`/`parseResultFile` (`result.ts`), `CLEAN_VERDICT`/`FINDING_LINE` (`handoffs.ts`), the Task 2 constants, `EvalRound`/`EvalIssue` (Task 1), `artifactFiles` (`config.ts`).
- Produces:
  ```ts
  export interface GradeContext { iid: number; artifactsDir: string; worktree: string; base: string; cfg: AgentsConfig; now?: () => number;
    git?: { changedSince: (sha: string | undefined) => string[]; diffNames: () => string[] } }  // injectable for tests; default runs git
  export function stageOf(agent: string, brief: string, cfg: AgentsConfig): EvalStage | null;   // Solo's six by name; cfg.agents.implement values → 'implement'; cfg.agents.review agents → 'review'; else null
  export function isStepDispatch(brief: string): number | null;      // /plan step (\d+)/i → n
  export function isRepair(brief: string): boolean;                   // /^eval: failed — /m
  export function readCriteria(designFile: string): { ids: string[] } | 'none' | 'unreadable' | 'missing';
  export function gradeHandoff(entry: LedgerEntry, ctx: GradeContext): EvalRound | null;  // null for an ungraded agent
  export function evalLines(round: EvalRound): string[];              // [] when pass; else ≤5 `eval: failed — <detail>` lines
  ```
  Each stage's checks and `kind` strings are the spec §5.4 table, with §5.3's exceptions: for `implement`, `no-commit` only on a step dispatch; a fix dispatch records `pass` unless `commit-outside-layer`/`subject-mismatch` fire; `tests-failing` is a `tests:` line beginning `failed` with no `could not:` line in the report. `commit-outside-layer` matches changed paths against `cfg.layers[layer]` with the same glob matcher `afterFacts` uses to pick reviewers (find it in `handoffs.ts`; reuse, do not copy). The round's `attempt` is `isRepair(entry.brief) ? 1 : 0`; `repaired`/`unresolved` are set on attempt 1 from `pass`.

- [ ] **Step 1: Write the failing tests** in `evals.test.ts`, fixtures as files in a scratch artifacts dir and a scratch git worktree (`git init`, one base commit, a branch commit per case), one test per `kind` in §5.4 plus one passing case per stage; and the Review Focus cases: numbered-without-`AC` design → `criteria-unnumbered` and a later plan grade with `skipped: ['criteria: unreadable']`; a fix dispatch with no commit → pass; a `Clean -` reviewer line → no `report-unparsable`. Name tests `<stage>: <kind> — <one line>`.
- [ ] **Step 2: Run, expect FAIL** — module not found.
- [ ] **Step 3: Implement** `evals.ts`; small per-stage functions `gradeDesign(entry, ctx)`, `gradePlan`, … each returning `EvalIssue[]`, dispatched by `stageOf`.
- [ ] **Step 4: Run, expect PASS**; `npm run check`.
- [ ] **Step 5: Commit** — `feat(evals): one deterministic grader per stage, from the ledger entry and the files it names`

### Task 4: Wiring — grade at the ledger write, feed the orchestrator, keep the digest honest

**Files:**
- Modify: `src/ticket/handoffs.ts` (`HandoffDeps` ~254; `record` ~337–346; `ROUTING_LINE` ~37)
- Modify: `src/ticket/hooks.ts` / wherever `handoffHooks(deps)` is constructed (`src/ticket/session.ts` or `runsession`): pass `grade`
- Modify: `src/ticket/run.ts` (`recordComeback` ~383–391): carry the earlier run's rounds
- Test: `src/ticket/handoffs.test.ts`, `src/ticket/run.test.ts`

**Interfaces:**
- `HandoffDeps` gains `grade?: (entry: LedgerEntry) => string[]` — returns the `eval:` lines to append to the facts (and, as its side effect, appends the round to the record). Optional so every existing test and the doctor probe run unchanged.
- `record(sent, status, report)`: compute `facts` as today; build the entry **with `n` already assigned**; `lines = deps.grade?.(entry) ?? []` inside a try/catch that logs and yields `[]`; `entry.facts = [facts, ...lines].filter(Boolean).join('\n')`; append; return `entry.facts`.
- `ROUTING_LINE` gains `eval` to its alternation so `digestOf` keeps the lines.
- The real `grade` closure (built where `handoffHooks` is called): `(entry) => { const round = gradeHandoff(entry, ctx); if (!round) return []; appendRound(runDir, iid, round); return evalLines(round); }`.
- `recordComeback`: when the archived run dir has `evals.json`, append each of its rounds with `earlier: true` to the new run's record before the first dispatch.

- [ ] **Step 1: Write the failing tests**: `handoffs.test.ts` — `record` with a `grade` returning two lines puts them after the `git:` lines in the entry's Facts and in the returned string; a `grade` that throws leaves the facts as before and the entry written (Review Focus 1); `digestOf` keeps an `eval: failed — x` fact line. `run.test.ts` — a comeback copies the archived rounds marked `earlier: true`.
- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: PASS**; `npm test`, `npm run check`, `npm run hooks:verify`; `npm run doctor -- --no-probe` still passes.
- [ ] **Step 5: Commit** — `feat(handoffs): every handoff is graded at the ledger write; eval lines ride the facts into the report and the digest`

### Task 5: The MR side — Eval notes

**Files:**
- Modify: `src/ticket/result.ts` (`assembleResult`: `evalNotes` carried into `TicketResult`; `ledgerProblems` unchanged)
- Modify: `src/ticket/types.ts` (`TicketResult.evalNotes?: string[]`)
- Modify: `src/ticket/finish.ts` (~145–153: the ticket note gains `bullets('Eval notes:', result.evalNotes)`)
- Test: `src/ticket/result.test.ts`, `src/ticket/finish.test.ts`, `src/ticket/merge.test.ts`

- [ ] **Step 1: Write the failing tests**: a result file with `evalNotes: ['verify: note-missing C3']` and empty `openFindings` → `mergeGate` merges (the notes do not hold the gate) and the finish note carries an `Eval notes:` bullet; a result file with a non-list `evalNotes` → ignored, no problem added.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS**; `npm test`.
- [ ] **Step 5: Commit** — `feat(result): Eval notes travel to the ticket note and never hold the merge`

### Task 6: The dashboard — Eval column, header count, index column, Jam top bar

**Files:**
- Modify: `src/lib/report.ts` (`ReportModel.sessions` ~289–292; `buildReportModel` ~656–700; `SESSION_COLS` and `sessionRow` in the embedded `VIEWER` script ~960–985; `headerHtml` ~1040–1060; `renderHtml` ~1065; `STYLE`)
- Modify: `src/lib/telemetry.ts` (`SessionRow` gains `eval: 'pass' | 'repaired' | 'unresolved' | 'failed' | null` and `evalIssues: EvalIssue[]`)
- Modify: `scripts/serve.ts` (index `<h1>`/table ~226–241; a shared `topBar()`; `row()` gains the Evals cell)
- Create: `src/lib/identity.ts`? — no: `src/lib/dashboardid.ts` with `export const DASHBOARD = { name: 'Jam', character: 'non-deterministic · one orchestrator', accent: '#b7791f' } as const; export function topBar(host: string, port: number): string;` returning `<div class="topbar">Jam · non-deterministic · one orchestrator · <host>:<port></div>`. `host` is the bound host, shown as `localhost` for loopback.
- Test: `src/lib/report.test.ts`, `scripts/serve.test.ts`, `src/lib/dashboardid.test.ts`

**Interfaces:**
- `ReportModel.sessions` gains `evals: EvalsSummary | 'unreadable' | null` (null when no record).
- Rows join: a Sessions row with `kind === 'handoff'` and `n` takes `verdictOf(rounds.filter(r => r.n === n))`.
- `SESSION_COLS` gains `'Eval'` after status; the cell text is the verdict and `—` for null; clicking a non-null cell toggles the round's issues under the row (same pattern as the brief/report toggle).
- Header: `evals <passed+repaired>/<graded>` beside guard denials; ` · unresolved <n>` when `n > 0`; `evals: unreadable` when the file is malformed (Review Focus 5).
- Index: column `Evals` after `Orch. share`, `<passed+repaired>/<graded>`, unresolved count in an amber `<span class="warn">`.
- Both pages render `topBar(HOST, PORT)` first inside `<body>`; the amber accent is a CSS variable used by the top bar and the `warn` class.

- [ ] **Step 1: Write the failing tests**: `dashboardid.test.ts` — `topBar('0.0.0.0', 8788)` contains `Jam · non-deterministic · one orchestrator · 0.0.0.0:8788`; `topBar('127.0.0.1', 8787)` contains `localhost:8787`. `report.test.ts` — a run dir with a ledger of two handoffs and an `evals.json` of `[pass(n=1), fail(n=2,a0)]` builds a model whose `sessions.evals` is `{ graded: 2, passed: 1, repaired: 0, unresolved: 0 }` and whose attempt rows carry `eval: 'pass'` / `'failed'`; a malformed `evals.json` gives `'unreadable'` and the model still builds; `renderHtml` output contains `evals <b>1/2</b>` and the top bar. `serve.test.ts` — the index HTML contains `<th>Evals</th>` and the top bar.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS**; `npm test`, `npm run check`; start `npm run dashboard` against this checkout's `state/` and confirm the top bar and the Eval column render (screenshot or `curl -s localhost:8787/ | grep -c Jam`).
- [ ] **Step 5: Commit** — `feat(dashboard): the Eval column, the evals count, and the Jam top bar with host and port`

### Task 7: Docs

**Files:** `README.md` (§Reading a run: the Eval column and the header; §Config: nothing new — no env var is added; a new short §Evals after §Guardrails), `HANDOFF.md` (§The first live run gains `- [ ] **Evals all pass or repaired** — the header's evals count equals its graded count and unresolved is 0; an unresolved grade is under Eval notes on the MR`), `docs/SERVER-SETUP.md` (the Solo dashboard paragraph names the Jam bar).

- [ ] **Step 1: Write**; **Step 2: `npm test`** (prompt snapshot tests unaffected); **Step 3: Commit** — `docs: the stage evals, the Eval column, the Jam bar`

### Task 8: Oneshot's Score top bar (separate repository and branch — only on the operator's say-so)

**Files (in `/Users/hassam.azam/Documents/oneshot-wt-deploy`, branch `hassam/server-deploy`):**
- Modify: `scripts/dashboard/page.ts` (the page shell), `scripts/serve.ts` if the shell is composed there.
- Test: the dashboard's existing page tests under `scripts/dashboard/*.test.ts`.

**Interfaces:** `export const DASHBOARD = { name: 'Score', character: (phases: number) => \`deterministic pipeline · ${phases} phases\`, accent: '#2b6cb0' }`; `topBar(host, port, phases)` with `phases = loadJson('phases.json').phases.length` (via `src/lib/config.ts`'s loader). Rendered first in `<body>` on every page.

- [ ] **Step 1: Write the failing test** — the index page contains `Score · deterministic pipeline · 17 phases · <host>:<port>`.
- [ ] **Step 2: FAIL. Step 3: Implement. Step 4: PASS**; `npx tsx --test scripts/dashboard/*.test.ts`.
- [ ] **Step 5: Commit** on `hassam/server-deploy` — `feat(dashboard): the Score top bar — name, character, host and port`; never push; deploy is `git pull` + `systemctl restart oneshot-dashboard` on the server.

## Self-review (done 2026-11-20)

- **Spec coverage:** §5.1 → Task 4; §5.2 → Task 1 (+ Task 4 comeback); §5.3 → Task 2 (rule text) + Task 3 (step/fix, attempt, precedence) ; §5.4 → Task 3; §5.5 → Task 2 + Task 3 (`readCriteria`); §5.6 (not built) → `GradeContext` leaves room, nothing else; §5.7 Solo → Task 6, oneshot → Task 8; §2 "Eval notes never hold the merge" → Task 5; docs → Task 7.
- **Step scan:** Task 1's `summarise` pairing rule was ambiguous for two consecutive stages — fixed (pair by agent+stage adjacency). Task 3 names the glob matcher by its consumer (`afterFacts`) rather than a function name the plan does not know; the builder reads it there.
- **Type consistency:** `EvalRound`/`EvalIssue`/`EvalsSummary`/`verdictOf` (Task 1) are the names used in Tasks 3, 4 and 6; `EVAL_FAILED_PREFIX`, `STEP_HEADING_RE`, `CRITERION_RE`, `DESIGN_HEADINGS`, `TESTS_LINE_RE`, `EVAL_NOTES_HEADING` (Task 2) are the names Task 3 consumes; `evalNotes` (Task 3's `ResultFile`, Task 5's `TicketResult`) match.
- **Review Focus:** 1 → Task 4 test; 2, 3, 4 → Task 3 tests; 5 → Task 1 (`'unreadable'`) and Task 6 (render).
- **Proportion:** no function bodies; the longest blocks are interface declarations later tasks depend on.
