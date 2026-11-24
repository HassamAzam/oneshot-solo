import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import '../src/lib/test-scratch-home.js';
import '../src/lib/test-project-env.js';
import { RUNS } from '../src/lib/config.js';
import { answer, archiveName, hostPort, parse } from './board-feed.js';

test('parse reads each command and its arguments', () => {
  assert.deepEqual(parse(['runs']), { cmd: 'runs' });
  assert.deepEqual(parse(['conductor-start']), { cmd: 'conductor-start' });
  assert.deepEqual(parse(['queue', '412']), { cmd: 'queue', iid: 412 });
  assert.deepEqual(parse(['report', '5', '5-r-abc', '172.30.1.64:3101']),
    { cmd: 'report', iid: 5, archived: '5-r-abc', host: '172.30.1.64', port: 3101 });
  assert.deepEqual(parse(['report', '5', '', 'nonsense']), { cmd: 'report', iid: 5, archived: null, host: null, port: null });
});

test('parse refuses another ticket\'s archive, a path, and anything that is not a ticket', () => {
  assert.throws(() => parse(['report', '5', '6-r-abc']), /bad archive name/);
  assert.throws(() => parse(['report', '5', '5-../../etc']), /bad archive name/);
  assert.throws(() => parse(['report', '5', 'a/5-r']), /bad archive name/);
  assert.throws(() => parse(['queue', '-1']), /not a ticket number/);
  assert.throws(() => parse(['queue', 'abc']), /not a ticket number/);
  assert.throws(() => parse(['rm']), /unknown command/);
  assert.equal(archiveName(5, undefined), null);
  assert.deepEqual(hostPort('[::1]:3101'), { host: '[::1]', port: 3101 });
  assert.equal(hostPort('evil"><script>:1'), null);
});

test('runs lists the live run first with the queue, the conductor and the Jam identity', async () => {
  mkdirSync(join(RUNS, '31'), { recursive: true });
  writeFileSync(join(RUNS, '31', 'run.json'), JSON.stringify({ runId: 'r-31', iid: 31, project: 'erp', title: 'done one', url: 'u', createdAt: 99, status: 'done', stoppedAt: 120, phases: [] }));
  mkdirSync(join(RUNS, '32'), { recursive: true });
  writeFileSync(join(RUNS, '32', 'run.json'), JSON.stringify({ runId: 'r-32', iid: 32, project: 'erp', title: 'live one', url: 'u', createdAt: 10, status: 'running', pid: process.pid, phases: [] }));
  const out = await answer({ cmd: 'runs' }) as { runs: Array<{ iid: number; live: boolean }>; identity: { name: string }; conductor: { live: boolean }; tickMs: number };
  assert.equal(out.runs[0]!.iid, 32);
  assert.equal(out.runs[0]!.live, true);
  assert.equal(out.identity.name, 'Jam');
  assert.equal(typeof out.conductor.live, 'boolean');
  assert.equal(out.tickMs, 60_000);
});

test('queue queues a ticket and refuses one whose run is live', async () => {
  assert.deepEqual(await answer({ cmd: 'queue', iid: 77 }), { queued: 77 });
  const refused = await answer({ cmd: 'queue', iid: 32 }) as { refused: string; code: number };
  assert.equal(refused.code, 409);
  assert.match(refused.refused, /running right now/);
});

test('report renders a run\'s page with the board\'s address in the Jam bar, and 404s a missing one', async () => {
  const page = await answer({ cmd: 'report', iid: 31, archived: null, host: '172.30.1.64', port: 3101 }) as { code: number; html: string };
  assert.equal(page.code, 200);
  assert.ok(page.html.includes('Jam · non-deterministic · one orchestrator · 172.30.1.64:3101'));
  assert.deepEqual(await answer({ cmd: 'report', iid: 999, archived: null, host: null, port: null }), { code: 404, html: '' });
});
