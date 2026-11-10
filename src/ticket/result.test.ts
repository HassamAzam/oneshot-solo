import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_RESULT_FILE, assembleResult, parseResultFile, readCases } from './result.js';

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
  assert.deepEqual(a.problems, []);
});

test('a finished run with no result file keeps its cases and reports the problem', () => {
  const a = assembleResult(dir({ 'cases.json': CASES }), 7, { outcome: 'finished' });
  assert.equal(a.result.summary, 'The run finished, but solo-mr left no result file.');
  assert.equal(a.result.cases!.length, 3);
  assert.deepEqual(a.problems, [NO_RESULT_FILE]);
});

test('half-written and wrong-shaped files never throw', () => {
  const a = assembleResult(dir({ 'cases.json': '[{"id":"TC1","title":"happy","verd', '7-result.json': '{"summary": 5}' }), 7, { outcome: 'finished' });
  assert.deepEqual(a.result.cases, []);
  assert.deepEqual(a.problems, [NO_RESULT_FILE]);
  assert.deepEqual(readCases(join(dir({ 'cases.json': '{"not":"an array"}' }), 'cases.json')), []);
  assert.deepEqual(readCases('/nonexistent/cases.json'), []);
  assert.equal(parseResultFile({ summary: 's', mrIid: 'twelve', assumptions: 'no', openFindings: [3, 'x'] })?.mrIid, undefined);
  assert.deepEqual(parseResultFile({ summary: 's', openFindings: [3, 'x'] })?.openFindings, ['x']);
  assert.equal(parseResultFile(null), null);
});
