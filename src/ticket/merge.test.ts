import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MergeRequest } from '../lib/gitlab.js';
import { readiness } from './merge.js';

const mr = { iid: 9, detailed_merge_status: 'mergeable' } as MergeRequest;
const ok = { summary: 's', cases: [{ id: '1', title: 'a', verdict: 'pass' as const }] };
const withStatus = (s: string) => ({ ...mr, detailed_merge_status: s }) as MergeRequest;

test('readiness is empty for a passing run, and for a Draft MR: Draft is the reviewer\'s to lift', () => {
  assert.deepEqual(readiness(ok, mr, []), []);
  assert.deepEqual(readiness(ok, withStatus('draft_status'), ['MR is still marked Draft']), []);
  assert.deepEqual(readiness({ ...ok, cases: [...ok.cases, { id: '2', title: 'b', verdict: 'skipped' }] }, mr, []), []);
  assert.deepEqual(readiness({ ...ok, regressions: ['pre-existing flake'] }, { ...mr, description: 'Regressions: pre-existing flake' } as MergeRequest, []), []);
});

test('readiness lists the outcome\'s problems, failed cases, open findings and unlisted regressions, in that order', () => {
  const r = readiness({
    summary: 's',
    cases: [{ id: 'C1', title: 'a', verdict: 'fail' }, { id: 'C3', title: 'c', verdict: 'fail' }],
    openFindings: ['f1', 'f2', 'f3', 'f4'],
    regressions: ['pre-existing flake'],
  }, { ...mr, description: 'no mention' } as MergeRequest, ['the MR does not close the ticket']);
  assert.deepEqual(r, [
    'the MR does not close the ticket',
    '2 case(s) failed: C1, C3',
    'review finding(s) left open: f1; f2; f3',
    'regression(s) not listed in the MR: pre-existing flake',
  ]);
});

test('readiness: a lone failing case is a failure, not a missing pass; no case at all is a missing pass', () => {
  assert.deepEqual(readiness({ summary: 's', cases: [{ id: '1', title: 'a', verdict: 'fail' }] }, mr, []), ['1 case(s) failed: 1']);
  assert.deepEqual(readiness({ summary: 's' }, mr, []), ['no case recorded a pass']);
  assert.deepEqual(readiness({ summary: 's', cases: [{ id: '1', title: 'a', verdict: 'skipped' }] }, mr, []), ['no case recorded a pass']);
});

test('only conflict, broken_status, not_open and blocked_status are GitLab findings', () => {
  for (const s of ['not_approved', 'need_rebase', 'ci_must_pass', 'ci_still_running', 'discussions_not_resolved', 'checking']) {
    assert.deepEqual(readiness(ok, withStatus(s), []), [], s);
  }
  for (const s of ['conflict', 'broken_status', 'not_open', 'blocked_status']) {
    assert.deepEqual(readiness(ok, withStatus(s), []), [`GitLab says ${s}`], s);
  }
  assert.deepEqual(readiness(ok, { iid: 9 } as MergeRequest, []), [], 'an absent status (GitLab < 15.6) is no finding');
});
