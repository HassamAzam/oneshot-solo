import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import { workOnce, workerLoop, type WorkerDeps, type WorkerControl } from './worker.js';
import type { QueueEntry } from '../lib/queue.js';
import type { RunTicketResult } from '../ticket/run.js';
import type { RunJournal } from '../lib/journal.js';

const label = (iid: number): QueueEntry => ({ iid, requestedAt: iid, by: 'label' });
const op = (iid: number): QueueEntry => ({ iid, requestedAt: iid, by: 'dashboard' });

/** An array queue and scripted runs; every call is recorded. */
function fake(queue: QueueEntry[], over: Partial<WorkerDeps> = {}) {
  const q = [...queue];
  const calls: Array<[string, unknown]> = [];
  const journals = new Map<number, Partial<RunJournal>>();
  const deps: WorkerDeps = {
    takeNext: () => { calls.push(['take', null]); return q.shift() ?? null; },
    requeue: (e) => { calls.push(['requeue', e]); q.unshift(e); },
    done: (e) => { calls.push(['done', e.iid]); },
    recover: () => { calls.push(['recover', null]); return []; },
    runTicket: async (iid, opts) => { calls.push(['run', [iid, opts.force]]); return { status: 'done', claimed: true }; },
    eligible: async () => ({ ok: true }),
    held: () => null,
    readJournal: (iid) => (journals.get(iid) ?? null) as RunJournal | null,
    pauseWorker: (reason) => { calls.push(['pause', reason]); },
    alertPaused: async (_j, reason) => { calls.push(['alert', reason]); },
    ...over,
  };
  return { q, calls, deps, journals };
}
const ctl: WorkerControl = { stopping: () => false, nap: async () => {} };

test('one ticket at a time: the second is taken only after the first has ended', async () => {
  let release!: () => void;
  let inFlight = 0; let maxInFlight = 0;
  const ran: number[] = [];
  const { calls, deps } = fake([label(1), label(2)], {
    runTicket: async (iid) => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); ran.push(iid);
      if (iid === 1) await new Promise<void>((r) => { release = r; });
      inFlight -= 1;
      return { status: 'done', claimed: true };
    },
  });
  const streak = { n: 0 };
  const first = workOnce(deps, ctl, streak);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.filter(([k]) => k === 'take').length, 1, 'nothing else is taken while #1 runs');
  release();
  assert.equal(await first, 1);
  assert.equal(await workOnce(deps, ctl, streak), 2);
  assert.deepEqual(ran, [1, 2]);
  assert.equal(maxInFlight, 1);
});

test('an aborted run is re-queued at the head', async () => {
  const e = label(3);
  const { q, calls, deps } = fake([e, label(4)], { runTicket: async () => ({ status: 'aborted', claimed: true }) });
  await workOnce(deps, ctl, { n: 0 });
  assert.equal(calls.find(([k]) => k === 'requeue')![1], e);
  assert.equal(q[0], e);
});

test('a refused claim is not re-queued; an unreadable ticket is', async () => {
  const refused = fake([label(5)], { runTicket: async () => ({ status: 'aborted', claimed: false }) });
  await workOnce(refused.deps, ctl, { n: 0 });
  assert.ok(!refused.calls.some(([k]) => k === 'requeue'));
  const unreadable = fake([label(6)], { runTicket: async (): Promise<RunTicketResult> => ({ status: 'aborted', claimed: false, retry: true }) });
  await workOnce(unreadable.deps, ctl, { n: 0 });
  assert.ok(unreadable.calls.some(([k]) => k === 'requeue'));
});

test('operator entries run with force, label entries without', async () => {
  const { calls, deps } = fake([op(7), label(8)]);
  await workOnce(deps, ctl, { n: 0 });
  await workOnce(deps, ctl, { n: 0 });
  assert.deepEqual(calls.filter(([k]) => k === 'run').map(([, a]) => a), [[7, true], [8, false]]);
});

test('a label entry that lost its eligibility is dropped, not run; when eligibility cannot be read the entry goes back', async () => {
  const lost = fake([label(9)], { eligible: async () => ({ ok: false, why: 'carries In Review' }) });
  assert.equal(await workOnce(lost.deps, ctl, { n: 0 }), 9);
  assert.ok(!lost.calls.some(([k]) => k === 'run' || k === 'requeue'));
  const unknown = fake([label(10)], { eligible: async () => 'unknown' });
  assert.equal(await workOnce(unknown.deps, ctl, { n: 0 }), 'idle');
  assert.ok(!unknown.calls.some(([k]) => k === 'run'));
  assert.equal(unknown.q[0]!.iid, 10);
  // An operator's entry is not re-checked against the label.
  const operator = fake([op(11)], { eligible: async () => ({ ok: false, why: 'no label' }) });
  await workOnce(operator.deps, ctl, { n: 0 });
  assert.ok(operator.calls.some(([k]) => k === 'run'));
});

