import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { ensureRunDirs, writeJournal } from '../lib/journal.js';
import { classify, leasedWorktreeState, mrPostCheck, worktreeState } from './outcome.js';

// test-project-env sets GITLAB_REPO_URL=https://gitlab.example.com/acme/erp, so issueUrl(412) is this.
const CLOSES_412 = '[closes https://gitlab.example.com/acme/erp/-/issues/412]';
const mr = (over: Partial<Record<string, unknown>> = {}) => ({ iid: 9, title: 'Remove Unused Celery Task', description: `x\n${CLOSES_412}\n`, target_branch: 'dev', source_branch: 'oneshot/ticket-412-x', state: 'opened', web_url: 'https://g/!9', sha: 'abc', detailed_merge_status: 'mergeable', ...over }) as never;
const out = (over: Partial<Record<string, unknown>> = {}) => ({ status: 'ok', result: { summary: 's', mrIid: 9 }, turns: 5, sawActivity: 5, stderrTail: '', ...over }) as never;

test('done needs success, not blocked, and an open MR on the branch (found even if unreported)', async () => {
  const o = await classify(out({ result: { summary: 's' } }), 'oneshot/ticket-412-x', 412, { findOpenMr: async () => mr() });
  assert.equal(o.kind, 'done');
  const none = await classify(out(), 'oneshot/ticket-412-x', 412, { findOpenMr: async () => null });
  assert.equal(none.kind, 'blocked');
  assert.match((none as { why: string }).why, /no merge request/i);
});

test('blocked wins over an MR; a missing structured output with an MR is still done', async () => {
  const b = await classify(out({ result: { summary: 's', blocked: 'needs a decision' } }), 'b', 412, { findOpenMr: async () => mr() });
  assert.equal(b.kind, 'blocked');
  const d = await classify(out({ result: null }), 'b', 412, { findOpenMr: async () => mr() });
  assert.equal(d.kind, 'done');
});

test('failed with an MR is done-with-problems; failed without is blocked; infra/aborted pass through', async () => {
  const f = await classify(out({ status: 'failed', resultSubtype: 'error_max_turns' }), 'b', 412, { findOpenMr: async () => mr() });
  assert.equal(f.kind, 'done'); assert.ok((f as { problems: string[] }).problems.some((p) => /error_max_turns/.test(p)));
  assert.equal((await classify(out({ status: 'failed', resultSubtype: 'error_max_turns' }), 'b', 412, { findOpenMr: async () => null })).kind, 'blocked');
  assert.equal((await classify(out({ status: 'infra', error: 'stalled' }), 'b', 412, { findOpenMr: async () => null })).kind, 'infra');
  assert.equal((await classify(out({ status: 'aborted' }), 'b', 412, { findOpenMr: async () => null })).kind, 'aborted');
  assert.equal((await classify(out({ status: 'parked' }), 'b', 412, { findOpenMr: async () => null })).kind, 'infra');
});

test('mrPostCheck flags the target, the title prefix, the closes line and Draft', () => {
  assert.deepEqual(mrPostCheck(mr(), 412, 'dev'), []);
  assert.ok(mrPostCheck(mr({ target_branch: 'master' }), 412, 'dev').some((p) => /target/.test(p)));
  assert.ok(mrPostCheck(mr({ title: 'feat: thing' }), 412, 'dev').some((p) => /prefix/.test(p)));
  assert.ok(mrPostCheck(mr({ description: 'no link' }), 412, 'dev').some((p) => /closes/.test(p)));
  assert.ok(mrPostCheck(mr({ description: '[closes https://gitlab.example.com/acme/erp/-/issues/999]' }), 412, 'dev').some((p) => /closes/.test(p)));
  assert.ok(mrPostCheck(mr({ title: 'Draft: x' }), 412, 'dev').some((p) => /Draft/.test(p)));
});

test('mrPostCheck: a closes line for #4120 does not count for #412; GitLab\'s own draft flag counts as Draft', () => {
  assert.ok(mrPostCheck(mr({ description: '[closes https://gitlab.example.com/acme/erp/-/issues/4120]' }), 412, 'dev').some((p) => /closes/.test(p)));
  assert.ok(mrPostCheck(mr({ draft: true }), 412, 'dev').some((p) => /Draft/.test(p)));
});

test('blocked absent, null, empty and whitespace are identical: all done', async () => {
  for (const blocked of [undefined, null, '', '   ']) {
    const o = await classify(out({ result: { summary: 's', blocked } }), 'b', 412, { findOpenMr: async () => mr() });
    assert.equal(o.kind, 'done', `blocked=${JSON.stringify(blocked)}`);
    assert.deepEqual((o as { problems: string[] }).problems, []);
  }
});

test('the MR comes from the branch lookup only; a different reported !N is a problem, not a fetch', async () => {
  const seen: string[] = [];
  const o = await classify(out({ result: { summary: 's', mrIid: 7 } }), 'oneshot/ticket-412-x', 412, { findOpenMr: async (b: string) => { seen.push(b); return mr(); } });
  assert.deepEqual(seen, ['oneshot/ticket-412-x']);
  assert.equal(o.kind, 'done');
  assert.equal((o as { mr: { iid: number } }).mr.iid, 9);
  assert.ok((o as { problems: string[] }).problems.some((p) => /reported !7 but the open MR on the branch is !9/.test(p)));
});

