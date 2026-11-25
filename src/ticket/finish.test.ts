import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { finish } from './finish.js';
import { ensureRunDirs, writeJournal, readJournal } from '../lib/journal.js';

const mr = { iid: 9, title: 'T', description: '[closes https://gitlab.arbisoft.com/arbisoft/erp/-/issues/1]', target_branch: 'dev', source_branch: 'b', state: 'opened', web_url: 'https://g/!9', sha: 'abc', detailed_merge_status: 'mergeable' } as never;
const ok = { summary: 'built it', cases: [{ id: '1', title: 'a', verdict: 'pass' as const }] };
function fresh(iid: number) { ensureRunDirs(iid); writeJournal({ runId: 'r-1', iid, project: 'erp', title: 't', url: 'u', createdAt: 1, status: 'running', pid: process.pid, port: 8000, worktree: '/wt/t', phases: [] }); }
function deps(over: Partial<Record<string, unknown>> = {}) {
  const calls: Array<[string, unknown]> = [];
  return { calls, d: {
    editIssueLabels: async (iid: number, p: unknown) => { calls.push(['labels', p]); return { ok: true, kind: 'ok', status: 200, data: null }; },
    addIssueNote: async (iid: number, body: string) => { calls.push(['note', body]); return { ok: true, kind: 'ok', status: 201, data: { id: 1 } }; },
    stopRunApp: (worktree: string | undefined, port: number | undefined) => { calls.push(['stopApp', [worktree, port]]); },
    reapWorktree: (worktree: string, runId: string) => { calls.push(['reapWorktree', [worktree, runId]]); },
    unpushedCommits: () => 0,
    pauseWorker: (reason: string) => { calls.push(['pause', reason]); },
    sleep: async (ms: number) => { calls.push(['sleep', ms]); },
    notifyNeedsAction: async (run: { iid: number }, status: string, reason: string) => { calls.push(['alert', `${status} #${run.iid}: ${reason}`]); },
    ...over,
  } };
}
const note = (calls: Array<[string, unknown]>): string => String(calls.find(([k]) => k === 'note')![1]);

/** Everything written to the console while `run` is going, for the lines the conductor logs. */
async function logged(run: () => Promise<void>): Promise<string> {
  const write = process.stdout.write.bind(process.stdout);
  let seen = '';
  process.stdout.write = ((chunk: string | Uint8Array) => { seen += String(chunk); return true; }) as typeof process.stdout.write;
  try { await run(); } finally { process.stdout.write = write; }
  return seen;
}

test('done: hands off — never merges, In Review, a complete note naming the MR, journal handed off', async () => {
  delete process.env.ONESHOT_PICKUP_LABEL;
  fresh(1); const { calls, d } = deps();
  const console = await logged(() => finish(1, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, d as never));
  assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'Needs Human'], add: ['In Review'] });
  const body = note(calls);
  assert.match(body, /^Oneshot Solo is done with this ticket: !9 is ready for review\. Merging it is the team's call on GitLab\.\n/);
  assert.match(body, /Run `r-1`, \d+ (min|h \d+ min) — complete\./);
  assert.match(body, /\n<!-- oneshot:note:r-1 -->$/);
  assert.doesNotMatch(body, /Look at this before merging/);
  for (const k of Object.keys(d)) assert.doesNotMatch(k, /merge|undraft|updateMergeRequest/i, `finish has no ${k}`);
  const j = readJournal(1)!;
  assert.equal(j.status, 'done'); assert.equal(j.handedOff, true); assert.equal(j.merged, false);
  assert.equal(j.handoffLabels, 'ok'); assert.deepEqual(j.handoffFindings, []); assert.equal(j.mrIid, 9); assert.ok(j.stoppedAt);
  assert.match(console, /#1 handed off — !9 is open for review/);
});

