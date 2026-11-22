import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeRequest } from '../lib/gitlab.js';
import { renderEntry, type LedgerEntry } from './handoffs.js';
import { mergeGate } from './merge.js';
import {
  CASES_NOT_A_LIST, NO_HANDOFF_ON_RECORD, NO_RESULT_FILE, NO_REVIEW_ON_RECORD, UNKNOWN_OPEN_FINDINGS, UNKNOWN_REGRESSIONS, assembleResult,
  ledgerProblems, malformedCases, parseResultFile, readCaseFile, readCases, unreadableVerdicts,
} from './result.js';

const dir = (files: Record<string, string>): string => {
  const d = mkdtempSync(join(tmpdir(), 'solo-result-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
const cfg = {
  implement: { backend: 'backend-agent', frontend: 'frontend-agent' }, layers: { backend: ['apps/**'], frontend: ['frontend/**'] },
  review: [{ agent: 'backend-reviewer-agent', paths: ['apps/**'] }, { agent: 'spec-conformance-agent', paths: ['**'] }],
};
const entry = (agent: string, report = '', facts = '', status = 'completed'): LedgerEntry =>
  ({ n: 0, agent, description: `${agent} handoff`, status, startedAt: 1_794_000_000_000, endedAt: 1_794_000_060_000, brief: 'Ticket: /art/7-ticket.md', report, facts });
const ledger = (...entries: LedgerEntry[]): string => entries.map((e, i) => renderEntry({ ...e, n: i + 1 })).join('');
const REVIEWERS = 'reviewers: backend-reviewer-agent, spec-conformance-agent';
const commit = (sha: string, subject: string): LedgerEntry =>
  entry('backend-agent', `commit: ${sha} ${subject}\nlint: clean\ntests: 4 passed`, `git: ${sha} ${subject}\ngit: 2 files changed\n${REVIEWERS}`);
const CLEAN = 'Clean — nothing to flag.';
const design = entry('solo-design', 'wrote: /art/7-design.md');
const plan = entry('solo-plan', 'wrote: /art/7-plan.md\nstep 1 | backend | Add the field\nmigrations: no');
const cases = entry('solo-cases', 'cases: 4', REVIEWERS);
const verify = entry('solo-verify', 'pass: 4 fail: 0 blocked: 0 skipped: 0', REVIEWERS);
const mr = entry('solo-mr', 'mr: !12 https://g/-/merge_requests/12', REVIEWERS);
const ONE_ROUND = [design, plan, commit('aaa1111', 'step 1: add the field'), cases, entry('backend-reviewer-agent', CLEAN, REVIEWERS), entry('spec-conformance-agent', CLEAN, REVIEWERS), verify, mr];
const CLEAN_LEDGER = ledger(...ONE_ROUND);
/** A finished run's artifacts: the files given, beside a ledger no check objects to. */
const run = (files: Record<string, string>): string => dir({ '7-handoffs.md': CLEAN_LEDGER, ...files });

const CASES = JSON.stringify([
  { id: 'TC1', title: 'happy', verdict: 'pass', note: 'ok', steps: ['open the page'] },
  { id: 'TC2', title: 'edge' },
  { id: 'TC3', title: 'odd', verdict: 'maybe', note: 'kept' },
]);
const RESULT = JSON.stringify({ mrIid: 12, mrUrl: 'https://g/-/merge_requests/12', summary: 'Built X.', assumptions: ['a1'],
  regressions: ['TC9: pre-existing: flake'], openFindings: ['[BLOCKER] apps/a.py:3 — missing permission check'] });

test('a blocked run: the reason is the summary and the block; no problems', () => {
  const a = assembleResult(dir({}), 7, { outcome: 'blocked', reason: 'step 2 failed twice: could not: no such model' });
  assert.equal(a.result.blocked, 'step 2 failed twice: could not: no such model');
  assert.equal(a.result.summary, 'step 2 failed twice: could not: no such model');
  assert.deepEqual(a.problems, []);
  assert.equal(assembleResult(dir({}), 7, { outcome: 'blocked' }).result.blocked, 'blocked with no reason given');
});

test('a blocked run keeps its cases and ignores the result file', () => {
  const a = assembleResult(dir({ 'cases.json': CASES, '7-result.json': RESULT }), 7, { outcome: 'blocked', reason: 'stuck' });
  assert.equal(a.result.cases!.length, 3);
  assert.deepEqual(a.problems, []);
  for (const k of ['mrIid', 'mrUrl', 'openFindings', 'assumptions', 'regressions'] as const) assert.equal(a.result[k], undefined);
});

test('a finished run is assembled from cases.json and the result file', () => {
  const a = assembleResult(run({ 'cases.json': CASES, '7-result.json': RESULT }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result, {
    summary: 'Built X.', mrIid: 12, mrUrl: 'https://g/-/merge_requests/12', assumptions: ['a1'],
    regressions: ['TC9: pre-existing: flake'], openFindings: ['[BLOCKER] apps/a.py:3 — missing permission check'], evalNotes: [],
    cases: [
      { id: 'TC1', title: 'happy', verdict: 'pass', note: 'ok' },
      { id: 'TC2', title: 'edge', verdict: 'skipped', note: 'no verdict recorded' },
      { id: 'TC3', title: 'odd', verdict: 'skipped', note: 'kept' },
    ],
  });
  assert.deepEqual(a.problems, [unreadableVerdicts(['TC3'])]);
});

test('a finished run with no result file keeps its cases and reports the problem', () => {
  const a = assembleResult(run({ 'cases.json': CASES }), 7, { outcome: 'finished' });
  assert.equal(a.result.summary, 'The run finished, but solo-mr left no result file.');
  assert.equal(a.result.cases!.length, 3);
  assert.deepEqual(a.problems, [unreadableVerdicts(['TC3']), NO_RESULT_FILE]);
});

test('half-written and wrong-shaped files never throw', () => {
  const a = assembleResult(run({ 'cases.json': '[{"id":"TC1","title":"happy","verd', '7-result.json': '{"summary": 5}' }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result.cases, []);
  assert.deepEqual(a.problems, [CASES_NOT_A_LIST, NO_RESULT_FILE]);
  assert.deepEqual(readCases(join(dir({ 'cases.json': '{"not":"an array"}' }), 'cases.json')), []);
  assert.deepEqual(readCases('/nonexistent/cases.json'), []);
  assert.equal(parseResultFile({ summary: 's', mrIid: 'twelve', assumptions: 'no', openFindings: [3, 'x'] })?.mrIid, undefined);
  assert.deepEqual(parseResultFile({ summary: 's', openFindings: [3, 'x'] })?.openFindings, ['x']);
  assert.equal(parseResultFile(null), null);
});

test('a result file that cannot say what was left open holds the gate', () => {
  const passing = JSON.stringify([{ id: 'TC1', title: 'happy', verdict: 'pass' }]);
  const problems = (o: Record<string, unknown>) =>
    assembleResult(run({ 'cases.json': passing, '7-result.json': JSON.stringify({ summary: 's', ...o }) }), 7, { outcome: 'finished' }).problems;
  assert.deepEqual(problems({ openFindings: [], regressions: [] }), []);
  assert.deepEqual(problems({ openFindings: [] }), []);
  assert.deepEqual(problems({}), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: '[BLOCKER] apps/a.py:3 — x' }), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: [{ severity: 'BLOCKER' }] }), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: [], regressions: 'TC9 flaky' }), [UNKNOWN_REGRESSIONS]);
  assert.deepEqual(problems({ openFindings: [3, 'x'], regressions: [1] }), [UNKNOWN_OPEN_FINDINGS, UNKNOWN_REGRESSIONS]);
});