test('held work takes nothing', async () => {
  const { calls, deps } = fake([label(12)], { held: () => 'paused' });
  assert.equal(await workOnce(deps, ctl, { n: 0 }), 'idle');
  assert.ok(!calls.some(([k]) => k === 'take'));
  const empty = fake([]);
  assert.equal(await workOnce(empty.deps, ctl, { n: 0 }), 'idle');
});

test('two API-error blocks in a row pause the worker; anything in between resets the count', async () => {
  const outcomes: Array<{ status: RunJournal['status']; api: boolean }> = [];
  const run = (entries: QueueEntry[], seq: Array<{ status: RunJournal['status']; api: boolean }>) => {
    const f = fake(entries, {
      runTicket: async (iid) => {
        const o = seq.shift()!; outcomes.push(o);
        f.journals.set(iid, { iid, status: o.status, stoppedBy: o.api ? 'api-error' : undefined, blockedWhy: 'the API refused the session: prompt is too long' });
        return { status: o.status, claimed: true };
      },
    });
    return f;
  };
  const apart = run([label(20), label(21), label(22)], [{ status: 'blocked', api: true }, { status: 'done', api: false }, { status: 'blocked', api: true }]);
  const s1 = { n: 0 };
  for (let i = 0; i < 3; i += 1) await workOnce(apart.deps, ctl, s1);
  assert.ok(!apart.calls.some(([k]) => k === 'pause'));

  const inARow = run([label(23), label(24)], [{ status: 'blocked', api: true }, { status: 'blocked', api: true }]);
  const s2 = { n: 0 };
  await workOnce(inARow.deps, ctl, s2);
  await workOnce(inARow.deps, ctl, s2);
  const paused = inARow.calls.filter(([k]) => k === 'pause');
  assert.equal(paused.length, 1);
  assert.match(String(paused[0]![1]), /^two tickets in a row were blocked by an API error — check the machine: the API refused the session: prompt is too long$/);
  assert.ok(inARow.calls.some(([k]) => k === 'alert'));
  assert.equal(s2.n, 0);
});

test('a take that throws is logged and the loop carries on', async () => {
  let takes = 0; let stops = 0;
  const { deps } = fake([], { takeNext: () => { takes += 1; if (takes === 1) throw new Error('EACCES state/queue'); return null; } });
  await workerLoop({ stopping: () => (stops += 1) > 3, nap: async () => {} }, deps);
  assert.ok(takes >= 2, 'the loop went on after the throw');
});

test('an entry GitLab cannot answer for goes back and the worker naps, rather than spinning', async () => {
  let naps = 0; let runs = 0; let ticks = 0;
  const { q, deps } = fake([op(30), label(31)], {
    runTicket: async (): Promise<RunTicketResult> => { runs += 1; return { status: 'aborted', claimed: false, retry: true }; },
  });
  await workerLoop({ stopping: () => (ticks += 1) > 5, nap: async () => { naps += 1; } }, deps);
  assert.equal(naps, runs, 'every retry is followed by a nap');
  assert.equal(q[0]!.iid, 30, 'the entry is back at the head');
});

test('an entry GitLab says does not exist is dropped, and the one behind it runs', async () => {
  const ran: number[] = [];
  const { q, deps } = fake([op(32), label(33)], {
    runTicket: async (iid): Promise<RunTicketResult> => { ran.push(iid); return iid === 32 ? { status: 'aborted', claimed: false } : { status: 'done', claimed: true }; },
  });
  const streak = { n: 0 };
  await workOnce(deps, ctl, streak);
  await workOnce(deps, ctl, streak);
  assert.deepEqual(ran, [32, 33]);
  assert.equal(q.length, 0);
});

test('a finished or dropped entry is released; one whose run throws goes back to the head', async () => {
  const finished = fake([label(40)]);
  await workOnce(finished.deps, ctl, { n: 0 });
  assert.deepEqual(finished.calls.filter(([k]) => k === 'done').map(([, a]) => a), [40]);
  const dropped = fake([label(41)], { eligible: async () => ({ ok: false, why: 'carries In Review' }) });
  await workOnce(dropped.deps, ctl, { n: 0 });
  assert.deepEqual(dropped.calls.filter(([k]) => k === 'done').map(([, a]) => a), [41]);
  const e = op(42);
  const threw = fake([e], { runTicket: async () => { throw new Error('ENOSPC: no space left on device'); } });
  await assert.rejects(workOnce(threw.deps, ctl, { n: 0 }), /ENOSPC/);
  assert.equal(threw.calls.find(([k]) => k === 'requeue')![1], e);
  assert.ok(!threw.calls.some(([k]) => k === 'done'));
});

test('the loop first recovers what a conductor that died left in flight', async () => {
  const { calls, deps } = fake([]);
  await workerLoop({ stopping: () => true, nap: async () => {} }, deps);
  assert.equal(calls[0]![0], 'recover');
});
