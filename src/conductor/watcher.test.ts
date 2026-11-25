import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { watchOnce, type WatchDeps } from './watcher.js';
import type { QueueEntry } from '../lib/queue.js';
import type { WatchResult } from '../ticket/scan.js';
import type { Issue } from '../lib/gitlab.js';

const issue = (iid: number): Issue => ({ iid, title: `t${iid}`, description: '', labels: ['Loop'], assignees: [], state: 'opened', web_url: '', updated_at: '' });

/** An in-memory queue behind the watcher's four calls. */
function fake(result: WatchResult, start: QueueEntry[] = []) {
  const q = new Map<number, QueueEntry>(start.map((e) => [e.iid, e]));
  let t = 100;
  const deps: WatchDeps = {
    scan: async () => result,
    queued: () => [...q.values()],
    enqueue: (iid, by) => { const e = q.get(iid) ?? { iid, requestedAt: (t += 1), by }; q.set(iid, e); return e; },
    remove: (iid) => q.delete(iid),
  };
  return { q, deps };
}

test('every candidate is queued once, in scan order', async () => {
  const { q, deps } = fake({ candidates: [issue(7), issue(3), issue(9)], skipped: [] });
  assert.deepEqual((await watchOnce(deps)).enqueued, [7, 3, 9]);
  assert.deepEqual((await watchOnce(deps)).enqueued, []);
  assert.deepEqual([...q.keys()], [7, 3, 9]);
});

test('a label entry whose ticket lost the label is removed', async () => {
  const { q, deps } = fake({ candidates: [], skipped: [] }, [{ iid: 5, requestedAt: 1, by: 'label' }]);
  assert.deepEqual((await watchOnce(deps)).removed, [{ iid: 5, why: 'no longer carries the entry label (or no longer this desk\'s)' }]);
  assert.equal(q.has(5), false);
});

test('a label entry now In Review is removed with the scan\'s reason', async () => {
  const { deps } = fake({ candidates: [], skipped: [{ iid: 5, why: 'carries In Review' }] }, [{ iid: 5, requestedAt: 1, by: 'label' }]);
  assert.equal((await watchOnce(deps)).removed[0]!.why, 'carries In Review');
});

test('a held scan removes nothing', async () => {
  const { q, deps } = fake({ candidates: [], skipped: [], held: 'network down' }, [{ iid: 5, requestedAt: 1, by: 'label' }]);
  assert.deepEqual((await watchOnce(deps)).removed, []);
  assert.equal(q.has(5), true);
});

test('a cannot-tell skip keeps the entry', async () => {
  const { q, deps } = fake({ candidates: [], skipped: [{ iid: 5, why: 'claims unreadable — GitLab did not answer', hold: true }] },
    [{ iid: 5, requestedAt: 1, by: 'label' }]);
  assert.deepEqual((await watchOnce(deps)).removed, []);
  assert.equal(q.has(5), true);
});

test('operator entries are never removed', async () => {
  const { q, deps } = fake({ candidates: [], skipped: [] }, [{ iid: 8, requestedAt: 1, by: 'dashboard' }]);
  assert.deepEqual((await watchOnce(deps)).removed, []);
  assert.equal(q.has(8), true);
});
