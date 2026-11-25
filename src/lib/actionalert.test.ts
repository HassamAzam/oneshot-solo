import { test } from 'node:test';
import assert from 'node:assert/strict';
import './test-scratch-home.js';
import './test-project-env.js';
import {
  gateForStop, notifyNeedsAction, resolveTester, rootText, testerNameFromLabel,
  type ActionDeps, type ActionLedger,
} from './actionalert.js';

test('a blocked run, a handed-over MR and a paused worker are gates for a developer', () => {
  assert.deepEqual(gateForStop('paused', ''), { key: 'paused', label: 'Solo paused — the machine needs a person', role: 'dev' });
  assert.deepEqual(gateForStop('blocked', 'worktree: git fetch failed'), { key: 'blocked', label: 'Blocked', role: 'dev' });
  assert.deepEqual(gateForStop('blocked', 'the orchestrator could not reach the plan'), { key: 'blocked', label: 'Blocked', role: 'dev' });
  assert.deepEqual(gateForStop('handoff', 'merge mode is manual'), { key: 'merge', label: 'MR ready to review and merge', role: 'dev' });
});

test('only person testing labels name a tester, across the project\'s real labels', () => {
  const real = ['AnoshaTesting', 'Arsal Testing', 'Automation Testing Done', 'Bilal Testing', 'E2E-Testing',
    'ExploratoryTesting', 'Fiza Testing', 'Gohar Testing', 'MahdeedTesting', 'MehtabTesting', 'Ready For Automation',
    'Ready for Automation Testing', 'Rikza Testing', 'Rimsha Testing', 'Testing', 'Usman Testing', 'ibrahim testing',
    'loadtesting', 'maaz-testing', 'next sprint testing', 'omer-testing', 'safa testing', 'testing-not-required',
    'zohaa-testing'];
  assert.deepEqual(real.map(testerNameFromLabel).filter(Boolean), [
    'anosha', 'arsal', 'bilal', 'fiza', 'gohar', 'mahdeed', 'mehtab', 'rikza', 'rimsha', 'usman', 'ibrahim', 'maaz',
    'omer', 'safa', 'zohaa',
  ]);
});

test('a tester resolves by override, then by the one member the name can only be', () => {
  assert.equal(resolveTester('arsal', ['arsal.t', 'x.y'], {}), 'arsal.t');
  assert.equal(resolveTester('usman', ['usman.a', 'usman.b'], {}), null);
  assert.equal(resolveTester('usman', ['usman.a', 'usman.b'], { usman: 'usman.b' }), 'usman.b');
  assert.equal(resolveTester('nobody', ['usman.a'], {}), null);
});

test('the channel message says the stop is Solo\'s', () => {
  assert.match(rootText({ iid: 1, title: 'T', url: 'u', line: 'l' }), /^:raising_hand: \*Needs action\* \(Solo\) — <u\|#1 T>\nl$/);
});

function harness(over: Partial<ActionDeps> = {}) {
  let ledger: ActionLedger = {};
  const posts: Array<{ text: string; thread?: string }> = [];
  let seq = 0;
  const deps: Partial<ActionDeps> = {
    channel: 'C1', owner: '',
    post: async (_c, text, thread) => { posts.push({ text, thread }); seq += 1; return `ts-${seq}`; },
    issue: async () => ({ assignees: ['dev.one'], labels: ['Loop', 'Oneshot Solo', 'Arsal Testing'] }),
    slackId: async (u) => ({ 'dev.one': 'UDEV', 'arsal.t': 'UQA' } as Record<string, string>)[u] ?? null,
    members: async () => ['arsal.t', 'dev.one'],
    overrides: () => ({}),
    load: () => ledger,
    save: (l) => { ledger = l; },
    ...over,
  };
  return { deps, posts, ledger: () => ledger };
}

const RUN = { iid: 9200, title: 'A ticket', url: 'https://gitlab.example/9200', runId: 'r-a-1' };
const BLOCKED = 'worktree: git fetch failed\nsecond line never shown';
const HANDOFF = 'merge mode is manual';

test('the first gate posts one channel message mentioning the assignee, with the reason\'s first line', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, h.deps);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0]!.thread, undefined);
  assert.match(h.posts[0]!.text, /Needs action.*#9200 A ticket/);
  assert.match(h.posts[0]!.text, /<@UDEV> · \*Blocked\* — worktree: git fetch failed$/);
});

test('a later gate on the same ticket is a thread reply', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, h.deps);
  await notifyNeedsAction({ ...RUN, runId: 'r-a-2' }, 'handoff', HANDOFF, h.deps);
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[1]!.thread, 'ts-1');
  assert.match(h.posts[1]!.text, /^<@UDEV> · \*MR ready to review and merge\* — merge mode is manual$/);
});

test('the same gate of the same run is told once, however often the run stops there', async () => {
  const h = harness();
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, h.deps);
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, h.deps);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.ledger()['9200']!.told, ['r-a-1:blocked']);
});

test('an unset channel posts nothing', async () => {
  const off = harness({ channel: '' });
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, off.deps);
  assert.equal(off.posts.length, 0);
});

test('an assignee Slack cannot name is written out, and the owner is mentioned when nobody resolves', async () => {
  const h = harness({ owner: 'UOWN', slackId: async () => null });
  await notifyNeedsAction(RUN, 'handoff', HANDOFF, h.deps);
  assert.match(h.posts[0]!.text, /<@UOWN> `dev\.one` · \*MR ready to review and merge\*/);
});

test('a failing post is swallowed and leaves the gate untold, so a later stop can try again', async () => {
  const h = harness({ post: async () => { throw new Error('slack down'); } });
  await notifyNeedsAction(RUN, 'blocked', BLOCKED, h.deps);
  assert.deepEqual(h.ledger(), {});
});