const CLEAN_RESULT = JSON.stringify({ mrIid: 12, mrUrl: 'https://g/-/merge_requests/12', summary: 'Built X.', assumptions: [], regressions: [], openFindings: [] });
const finished = (list: unknown) => assembleResult(run({ 'cases.json': typeof list === 'string' ? list : JSON.stringify(list), '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
const OPEN_MR = { iid: 12, detailed_merge_status: 'mergeable' } as MergeRequest;

test('a failing case is never read as skipped or dropped: capitals, an unknown word, a numeric id and a missing title all hold the gate', () => {
  const a = finished([
    { id: 'TC1', title: 'happy', verdict: 'pass' },
    { id: 'TC2', title: 'capitals', verdict: 'FAIL' },
    { id: 'TC3', title: 'another word', verdict: 'failed' },
    { id: 4, title: 'numeric id', verdict: 'fail' },
    { id: 'TC5', verdict: 'fail' },
  ]);
  assert.deepEqual(a.result.cases, [
    { id: 'TC1', title: 'happy', verdict: 'pass' },
    { id: 'TC2', title: 'capitals', verdict: 'fail' },
    { id: 'TC3', title: 'another word', verdict: 'skipped', note: 'verdict "failed" is not pass, fail, blocked or skipped' },
    { id: '4', title: 'numeric id', verdict: 'fail' },
    { id: 'TC5', title: '(untitled)', verdict: 'fail' },
  ]);
  assert.deepEqual(a.problems, [
    '1 case(s) in cases.json are malformed (no id or no title)',
    '1 case(s) carry a verdict that is not pass, fail, blocked or skipped: TC3',
  ]);
  assert.equal(mergeGate(a.result, OPEN_MR, a.problems, 'auto').merge, false);
  assert.match(mergeGate(a.result, OPEN_MR, [], 'auto').why, /3 case\(s\) failed: TC2, 4, TC5/);
});

test('a cases file that is not a list of cases is a problem; a missing one is not', () => {
  assert.deepEqual(finished('[{"id":"TC1","title":"happy","verd').problems, [CASES_NOT_A_LIST]);
  assert.deepEqual(finished({ cases: [{ id: 'TC1', title: 'happy', verdict: 'pass' }] }).problems, [CASES_NOT_A_LIST]);
  assert.deepEqual(finished('').problems, [CASES_NOT_A_LIST]);
  assert.equal(CASES_NOT_A_LIST, 'cases.json is not a list of cases — the verdicts cannot be read');
  const none = assembleResult(run({ '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
  assert.deepEqual(none.result.cases, []);
  assert.deepEqual(none.problems, []);
  assert.equal(mergeGate(none.result, OPEN_MR, none.problems, 'auto').why, 'no case recorded a pass');
});

test('malformed entries are counted, and every one that is an object is kept', () => {
  const a = finished(['TC1', null, 7, ['x'], { title: 'no id', verdict: 'fail' }, { id: '  ', title: 'blank id' }, { id: 'TC7', title: 9, verdict: 'pass' }, { id: 'TC8', title: 'fine', verdict: 'pass' }]);
  assert.deepEqual(a.result.cases, [
    { id: '5', title: 'no id', verdict: 'fail' },
    { id: '6', title: 'blank id', verdict: 'skipped', note: 'no verdict recorded' },
    { id: 'TC7', title: '(untitled)', verdict: 'pass' },
    { id: 'TC8', title: 'fine', verdict: 'pass' },
  ]);
  assert.deepEqual(a.problems, [malformedCases(7)]);
  assert.equal(malformedCases(7), '7 case(s) in cases.json are malformed (no id or no title)');
});

test('a verdict is read trimmed and lower-cased; any other present verdict is named and its case kept as skipped', () => {
  const a = finished([
    { id: 'TC1', title: 'a', verdict: ' PASS ' }, { id: 'TC2', title: 'b', verdict: 'Blocked', note: 'pre-existing: flake' },
    { id: 'TC3', title: 'c', verdict: 'Skipped' }, { id: 'TC4', title: 'd', verdict: 'ok' }, { id: 'TC5', title: 'e', verdict: true },
    { id: 'TC6', title: 'f', verdict: 'passed', note: 'kept' }, { id: 'TC7', title: 'g', verdict: '  ' }, { id: 'TC8', title: 'h', verdict: null },
  ]);
  assert.deepEqual(a.result.cases!.map((c) => [c.id, c.verdict, c.note]), [
    ['TC1', 'pass', undefined], ['TC2', 'blocked', 'pre-existing: flake'], ['TC3', 'skipped', undefined],
    ['TC4', 'skipped', 'verdict "ok" is not pass, fail, blocked or skipped'], ['TC5', 'skipped', 'verdict true is not pass, fail, blocked or skipped'],
    ['TC6', 'skipped', 'kept'], ['TC7', 'skipped', 'no verdict recorded'], ['TC8', 'skipped', 'no verdict recorded'],
  ]);
  assert.deepEqual(a.problems, [unreadableVerdicts(['TC4', 'TC5', 'TC6'])]);
  assert.equal(unreadableVerdicts(['TC4', 'TC5', 'TC6']), '3 case(s) carry a verdict that is not pass, fail, blocked or skipped: TC4, TC5, TC6');
});

test('a clean cases file reports nothing, and a blocked run reports nothing whatever its cases file holds', () => {
  const clean = finished([{ id: 'TC1', title: 'happy', verdict: 'pass', note: 'ok' }, { id: 'TC2', title: 'edge', verdict: 'blocked', note: 'pre-existing: flake' }, { id: 'TC3', title: 'later' }]);
  assert.deepEqual(clean.problems, []);
  assert.equal(mergeGate(clean.result, OPEN_MR, clean.problems, 'auto').merge, true);
  for (const list of ['not json', JSON.stringify(['TC1', { id: 'TC2', title: 'b', verdict: 'FAILED' }])]) {
    const blocked = assembleResult(dir({ 'cases.json': list }), 7, { outcome: 'blocked', reason: 'stuck' });
    assert.deepEqual(blocked.problems, []);
  }
  assert.deepEqual(readCaseFile('/nonexistent/cases.json'), { cases: [], problems: [] });
});

// ------------------------------------------------------------- the ledger

const BLOCKER = '[BLOCKER] apps/leaves/views.py:41 — the list endpoint has no permission class';
const problemsOf = (entries: LedgerEntry[], open: string[] = []) => ledgerProblems(entries, open, cfg);

test('a clean two-round run raises nothing from the ledger', () => {
  const twoRounds = [
    design, plan, commit('aaa1111', 'step 1: add the field'), cases,
    entry('backend-reviewer-agent', `${BLOCKER}\n  Fix: add IsAuthenticated.\n[SUGGESTION] apps/leaves/utils.py:9 — N+1 in the loop`, REVIEWERS),
    entry('spec-conformance-agent', CLEAN, REVIEWERS),
    commit('bbb2222', 'fix: permission class and prefetch'),
    entry('backend-reviewer-agent', '[BLOCKER] apps/leaves/views.py:58 — the detail endpoint still has none', REVIEWERS),
    commit('ccc3333', 'fix: permission class on the detail endpoint'),
    entry('backend-reviewer-agent', 'Clean - no backend findings.', REVIEWERS),
    entry('solo-verify', 'pass: 3 fail: 1 blocked: 0 skipped: 0\nfail: TC2 | backend | shows 0, expected 12', REVIEWERS),
    commit('ddd4444', 'fix: count approved leaves'),
    verify, mr,
  ];
  assert.deepEqual(problemsOf(twoRounds), []);
  assert.deepEqual(problemsOf(ONE_ROUND), []);
});

test('no handoff on record: the one problem, and no other check runs', () => {
  assert.deepEqual(problemsOf([]), [NO_HANDOFF_ON_RECORD]);
  assert.equal(NO_HANDOFF_ON_RECORD, "the ledger records no handoff — the run's review and verification cannot be confirmed");
  const noLedger = assembleResult(dir({ 'cases.json': JSON.stringify([{ id: 'TC1', title: 'happy', verdict: 'pass' }]), '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
  assert.deepEqual(noLedger.problems, [NO_HANDOFF_ON_RECORD]);
  assert.equal(mergeGate(noLedger.result, OPEN_MR, noLedger.problems, 'auto').merge, false);
  const emptyLedger = assembleResult(dir({ '7-handoffs.md': '', '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
  assert.deepEqual(emptyLedger.problems, [NO_HANDOFF_ON_RECORD]);
  assert.deepEqual(assembleResult(dir({}), 7, { outcome: 'blocked', reason: 'stuck' }).problems, [], 'a blocked run is not held to its ledger');
});

test('a change that was committed and never reviewed is a problem', () => {
  const unreviewed = [design, plan, entry('backend-agent', 'commit: aaa1111 step 1', 'git: aaa1111 step 1: add the field\ngit: 2 files changed'), entry('solo-cases', 'cases: 4'), entry('solo-verify', 'pass: 4'), entry('solo-mr', 'mr: !12 u')];
  assert.deepEqual(problemsOf(unreviewed), [NO_REVIEW_ON_RECORD]);
  assert.equal(NO_REVIEW_ON_RECORD, 'no review is on record in the ledger — the change was not reviewed');
  assert.deepEqual(problemsOf([design, plan, entry('solo-mr', 'mr: !12 u')]), [], 'nothing committed: nothing to review');
});

test('a reviewer the conductor named that never ran is a problem', () => {
  const oneMissing = [design, plan, commit('aaa1111', 'step 1: add the field'), cases, entry('backend-reviewer-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf(oneMissing), ['spec-conformance-agent was named for review and never ran']);
  const ONLY_BACKEND = 'reviewers: backend-reviewer-agent';
  const namedLater = [design, plan, entry('backend-agent', 'commit: aaa1111 step 1', `git: aaa1111 step 1: add the field\n${ONLY_BACKEND}`),
    entry('solo-cases', 'cases: 4', ONLY_BACKEND), entry('backend-reviewer-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf(namedLater), [], 'only the line the first review round was dispatched from counts');
});

test('a review that did not complete must be named as open in the result file', () => {
  const why = "backend-reviewer-agent's last review did not complete and the result file does not say so";
  const first = entry('backend-reviewer-agent', '[SUGGESTION] apps/leaves/utils.py:9 — N+1 in the loop', REVIEWERS);
  const head = [design, plan, commit('aaa1111', 'step 1: add the field'), cases, first, entry('spec-conformance-agent', CLEAN, REVIEWERS), commit('bbb2222', 'fix: prefetch')];
  const failed = [...head, entry('backend-reviewer-agent', 'the agent hit its turn limit', REVIEWERS, 'failed'), verify, mr];
  const prose = [...head, entry('backend-reviewer-agent', 'I looked at the diff and it seems fine overall.', REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf(failed), [why]);
  assert.deepEqual(problemsOf(prose), [why]);
  assert.deepEqual(problemsOf(failed, ['Left open: Backend-Reviewer-Agent — its review did not complete']), []);
  assert.deepEqual(problemsOf(prose, ['[BLOCKER] apps/other.py:1 — something else']), [why], 'an open item that does not name the agent does not cover it');
});

test('a [BLOCKER] in a reviewer\'s last completed report must be listed as open in the result file', () => {
  const standing = [design, plan, commit('aaa1111', 'step 1: add the field'), cases, entry('backend-reviewer-agent', `## Backend Review\n${BLOCKER}\n  Fix: add IsAuthenticated.`, REVIEWERS),
    entry('spec-conformance-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf(standing), [`backend-reviewer-agent's last review holds a [BLOCKER] the result file does not list as open: ${BLOCKER}`]);
  assert.deepEqual(problemsOf(standing, [`Left open: ${BLOCKER}`]), []);
  const twoRows = { ...cfg, review: [...cfg.review, { agent: 'backend-reviewer-agent', paths: ['common/**'] }] };
  assert.equal(ledgerProblems(standing, [], twoRows).length, 1, 'a reviewer listed on two rows of the config is still one reviewer');
  assert.deepEqual(problemsOf(standing, ['left open:   [blocker] APPS/leaves/views.py:41 —  the list endpoint has no permission class Fix: add IsAuthenticated.']), [], 'compared without case, spacing or the Left open prefix');
  assert.deepEqual(problemsOf(standing, ['apps/leaves/views.py:41 — the list endpoint has no permission class']), [], 'an item copied without its tag still covers it');
  assert.deepEqual(problemsOf(standing, ['[BLOCKER] apps/leaves/views.py:99 — a different finding', '', '[BLOCKER]']).length, 1, 'another finding, an empty item and a bare tag cover nothing');
  const dressed = [...standing.slice(0, 4), entry('backend-reviewer-agent', `- **[BLOCKER]** apps/leaves/views.py:41 — the list endpoint has no permission class`, REVIEWERS), ...standing.slice(5)];
  assert.deepEqual(problemsOf(dressed), ["backend-reviewer-agent's last review holds a [BLOCKER] the result file does not list as open: - **[BLOCKER]** apps/leaves/views.py:41 — the list endpoint has no permission class"],
    'a tag behind a bullet or in bold is still a finding');
  assert.deepEqual(problemsOf(dressed, [BLOCKER]), []);
  const fixed = [...standing.slice(0, 6), commit('bbb2222', 'fix: permission class'), entry('backend-reviewer-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf(fixed), [], 'only the last completed report counts');
  const lost = [...standing.slice(0, 6), commit('bbb2222', 'fix: permission class'), entry('backend-reviewer-agent', '', REVIEWERS, 'interrupted'), verify, mr];
  assert.deepEqual(problemsOf(lost), [
    "backend-reviewer-agent's last review did not complete and the result file does not say so",
    `backend-reviewer-agent's last review holds a [BLOCKER] the result file does not list as open: ${BLOCKER}`,
  ], 'a re-review that never came back leaves the earlier blocker standing');
});

test('the last commit must be followed by a completed verify handoff', () => {
  const late = [...ONE_ROUND.slice(0, 7), commit('ddd4444', 'fix: count approved leaves'), mr];
  assert.deepEqual(problemsOf(late), ['the last commit (ddd4444 fix: count approved leaves) was not followed by a verify handoff']);
  const twoCommits = entry('backend-agent', 'commit: eee5555 fix: a\ncommit: fff6666 fix: b', `git: eee5555 fix: a\ngit: fff6666 fix: b\ngit: 3 files changed\n${REVIEWERS}`);
  assert.deepEqual(problemsOf([...ONE_ROUND.slice(0, 7), twoCommits, mr]), ['the last commit (fff6666 fix: b) was not followed by a verify handoff']);
  const cutOff = [...ONE_ROUND.slice(0, 7), commit('ddd4444', 'fix: count approved leaves'), entry('solo-verify', '', REVIEWERS, 'interrupted'), mr];
  assert.deepEqual(problemsOf(cutOff), ['the last commit (ddd4444 fix: count approved leaves) was not followed by a verify handoff'], 'a verify that never came back verified nothing');
  assert.deepEqual(problemsOf([...cutOff.slice(0, 9), verify, mr]), []);
});

test('the last handoff on record must be solo-mr', () => {
  assert.deepEqual(problemsOf(ONE_ROUND.slice(0, 7)), ['the last handoff on record is solo-verify, not solo-mr — the merge request may not describe the final state']);
});

test('a ticket that came back: the earlier run\'s entries followed by this run\'s raise nothing', () => {
  const noCommit = entry('backend-agent', 'could not: the model named in step 2 does not exist', `git: no new commit\n${REVIEWERS}`);
  const stoppedAtStep2 = [design, plan, commit('aaa1111', 'step 1: add the field'), noCommit, noCommit];
  const carriedOn = [commit('bbb2222', 'step 2: use the model'), cases, entry('backend-reviewer-agent', CLEAN, REVIEWERS), entry('spec-conformance-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf([...stoppedAtStep2, ...carriedOn]), []);
  const reviewedAgain = [entry('backend-reviewer-agent', BLOCKER, REVIEWERS), entry('spec-conformance-agent', CLEAN, REVIEWERS), commit('ccc3333', 'fix: permission class'),
    entry('backend-reviewer-agent', CLEAN, REVIEWERS), verify, mr];
  assert.deepEqual(problemsOf([...ONE_ROUND, ...reviewedAgain]), []);
});

test('assembleResult holds a finished run to its ledger with the result file\'s own open findings', () => {
  const standing = ledger(design, plan, commit('aaa1111', 'step 1: add the field'), cases, entry('backend-reviewer-agent', BLOCKER, REVIEWERS), entry('spec-conformance-agent', CLEAN, REVIEWERS), verify, mr);
  const passing = JSON.stringify([{ id: 'TC1', title: 'happy', verdict: 'pass' }]);
  const assembled = (open: string[]) => assembleResult(dir({ '7-handoffs.md': standing, 'cases.json': passing,
    '7-result.json': JSON.stringify({ summary: 's', openFindings: open, regressions: [] }) }), 7, { outcome: 'finished' }, cfg);
  const silent = assembled([]);
  assert.deepEqual(silent.problems, [`backend-reviewer-agent's last review holds a [BLOCKER] the result file does not list as open: ${BLOCKER}`]);
  assert.equal(mergeGate(silent.result, OPEN_MR, silent.problems, 'auto').merge, false);
  const said = assembled([`Left open: ${BLOCKER}`]);
  assert.deepEqual(said.problems, []);
  assert.match(mergeGate(said.result, OPEN_MR, said.problems, 'auto').why, /^review finding\(s\) left open/);
  const skipped = assembleResult(dir({ '7-handoffs.md': ledger(design, plan, commit('aaa1111', 'step 1: add the field'), cases, verify, mr), 'cases.json': passing, '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' }, cfg);
  assert.deepEqual(skipped.problems, [NO_REVIEW_ON_RECORD, 'backend-reviewer-agent was named for review and never ran', 'spec-conformance-agent was named for review and never ran']);
  assert.equal(mergeGate(skipped.result, OPEN_MR, skipped.problems, 'auto').merge, false);
});

test('parseResultFile reads evalNotes as an optional string list and ignores a wrong-typed one', async () => {
  const { parseResultFile } = await import('./result.js');
  assert.deepEqual(parseResultFile({ summary: 's', evalNotes: ['verify: C3 has no note'] })!.evalNotes, ['verify: C3 has no note']);
  assert.deepEqual(parseResultFile({ summary: 's', evalNotes: 'nope' })!.evalNotes, []);
  assert.deepEqual(parseResultFile({ summary: 's' })!.evalNotes, []);
});

test('a finished run carries the result file\'s evalNotes, and they are not problems', () => {
  const withNotes = JSON.stringify({ ...JSON.parse(RESULT), openFindings: [], evalNotes: ['verify: C3 has a verdict and no note'] });
  const a = assembleResult(run({ 'cases.json': CASES, '7-result.json': withNotes }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result.evalNotes, ['verify: C3 has a verdict and no note']);
  assert.ok(!a.problems.some((p) => /eval/i.test(p)));
});
