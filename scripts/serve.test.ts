import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import '../src/lib/test-scratch-home.js';
import '../src/lib/test-project-env.js';
import { RUNS, RUNS_ARCHIVE } from '../src/lib/config.js';
import { rows } from './serve.js';

test('rows lists live and archived runs newest first with summaries', () => {
  mkdirSync(join(RUNS, '5'), { recursive: true });
  writeFileSync(join(RUNS, '5', 'run.json'), JSON.stringify({ runId: 'r-5', iid: 5, project: 'erp', title: 'five', url: 'u', createdAt: 50, status: 'done', stoppedAt: 60, phases: [] }));
  mkdirSync(join(RUNS_ARCHIVE, '4-r-4'), { recursive: true });
  writeFileSync(join(RUNS_ARCHIVE, '4-r-4', 'run.json'), JSON.stringify({ runId: 'r-4', iid: 4, project: 'erp', title: 'four', url: 'u', createdAt: 40, status: 'blocked', stoppedAt: 45, phases: [] }));
  const r = rows();
  assert.deepEqual(r.map((x) => x.iid), [5, 4]);
  assert.equal(r[1]!.archived, '4-r-4');
  assert.equal(r[0]!.durationMs, 10);
});

test('POST /run queues a valid iid and rejects the rest', async () => {
  const { handleRun } = await import('./serve.js');
  assert.deepEqual(await handleRun('iid=412'), { code: 303, location: '/?queued=412' });
  assert.equal((await handleRun('iid=abc')).code, 400);
  assert.equal((await handleRun('iid=-1')).code, 400);
  assert.equal((await handleRun('')).code, 400);
  const { queued } = await import('../src/lib/queue.js');
  assert.deepEqual(queued().map((q) => q.iid), [412]);
});
test('the index shows queued tickets and the conductor state', async () => {
  const { index } = await import('./serve.js');
  const html = index();
  assert.ok(html.includes('name="iid"'));                 // the ticket box
  assert.ok(html.includes('#412') && html.includes('queued'));
  assert.ok(/conductor (running|not running)/.test(html));
});
test('the index lists the live run first, marked running, and confirms a queued ticket', async () => {
  const { index } = await import('./serve.js');
  mkdirSync(join(RUNS, '6'), { recursive: true });
  writeFileSync(join(RUNS, '6', 'run.json'), JSON.stringify({ runId: 'r-6', iid: 6, project: 'erp', title: 'six', url: 'u', createdAt: 10, status: 'running', pid: process.pid, phases: [] }));
  const html = index(new URLSearchParams('queued=412'));
  assert.ok(html.indexOf('/run/6"') < html.indexOf('/run/5"'), 'the live run comes before newer finished ones');
  assert.ok(html.includes('● running'));
  assert.ok(html.includes('#412 queued — the conductor picks it up on its next tick (within 60 s)'));
});
test('a POST is refused from any origin but the dashboard itself', async () => {
  const { sameOrigin } = await import('./serve.js');
  assert.equal(sameOrigin({}, 8787), true);                                              // curl: no header
  assert.equal(sameOrigin({ origin: 'http://localhost:8787' }, 8787), true);
  assert.equal(sameOrigin({ referer: 'http://127.0.0.1:8787/?queued=4' }, 8787), true);
  assert.equal(sameOrigin({ origin: 'https://evil.example' }, 8787), false);
  assert.equal(sameOrigin({ origin: 'http://localhost:9999' }, 8787), false);
  assert.equal(sameOrigin({ origin: 'null' }, 8787), false);                              // sandboxed frame, file://
  assert.equal(sameOrigin({ referer: 'https://evil.example/x' }, 8787), false);
});
test('POST /run refuses a ticket whose run is live right now', async () => {
  const { handleRun } = await import('./serve.js');
  mkdirSync(join(RUNS, '9'), { recursive: true });
  writeFileSync(join(RUNS, '9', 'run.json'), JSON.stringify({ runId: 'r-9', iid: 9, project: 'erp', title: 'nine', url: 'u', createdAt: 90, status: 'running', pid: process.pid, phases: [] }));
  assert.deepEqual(await handleRun('iid=9'), { code: 409, body: '#9 is running right now' });
  const { queued } = await import('../src/lib/queue.js');
  assert.ok(!queued().some((q) => q.iid === 9), 'a live ticket is not queued behind itself');
  // The same ticket once its run has finished is queued as usual.
  writeFileSync(join(RUNS, '9', 'run.json'), JSON.stringify({ runId: 'r-9', iid: 9, project: 'erp', title: 'nine', url: 'u', createdAt: 90, status: 'done', stoppedAt: 95, pid: process.pid, phases: [] }));
  assert.deepEqual(await handleRun('iid=9'), { code: 303, location: '/?queued=9' });
});
test('the index names the two new columns', async () => {
  const { index } = await import('./serve.js');
  const html = index();
  assert.ok(html.includes('<th>Handoffs</th>') && html.includes('<th>Orch. share</th>'));
});

