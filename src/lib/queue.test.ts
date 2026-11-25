import './test-scratch-home.js';
import './test-project-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { enqueue, queued, dequeue, remove, conductorLive, startConductor, takeNext, requeue, isOperator, done, recoverInflight, QUEUE_DIR, INFLIGHT_DIR } from './queue.js';
import { PID_FILE, RUNS } from './config.js';

test('enqueue is idempotent and queued() is oldest-first', () => {
  const a = enqueue(412, 'dashboard'); const b = enqueue(99); const again = enqueue(412);
  assert.equal(again.requestedAt, a.requestedAt);
  assert.deepEqual(queued().map((q) => q.iid), [412, 99]);
  assert.equal(b.by, 'cli');
});
test('dequeue removes the oldest; remove() deletes by iid', () => {
  assert.equal(dequeue()!.iid, 412);
  assert.equal(remove(99), true);
  assert.equal(remove(99), false);
  assert.equal(dequeue(), null);
});
test('a malformed queue file is skipped, not fatal', () => {
  mkdirSync(QUEUE_DIR, { recursive: true });
  writeFileSync(`${QUEUE_DIR}/notanumber.json`, '{');
  // A file that names another ticket than its own would never be removed by dequeue(): skipped too.
  writeFileSync(`${QUEUE_DIR}/5.json`, JSON.stringify({ iid: 7, requestedAt: 1, by: 'cli' }));
  assert.deepEqual(queued(), []);
  assert.equal(remove(5), true);
});
test('conductorLive reads the pid file', () => {
  mkdirSync(dirname(PID_FILE), { recursive: true });
  writeFileSync(PID_FILE, `${process.pid}\n`);
  assert.deepEqual(conductorLive(), { live: true, pid: process.pid });
  writeFileSync(PID_FILE, '999999\n');
  assert.equal(conductorLive().live, false);
});
test('startConductor refuses while a conductor is live', () => {
  writeFileSync(PID_FILE, `${process.pid}\n`);
  // Asserted first: were the pid file misread, the call below would spawn a real conductor.
  assert.equal(conductorLive().live, true);
  assert.deepEqual(startConductor(), { started: false, why: `already running (pid ${process.pid})` });
  writeFileSync(PID_FILE, '999999\n');
});
/** Each test below starts from an empty queue and no run journal. */
function clear(): void {
  rmSync(QUEUE_DIR, { recursive: true, force: true });
  rmSync(RUNS, { recursive: true, force: true });
}

test('takeNext hands over the head only when no run is live', () => {
  clear();
  enqueue(31); enqueue(32);
  // A run journalled as running under a live pid: the queue is left alone.
  mkdirSync(join(RUNS, '3'), { recursive: true });
  const journal = { runId: 'r-3', iid: 3, project: 'erp', title: 't', url: 'u', createdAt: 1, status: 'running', pid: process.pid, phases: [] };
  writeFileSync(join(RUNS, '3', 'run.json'), JSON.stringify(journal));
  assert.equal(takeNext(), null);
  assert.deepEqual(queued().map((q) => q.iid), [31, 32]);
  // That run over: the head is taken, and only it.
  writeFileSync(join(RUNS, '3', 'run.json'), JSON.stringify({ ...journal, status: 'done', stoppedAt: 2 }));
  assert.equal(takeNext()!.iid, 31);
  assert.equal(existsSync(join(QUEUE_DIR, '31.json')), false);
  assert.deepEqual(queued().map((q) => q.iid), [32]);
});

test('operator entries come before label entries, each oldest first', () => {
  clear();
  enqueue(10, 'label'); enqueue(11, 'label'); enqueue(12, 'dashboard'); enqueue(13, 'cli');
  assert.deepEqual(queued().map((q) => q.iid), [12, 13, 10, 11]);
  assert.equal(isOperator(queued()[0]!), true);
  assert.equal(isOperator(queued()[2]!), false);
});

test('an operator request upgrades a label entry', () => {
  clear();
  enqueue(20, 'label'); enqueue(21, 'dashboard');
  const up = enqueue(20, 'dashboard');
  assert.equal(up.by, 'dashboard');
  assert.deepEqual(queued().map((q) => q.iid), [21, 20]);
  assert.equal(readdirSync(QUEUE_DIR).filter((f) => f === '20.json').length, 1);
  // A label sighting never downgrades the operator's request.
  assert.equal(enqueue(20, 'label').by, 'dashboard');
  assert.deepEqual(queued().map((q) => [q.iid, q.by]), [[21, 'dashboard'], [20, 'dashboard']]);
});

test('requeue puts an entry back at the head of its band', () => {
  clear();
  enqueue(30, 'label'); enqueue(31, 'label');
  const e = takeNext()!;
  assert.equal(e.iid, 30);
  requeue(e);
  assert.equal(queued()[0]!.iid, 30);
  assert.deepEqual(queued()[0], e);
});

test('a label entry file is read back', () => {
  clear();
  mkdirSync(QUEUE_DIR, { recursive: true });
  writeFileSync(join(QUEUE_DIR, '40.json'), JSON.stringify({ iid: 40, requestedAt: 5, by: 'label' }));
  assert.deepEqual(queued(), [{ iid: 40, requestedAt: 5, by: 'label' }]);
});

test('a taken entry stays on disk until its run is done; recovery after a hard stop puts it back at the head', () => {
  clear();
  enqueue(50, 'dashboard'); enqueue(51, 'label');
  const e = takeNext()!;
  assert.equal(e.iid, 50);
  assert.deepEqual(queued().map((q) => q.iid), [51], 'not listed while it runs');
  assert.equal(existsSync(join(INFLIGHT_DIR, '50.json')), true, 'but still on disk');
  // The conductor died with the run in flight: the next boot recovers it.
  assert.deepEqual(recoverInflight(), [50]);
  assert.deepEqual(queued()[0], e);
  assert.equal(existsSync(join(INFLIGHT_DIR, '50.json')), false);
  // Taken again and finished: gone for good.
  done(takeNext()!);
  assert.equal(existsSync(join(INFLIGHT_DIR, '50.json')), false);
  assert.deepEqual(queued().map((q) => q.iid), [51]);
  assert.deepEqual(recoverInflight(), []);
});

test('requeue clears the in-flight copy', () => {
  clear();
  enqueue(52, 'dashboard');
  const e = takeNext()!;
  requeue(e);
  assert.equal(existsSync(join(INFLIGHT_DIR, '52.json')), false);
  assert.deepEqual(queued(), [e]);
});