test('done with a pickup label set takes it off too', async () => {
  process.env.ONESHOT_PICKUP_LABEL = 'Solo Server';
  try {
    fresh(2); const { calls, d } = deps();
    await finish(2, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, d as never);
    assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'Solo Server', 'Needs Human'], add: ['In Review'] });
  } finally { delete process.env.ONESHOT_PICKUP_LABEL; }
});

test('done with findings: still In Review, the note says look at this before merging', async () => {
  fresh(3); const { calls, d } = deps();
  await finish(3, 'r-1', { kind: 'done', mr, result: { summary: 's', cases: [{ id: '1', title: 'a', verdict: 'fail' }] }, problems: [] }, d as never);
  assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'Needs Human'], add: ['In Review'] });
  assert.ok(note(calls).includes('Look at this before merging:\n- 1 case(s) failed: 1'));
  assert.deepEqual(readJournal(3)!.handoffFindings, ['1 case(s) failed: 1']);
  assert.equal(calls.find(([k]) => k === 'alert')![1], 'handoff #3: !9 is open for review — 1 case(s) failed: 1');
});

test('a Draft MR is left Draft and is no finding', async () => {
  fresh(4); const { calls, d } = deps();
  const draft = { ...(mr as object), title: 'Draft: T', draft: true, detailed_merge_status: 'draft_status' } as never;
  await finish(4, 'r-1', { kind: 'done', mr: draft, result: ok, problems: ['MR is still marked Draft'] }, d as never);
  assert.doesNotMatch(note(calls), /Look at this before merging/);
  assert.deepEqual(readJournal(4)!.handoffFindings, []);
});

test('the swap is retried 3 times and recorded failed', async () => {
  fresh(5);
  const { calls, d } = deps({
    editIssueLabels: async (_iid: number, p: unknown) => { calls.push(['labels', p]); return { ok: false, kind: 'server', status: 502, data: null, error: 'bad gateway' }; },
  });
  await finish(5, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, d as never);
  assert.equal(calls.filter(([k]) => k === 'labels').length, 3);
  assert.deepEqual(calls.filter(([k]) => k === 'sleep').map(([, ms]) => ms), [5000, 5000]);
  const j = readJournal(5)!;
  assert.equal(j.status, 'done'); assert.equal(j.handedOff, true); assert.equal(j.handoffLabels, 'failed');
  assert.match(String(calls.find(([k]) => k === 'alert')![1]), /^handoff #5: the label swap failed — fix the labels on #5 by hand; !9 is open for review/);
});

test('the worktree is freed at the hand-off unless it has unpushed commits', async () => {
  fresh(6); const a = deps();
  await finish(6, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, a.d as never);
  assert.deepEqual(a.calls.find(([k]) => k === 'reapWorktree')![1], ['/wt/t', 'r-1']);
  const order = a.calls.map(([k]) => k);
  assert.ok(order.indexOf('stopApp') < order.indexOf('reapWorktree'), 'the app is stopped before its worktree goes');

  fresh(7); const b = deps({ unpushedCommits: () => 2 });
  await finish(7, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, b.d as never);
  assert.ok(!b.calls.some(([k]) => k === 'reapWorktree'));
  fresh(8); const c = deps({ unpushedCommits: () => -1 });
  await finish(8, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, c.d as never);
  assert.ok(!c.calls.some(([k]) => k === 'reapWorktree'), 'git could not tell: kept');
});

test('every ending stops the run\'s app: Django, webpack, and the down command', async () => {
  const outcomes = [
    { kind: 'done', mr, result: ok, problems: [] },
    { kind: 'blocked', why: 'x' },
    { kind: 'infra', why: 'y' },
    { kind: 'aborted' },
  ] as const;
  let iid = 40;
  for (const o of outcomes) {
    fresh(iid); const { calls, d } = deps();
    await finish(iid, 'r-1', o as never, d as never);
    assert.deepEqual(calls.filter(([k]) => k === 'stopApp').map(([, a]) => a), [['/wt/t', 8000]], o.kind);
    if (o.kind !== 'done') assert.ok(!calls.some(([k]) => k === 'reapWorktree'), `${o.kind} keeps its worktree`);
    iid += 1;
  }
});

test('blocked: Loop→Needs Human, stop note with the marker, journal blocked', async () => {
  fresh(10); const { calls, d } = deps();
  await finish(10, 'r-1', { kind: 'blocked', why: 'needs a schema decision' }, d as never);
  assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'In Review'], add: ['Needs Human'] });
  const body = note(calls);
  assert.match(body, /Oneshot stopped: \*\*needs a schema decision\*\*/); assert.match(body, /<!-- oneshot:stop:r-1 -->/);
  assert.equal(readJournal(10)!.status, 'blocked'); assert.equal(readJournal(10)!.blockedWhy, 'needs a schema decision');
});