test('refusalForBinding: a non-loopback host with no token is refused by name; loopback or a token is fine', async () => {
  const { refusalForBinding } = await import('./serve.js');
  assert.match(refusalForBinding('0.0.0.0', '')!, /ONESHOT_DASHBOARD_TOKEN/);
  assert.equal(refusalForBinding('127.0.0.1', ''), null);
  assert.equal(refusalForBinding('localhost', ''), null);
  assert.equal(refusalForBinding('0.0.0.0', 'secret'), null);
});

test('authorised: no token means open; with a token only Basic auth carrying it passes', async () => {
  const { authorised } = await import('./serve.js');
  const basic = (pw: string): string => `Basic ${Buffer.from(`anyone:${pw}`).toString('base64')}`;
  assert.equal(authorised({ headers: {} } as never, ''), true);
  assert.equal(authorised({ headers: { authorization: basic('secret') } } as never, 'secret'), true);
  assert.equal(authorised({ headers: { authorization: basic('wrong') } } as never, 'secret'), false);
  assert.equal(authorised({ headers: {} } as never, 'secret'), false);
  assert.equal(authorised({ headers: { authorization: 'Bearer secret' } } as never, 'secret'), false);
});

test('sameOrigin off loopback: the page must come from the host the browser addressed, read from the request', async () => {
  const { sameOrigin } = await import('./serve.js');
  assert.equal(sameOrigin({ origin: 'http://172.30.1.64:8788', host: '172.30.1.64:8788' }, 8788, '0.0.0.0'), true);
  assert.equal(sameOrigin({ origin: 'http://evil.example:8788', host: '172.30.1.64:8788' }, 8788, '0.0.0.0'), false, 'same port is not the same site');
  assert.equal(sameOrigin({ origin: 'http://172.30.1.64:8788', host: '172.30.1.64:8788' }, 8788, '172.30.1.64'), true);
  assert.equal(sameOrigin({ origin: 'http://evil.example:8788', host: 'evil.example:8788' }, 8788, '172.30.1.64'), false, 'a forged Host header does not make a foreign page ours');
  assert.equal(sameOrigin({ origin: 'http://localhost:8787', host: 'localhost:8787' }, 8787, '127.0.0.1'), true);
});

test('the index carries the top bar and an Evals column with each run\'s count', async () => {
  const { index } = await import('./serve.js');
  mkdirSync(join(RUNS, '7'), { recursive: true });
  writeFileSync(join(RUNS, '7', 'run.json'), JSON.stringify({ runId: 'r-7', iid: 7, project: 'erp', title: 'seven', url: 'u', createdAt: 70, status: 'done', stoppedAt: 80, phases: [] }));
  writeFileSync(join(RUNS, '7', 'evals.json'), JSON.stringify({ iid: 7, rounds: [
    { n: 1, agent: 'solo-design', stage: 'design', attempt: 0, at: 't', pass: true, issues: [], repaired: false, unresolved: false },
    { n: 2, agent: 'solo-plan', stage: 'plan', attempt: 0, at: 't', pass: false, issues: [{ kind: 'k', detail: 'd' }], repaired: false, unresolved: false },
    { n: 3, agent: 'solo-plan', stage: 'plan', attempt: 1, at: 't', pass: false, issues: [{ kind: 'k', detail: 'd' }], repaired: false, unresolved: true }] }));
  const html = index();
  assert.ok(html.includes('Jam · non-deterministic · one orchestrator'));
  assert.ok(html.includes('<th>Evals</th>'));
  assert.ok(/1\/2[^<]*<span class="warn">1 unresolved<\/span>/.test(html), 'passed/graded with the unresolved count in amber');
});
