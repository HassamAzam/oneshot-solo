import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { describe, orderCandidates, triage, withoutForeign } from './scan.js';
import { ensureRunDirs, writeJournal } from '../lib/journal.js';
import type { Issue } from '../lib/gitlab.js';

const issue = (iid: number, over: Partial<Issue> = {}): Issue => ({ iid, title: `t${iid}`, description: '', labels: ['Loop'], assignees: [], state: 'opened', web_url: '', updated_at: '', ...over });

test('triage skips exit, in-review and blocked labels, and a live claim, saying why', () => {
  ensureRunDirs(5); writeJournal({ runId: 'r-5', iid: 5, project: 'erp', title: 't', url: 'u', createdAt: 1, status: 'running', pid: process.pid, phases: [] });
  const r = triage([
    issue(1),
    issue(2, { labels: ['Loop', 'Merged'] }),
    issue(3, { labels: ['Loop', 'In Review'] }),
    issue(4, { labels: ['Loop', 'Needs Human'] }),
    issue(5),
  ], 'me');
  assert.deepEqual(r.candidates.map((c) => c.iid), [1]);
  assert.deepEqual(r.skipped.map((s) => s.iid), [2, 3, 4, 5]);
  assert.match(r.skipped.find((s) => s.iid === 3)!.why, /In Review/);
  assert.match(r.skipped.find((s) => s.iid === 5)!.why, /in flight/);
});

test('triage: assigned to this desk is claimable, to a teammate is dropped silently, with no identity is skipped', () => {
  const tickets = [issue(11, { assignees: [{ username: 'me' }] }), issue(12, { assignees: [{ username: 'teammate' }] }), issue(13)];
  const mine = triage(tickets, 'me');
  assert.deepEqual(mine.candidates.map((c) => c.iid), [11, 13]);
  assert.deepEqual(mine.skipped, []);
  const nobody = triage(tickets, '');
  assert.deepEqual(nobody.candidates.map((c) => c.iid), [13]);
  assert.deepEqual(nobody.skipped.map((s) => s.iid), [11, 12]);
  // The token is fine; GitLab has not answered yet — the hint must not send the operator to token:set.
  assert.match(nobody.skipped[0]!.why, /GitLab has not yet answered who this desk is \(will retry each tick\)/);
  assert.doesNotMatch(nobody.skipped[0]!.why, /token:set/);
});

test('orderCandidates puts a ticket whose last run blocked behind ready work, keeping order within each half', () => {
  const status: Record<number, string> = { 2: 'blocked', 3: 'aborted' };
  const ordered = orderCandidates([issue(1), issue(2), issue(3), issue(4)], (iid) => status[iid] ?? null);
  assert.deepEqual(ordered.map((c) => c.iid), [1, 3, 4, 2]);
});

test('describe says why nothing was dispatched', () => {
  assert.equal(describe({ candidates: [], skipped: [], held: 'network degraded' }), 'holding — network degraded');
  assert.equal(describe({ candidates: [], skipped: [] }), 'no tickets carry the entry label');
  assert.equal(describe({ candidates: [issue(1)], skipped: [{ iid: 2, why: 'x' }] }), '1 claimable, 1 skipped');
});

test('triage drops a ticket without the pickup label silently', () => {
  const r = triage([issue(21), issue(22, { labels: ['Loop', 'Oneshot Solo'] })], 'me', 'Oneshot Solo');
  assert.deepEqual(r.candidates.map((c) => c.iid), [22]);
  assert.deepEqual(r.skipped, []);
});

test('triage with no pickup label takes every entry-labelled ticket as before', () => {
  const r = triage([issue(23), issue(24, { labels: ['Loop', 'Oneshot Solo'] })], 'me', null);
  assert.deepEqual(r.candidates.map((c) => c.iid), [23, 24]);
});

test('withoutForeign moves a candidate another conductor has claimed into skipped, naming the run, and holds one whose claims cannot be read', async () => {
  const owner = async (iid: number) => iid === 41
    ? { claim: { noteId: 1, runId: 'r-theirs-1', author: 'bot', createdAt: 1 }, unknown: false }
    : iid === 42 ? { claim: null, unknown: true } : { claim: null, unknown: false };
  const r = await withoutForeign({ candidates: [issue(41), issue(42), issue(43)], skipped: [] }, owner);
  assert.deepEqual(r.candidates.map((c) => c.iid), [43]);
  assert.match(r.skipped.find((s) => s.iid === 41)!.why, /claimed by run r-theirs-1 \(another conductor\)/);
  assert.match(r.skipped.find((s) => s.iid === 42)!.why, /claims unreadable/);
});

test('triage with any-assignee pickup takes a ticket assigned to someone else, and still refuses stop labels', () => {
  const theirs = issue(31, { labels: ['Loop', 'Oneshot Solo'], assignees: [{ username: 'a.colleague' }] });
  const stopped = issue(32, { labels: ['Loop', 'Oneshot Solo', 'In Review'], assignees: [{ username: 'a.colleague' }] });
  const r = triage([theirs, stopped], 'me', 'Oneshot Solo', true);
  assert.deepEqual(r.candidates.map((c) => c.iid), [31]);
  assert.deepEqual(r.skipped.map((s) => s.iid), [32]);
  const strict = triage([theirs], 'me', 'Oneshot Solo', false);
  assert.deepEqual(strict.candidates, []);
});

test('any-assignee pickup is waived only together with a pickup label: without one the assignee check stands', () => {
  const theirs = issue(33, { labels: ['Loop'], assignees: [{ username: 'a.colleague' }] });
  const r = triage([theirs], 'me', null, true);
  assert.deepEqual(r.candidates, []);
});

const journal = (iid: number, over: Record<string, unknown>) => {
  ensureRunDirs(iid);
  writeJournal({ runId: `r-${iid}`, iid, project: 'erp', title: 't', url: 'u', createdAt: 1, status: 'done', pid: 999999, phases: [], ...over } as never);
};

test('triage skips a ticket whose hand-off labels failed', () => {
  journal(61, { handedOff: true, handoffLabels: 'failed', stoppedAt: Date.now() });
  const r = triage([issue(61)], 'me');
  assert.deepEqual(r.candidates, []);
  assert.match(r.skipped[0]!.why, /hand-off label swap failed/);
});

test('triage queues a handed-off ticket whose swap succeeded and was re-labelled', () => {
  journal(62, { handedOff: true, handoffLabels: 'ok', stoppedAt: Date.now() });
  assert.deepEqual(triage([issue(62)], 'me').candidates.map((c) => c.iid), [62]);
});

test('triage holds a fresh block back for the cooldown', () => {
  journal(63, { status: 'blocked', stoppedAt: Date.now() - 5 * 60_000 });
  const r = triage([issue(63)], 'me');
  assert.deepEqual(r.candidates, []);
  assert.match(r.skipped[0]!.why, /^blocked 5 min ago — queued in 25 min$/);
});

test('the cannot-tell skips carry hold; a foreign claim does not', async () => {
  const unknown = triage([issue(64, { assignees: [{ username: 'me' }] })], '');
  assert.equal(unknown.skipped[0]!.hold, true);
  const unread = await withoutForeign({ candidates: [issue(65)], skipped: [] }, async () => ({ claim: null, unknown: true }));
  assert.equal(unread.skipped[0]!.hold, true);
  const foreign = await withoutForeign({ candidates: [issue(66)], skipped: [] },
    async () => ({ claim: { runId: 'r-other', at: 1 } as never, unknown: false }));
  assert.equal(foreign.skipped[0]!.hold, undefined);
});