test('aborted: no GitLab calls, journal aborted and resumable', async () => {
  fresh(11); const { calls, d } = deps();
  await finish(11, 'r-1', { kind: 'aborted' }, d as never);
  assert.deepEqual(calls.filter(([k]) => k !== 'stopApp'), []);
  assert.equal(readJournal(11)!.status, 'aborted');
});

test('infra: Loop→Needs Human with a stop note naming the machinery, journal blocked', async () => {
  fresh(12); const { calls, d } = deps();
  await finish(12, 'r-1', { kind: 'infra', why: 'stalled: no stream message for 15m' }, d as never);
  assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'In Review'], add: ['Needs Human'] });
  const body = note(calls);
  assert.match(body, /Oneshot stopped: \*\*stalled: no stream message for 15m\*\*/);
  assert.match(body, /\n<!-- oneshot:stop:r-1 -->$/);
  assert.equal(readJournal(12)!.status, 'blocked');
});

test('the hand-off note escapes model prose and carries assumptions and eval notes as bullets', async () => {
  fresh(13); const { calls, d } = deps();
  await finish(13, 'r-1', { kind: 'done', mr, result: { summary: 'Fixed the <title> tag', cases: [], assumptions: ['kept <h1>'], evalNotes: ['verify: C3 has a verdict and no note'] }, problems: [] }, d as never);
  const body = note(calls);
  assert.match(body, /Fixed the &lt;title&gt; tag/);
  assert.match(body, /- kept &lt;h1&gt;/);
  assert.match(body, /Eval notes:\n- verify: C3 has a verdict and no note/);
  assert.match(body, /\n<!-- oneshot:note:r-1 -->$/);
});

test('finish is a no-op once the journal is terminal: a second call on a done run makes no GitLab call', async () => {
  fresh(14); const first = deps();
  await finish(14, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, first.d as never);
  assert.equal(readJournal(14)!.status, 'done');
  const again = deps();
  await finish(14, 'r-1', { kind: 'blocked', why: 'the conductor failed mid-run: boom' }, again.d as never);
  assert.deepEqual(again.calls, []);
  const j = readJournal(14)!;
  assert.equal(j.status, 'done'); assert.equal(j.handedOff, true); assert.equal(j.blockedWhy, undefined);

  for (const status of ['blocked', 'aborted'] as const) {
    fresh(15); const { calls, d } = deps();
    writeJournal({ ...readJournal(15)!, status });
    await finish(15, 'r-1', { kind: 'blocked', why: 'again' }, d as never);
    assert.deepEqual(calls, [], `${status} journal`);
    assert.equal(readJournal(15)!.status, status);
  }
});

