import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeRequest } from '../lib/gitlab.js';
import { mergeGate } from './merge.js';
import {
  CASES_NOT_A_LIST, NO_RESULT_FILE, UNKNOWN_OPEN_FINDINGS, UNKNOWN_REGRESSIONS, assembleResult, malformedCases, parseResultFile, readCaseFile,
  readCases, unreadableVerdicts,
} from './result.js';

const dir = (files: Record<string, string>): string => {
  const d = mkdtempSync(join(tmpdir(), 'solo-result-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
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
  const a = assembleResult(dir({ 'cases.json': CASES, '7-result.json': RESULT }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result, {
    summary: 'Built X.', mrIid: 12, mrUrl: 'https://g/-/merge_requests/12', assumptions: ['a1'],
    regressions: ['TC9: pre-existing: flake'], openFindings: ['[BLOCKER] apps/a.py:3 — missing permission check'],
    cases: [
      { id: 'TC1', title: 'happy', verdict: 'pass', note: 'ok' },
      { id: 'TC2', title: 'edge', verdict: 'skipped', note: 'no verdict recorded' },
      { id: 'TC3', title: 'odd', verdict: 'skipped', note: 'kept' },
    ],
  });
  assert.deepEqual(a.problems, [unreadableVerdicts(['TC3'])]);
});

test('a finished run with no result file keeps its cases and reports the problem', () => {
  const a = assembleResult(dir({ 'cases.json': CASES }), 7, { outcome: 'finished' });
  assert.equal(a.result.summary, 'The run finished, but solo-mr left no result file.');
  assert.equal(a.result.cases!.length, 3);
  assert.deepEqual(a.problems, [unreadableVerdicts(['TC3']), NO_RESULT_FILE]);
});

test('half-written and wrong-shaped files never throw', () => {
  const a = assembleResult(dir({ 'cases.json': '[{"id":"TC1","title":"happy","verd', '7-result.json': '{"summary": 5}' }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result.cases, []);
  assert.deepEqual(a.problems, [CASES_NOT_A_LIST, NO_RESULT_FILE]);
  assert.deepEqual(readCases(join(dir({ 'cases.json': '{"not":"an array"}' }), 'cases.json')), []);
  assert.deepEqual(readCases('/nonexistent/cases.json'), []);
  assert.equal(parseResultFile({ summary: 's', mrIid: 'twelve', assumptions: 'no', openFindings: [3, 'x'] })?.mrIid, undefined);
  assert.deepEqual(parseResultFile({ summary: 's', openFindings: [3, 'x'] })?.openFindings, ['x']);
  assert.equal(parseResultFile(null), null);
});

test('a result file that cannot say what was left open holds the gate', () => {
  const cases = JSON.stringify([{ id: 'TC1', title: 'happy', verdict: 'pass' }]);
  const problems = (o: Record<string, unknown>) =>
    assembleResult(dir({ 'cases.json': cases, '7-result.json': JSON.stringify({ summary: 's', ...o }) }), 7, { outcome: 'finished' }).problems;
  assert.deepEqual(problems({ openFindings: [], regressions: [] }), []);
  assert.deepEqual(problems({ openFindings: [] }), []);
  assert.deepEqual(problems({}), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: '[BLOCKER] apps/a.py:3 — x' }), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: [{ severity: 'BLOCKER' }] }), [UNKNOWN_OPEN_FINDINGS]);
  assert.deepEqual(problems({ openFindings: [], regressions: 'TC9 flaky' }), [UNKNOWN_REGRESSIONS]);
  assert.deepEqual(problems({ openFindings: [3, 'x'], regressions: [1] }), [UNKNOWN_OPEN_FINDINGS, UNKNOWN_REGRESSIONS]);
});

const CLEAN_RESULT = JSON.stringify({ mrIid: 12, mrUrl: 'https://g/-/merge_requests/12', summary: 'Built X.', assumptions: [], regressions: [], openFindings: [] });
const finished = (cases: unknown) => assembleResult(dir({ 'cases.json': typeof cases === 'string' ? cases : JSON.stringify(cases), '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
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
  const none = assembleResult(dir({ '7-result.json': CLEAN_RESULT }), 7, { outcome: 'finished' });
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
  for (const cases of ['not json', JSON.stringify(['TC1', { id: 'TC2', title: 'b', verdict: 'FAILED' }])]) {
    const blocked = assembleResult(dir({ 'cases.json': cases }), 7, { outcome: 'blocked', reason: 'stuck' });
    assert.deepEqual(blocked.problems, []);
  }
  assert.deepEqual(readCaseFile('/nonexistent/cases.json'), { cases: [], problems: [] });
});