test('a failed MR lookup is blocked with the lookup error, not reported as a missing MR', async () => {
  const o = await classify(out(), 'b', 412, { findOpenMr: async () => { throw new Error('network: ECONNREFUSED'); } });
  assert.equal(o.kind, 'blocked');
  const why = (o as { why: string }).why;
  assert.match(why, /could not look up/i);
  assert.match(why, /ECONNREFUSED/);
  assert.doesNotMatch(why, /no merge request/i);
});

test('classify: what result assembly could not find is a problem that keeps the gate shut', async () => {
  const o = await classify(out({ result: { summary: 's' }, resultProblems: ['solo-mr wrote no result file — assumptions, regressions and open findings are unknown'] }),
    'oneshot/ticket-412-x', 412, { findOpenMr: async () => mr() });
  assert.equal(o.kind, 'done');
  assert.deepEqual((o as { problems: string[] }).problems, ['solo-mr wrote no result file — assumptions, regressions and open findings are unknown']);
});

const MR_HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER_HEAD = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const NOT_PUSHED = "the merge request's head a1b2c3d4 is not the worktree's HEAD ffeeddcc — the verified code was not pushed";
const UNCOMMITTED = 'the worktree has uncommitted changes to tracked files — what was verified is not what was committed';
const problemsWith = async (sha: string | null, state: { head: string | null; changed: string[] | null } | (() => never)) => {
  const o = await classify(out(), 'oneshot/ticket-412-x', 412, { findOpenMr: async () => mr({ sha }), worktreeState: typeof state === 'function' ? state : () => state });
  assert.equal(o.kind, 'done');
  return (o as { problems: string[] }).problems;
};

test('classify: a merge request whose head is not the worktree\'s HEAD holds the gate', async () => {
  assert.deepEqual(await problemsWith(MR_HEAD, { head: MR_HEAD, changed: [] }), []);
  assert.deepEqual(await problemsWith(MR_HEAD, { head: OTHER_HEAD, changed: [] }), [NOT_PUSHED]);
  assert.deepEqual(await problemsWith(MR_HEAD.toUpperCase(), { head: `${MR_HEAD}\n`, changed: [] }), [], 'the same commit however it is spelled');
});

test('classify: uncommitted changes to tracked files hold the gate', async () => {
  assert.deepEqual(await problemsWith(MR_HEAD, { head: MR_HEAD, changed: [' M apps/leaves/views.py'] }), [UNCOMMITTED]);
  assert.deepEqual(await problemsWith(MR_HEAD, { head: OTHER_HEAD, changed: ['M  apps/leaves/views.py', ' M apps/leaves/utils.py'] }), [NOT_PUSHED, UNCOMMITTED]);
});

test('classify: a git read that fails adds nothing', async () => {
  assert.deepEqual(await problemsWith(MR_HEAD, { head: null, changed: null }), []);
  assert.deepEqual(await problemsWith(null, { head: OTHER_HEAD, changed: null }), [], 'no head on the merge request: nothing to compare');
  assert.deepEqual(await problemsWith(MR_HEAD, () => { throw new Error('git is not installed'); }), []);
  const unasked = await classify(out(), 'b', 412, { findOpenMr: async () => mr({ sha: MR_HEAD }) });
  assert.deepEqual((unasked as { problems: string[] }).problems, []);
});

test('worktreeState reads HEAD and tracked changes from a real repository, and nothing from a missing one', () => {
  const repo = mkdtempSync(join(tmpdir(), 'solo-wt-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
  git('init', '-q', '-b', 'dev'); writeFileSync(join(repo, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  assert.deepEqual(worktreeState(repo), { head: git('rev-parse', 'HEAD'), changed: [] });
  writeFileSync(join(repo, 'untracked.txt'), 'x');
  assert.deepEqual(worktreeState(repo).changed, [], 'an untracked file is not an uncommitted change');
  writeFileSync(join(repo, 'a.txt'), '2\n');
  assert.deepEqual(worktreeState(repo).changed, [' M a.txt']);
  git('add', 'a.txt');
  assert.deepEqual(worktreeState(repo).changed, ['M  a.txt'], 'staged and not committed counts');
  assert.deepEqual(worktreeState('/nonexistent-worktree'), { head: null, changed: null });
});

test('the worktree a run is judged against is the one its journal names', () => {
  const repo = mkdtempSync(join(tmpdir(), 'solo-wt-'));
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'dev'], { stdio: 'pipe' });
  ensureRunDirs(77);
  writeJournal({ runId: 'r-77', iid: 77, project: 'erp', title: 't', url: 'u', createdAt: 1, status: 'running', pid: process.pid, worktree: repo, phases: [] });
  assert.deepEqual(leasedWorktreeState(77), { head: null, changed: [] }, 'a repository with no commit yet: no HEAD, nothing changed');
  assert.deepEqual(leasedWorktreeState(78), { head: null, changed: null }, 'no journal: nothing is known');
});