test('a GitLab call that throws mid-finish leaves the journal running with the MR on record, so the catch-all finish still labels Needs Human', async () => {
  fresh(16);
  let throwsLeft = 1;
  const { calls, d } = deps({
    editIssueLabels: async (_iid: number, p: unknown) => {
      if (throwsLeft-- > 0) throw new Error('label swap blew up');
      calls.push(['labels', p]); return { ok: true, kind: 'ok', status: 200, data: null };
    },
  });
  await assert.rejects(finish(16, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, d as never), /label swap blew up/);
  const mid = readJournal(16)!;
  assert.equal(mid.status, 'running', 'not terminal: GitLab was never told how the run ended');
  assert.equal(mid.mrIid, 9); assert.equal(mid.mrUrl, 'https://g/!9');
  assert.equal(mid.stoppedAt, undefined);

  await finish(16, 'r-1', { kind: 'blocked', why: 'the conductor failed mid-run: label swap blew up' }, d as never);
  assert.deepEqual(calls.filter(([k]) => k === 'labels').map(([, p]) => p), [{ remove: ['Loop', 'In Review'], add: ['Needs Human'] }]);
  assert.match(String(calls.filter(([k]) => k === 'note').at(-1)![1]), /Oneshot stopped: \*\*the conductor failed mid-run/);
  const j = readJournal(16)!;
  assert.equal(j.status, 'blocked'); assert.equal(j.mrIid, 9); assert.ok(j.stoppedAt);
});

test('a blocked finish whose stop note throws records why, but stays non-terminal until GitLab has been told', async () => {
  fresh(17);
  const { d } = deps({ addIssueNote: async () => { throw new Error('note blew up'); } });
  await assert.rejects(finish(17, 'r-1', { kind: 'blocked', why: 'needs a schema decision' }, d as never), /note blew up/);
  const j = readJournal(17)!;
  assert.equal(j.status, 'running');
  assert.equal(j.blockedWhy, 'needs a schema decision');
});

test('a blocked run tells the needs-action channel after the note; a hand-off asks for a review', async () => {
  fresh(31); const blocked = deps();
  await finish(31, 'r-1', { kind: 'blocked', why: 'worktree: git fetch failed' }, blocked.d as never);
  const order = blocked.calls.map(([k]) => k);
  assert.ok(order.indexOf('note') < order.indexOf('alert'), 'the ticket note goes first');
  assert.deepEqual(blocked.calls.find(([k]) => k === 'alert')![1], 'blocked #31: worktree: git fetch failed');

  fresh(32); const review = deps();
  await finish(32, 'r-1', { kind: 'done', mr, result: ok, problems: [] }, review.d as never);
  assert.equal(review.calls.find(([k]) => k === 'alert')![1], 'handoff #32: !9 is open for review');
});

test('an abort with pause writes PAUSE through the worker\'s switch and alerts paused; no label, no note', async () => {
  fresh(50); const { calls, d } = deps();
  await finish(50, 'r-1', { kind: 'aborted', pause: 'the API refused the session: Claude Code 2.0.77 does not support this model' }, d as never);
  assert.deepEqual(calls.filter(([k]) => k === 'labels' || k === 'note'), []);
  assert.deepEqual(calls.find(([k]) => k === 'pause')![1], 'the API refused the session: Claude Code 2.0.77 does not support this model');
  assert.equal(calls.find(([k]) => k === 'alert')![1], 'paused #50: the API refused the session: Claude Code 2.0.77 does not support this model');
  assert.equal(readJournal(50)!.status, 'aborted');
});

test('an API-error block records stoppedBy and goes to Needs Human', async () => {
  fresh(51); const { calls, d } = deps();
  await finish(51, 'r-1', { kind: 'blocked', why: 'the API refused the session: prompt is too long', apiError: true }, d as never);
  assert.deepEqual(calls.find(([k]) => k === 'labels')![1], { remove: ['Loop', 'In Review'], add: ['Needs Human'] });
  const j = readJournal(51)!;
  assert.equal(j.status, 'blocked'); assert.equal(j.stoppedBy, 'api-error');
  fresh(52); const plain = deps();
  await finish(52, 'r-1', { kind: 'blocked', why: 'needs a schema decision' }, plain.d as never);
  assert.equal(readJournal(52)!.stoppedBy, undefined);
});
