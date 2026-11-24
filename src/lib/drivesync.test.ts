import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './test-scratch-home.js';
import './test-project-env.js';
import { artifactDir, artifactFiles, runDir } from './config.js';
import { driveConfig, packInputFor, syncDrive } from './drivesync.js';
import { packEntries } from './drivepack.js';
import type { RunJournal } from './journal.js';

const journal = (iid: number): RunJournal => ({
  runId: `r-${iid}`, iid, project: 'erp', title: 'T', url: `https://gitlab.example.com/acme/erp/-/issues/${iid}`,
  createdAt: 1, status: 'done', merged: true, mrIid: 3, mrUrl: 'https://gitlab.example.com/acme/erp/-/merge_requests/3', branch: 'oneshot/x',
  phases: [{ phase: 'ticket', lap: 1, status: 'ok', startedAt: 1, endedAt: 2 }],
});

test('packInputFor reads every Solo artifact the run left and nothing it did not', () => {
  const iid = 41;
  const dir = artifactDir(iid);
  mkdirSync(dir, { recursive: true });
  const f = artifactFiles(dir, iid);
  writeFileSync(f.ticket, '# ticket');
  writeFileSync(f.plan, '# plan');
  writeFileSync(f.cases, JSON.stringify([{ id: 'C1', title: 'first', verdict: 'pass' }, 'junk']));
  writeFileSync(f.result, JSON.stringify({ summary: 'done it', assumptions: [] }));
  writeFileSync(f.ledger, '## 1 · solo-plan · x');
  writeFileSync(join(dir, 'C1-pass.png'), 'png');
  writeFileSync(join(dir, 'notes.txt'), 'not a shot');
  writeFileSync(join(dir, '._C1-pass.png'), 'a resource fork from a Mac, not a screenshot');
  writeFileSync(join(runDir(iid), 'evals.json'), JSON.stringify({ iid, rounds: [] }));
  const input = packInputFor(journal(iid));
  assert.equal(input.ticketMd, '# ticket');
  assert.equal(input.planMd, '# plan');
  assert.equal(input.reproMd, null);
  assert.equal(input.designMd, null);
  assert.equal(input.verifyMd, null);
  assert.deepEqual(input.cases, [{ id: 'C1', title: 'first', verdict: 'pass' }]);
  assert.deepEqual(input.result, { summary: 'done it', assumptions: [] });
  assert.equal(input.ledgerMd, '## 1 · solo-plan · x');
  assert.deepEqual(input.evals, { iid, rounds: [] });
  assert.deepEqual(input.shots, [{ file: 'C1-pass.png', path: join(dir, 'C1-pass.png'), caption: 'C1 — first (pass)', caseId: 'C1' }]);
  assert.equal(input.merged, true);
  assert.deepEqual(packEntries(input).map((e) => e.key),
    ['readme', 'ticket', 'plan', 'testcases', 'result', 'handoffs', 'evals', 'demo-pdf', 'shot:C1-pass.png']);
});

test('a malformed cases.json or result.json reads as absent rather than throwing', () => {
  const iid = 42;
  const dir = artifactDir(iid);
  mkdirSync(dir, { recursive: true });
  const f = artifactFiles(dir, iid);
  writeFileSync(f.cases, '{not json');
  writeFileSync(f.result, '[1,2]');
  const input = packInputFor(journal(iid));
  assert.equal(input.cases, null);
  assert.equal(input.result, null);
  assert.equal(input.evals, null);
});

test('Drive is off, and a sync is a no-op, unless both the root and the credentials are set', async () => {
  delete process.env.ONESHOT_GDRIVE_ROOT;
  delete process.env.ONESHOT_GDRIVE_CREDENTIALS;
  assert.equal(driveConfig(), null);
  assert.equal(await syncDrive(41), null);
  process.env.ONESHOT_GDRIVE_ROOT = 'root';
  assert.equal(driveConfig(), null);
  process.env.ONESHOT_GDRIVE_CREDENTIALS = '~/x.json';
  assert.equal(driveConfig()?.root, 'root');
  assert.ok(driveConfig()!.credentials.endsWith('/x.json') && !driveConfig()!.credentials.startsWith('~'));
  delete process.env.ONESHOT_GDRIVE_ROOT;
  delete process.env.ONESHOT_GDRIVE_CREDENTIALS;
});
