import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-scratch-home.js';
import './test-project-env.js';
import { artifactDir, artifactFiles, runDir } from './config.js';
import { driveConfig, othersOf, packInputFor, syncDrive } from './drivesync.js';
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
  assert.deepEqual(input.others.map((o) => o.rel), ['notes.txt'], 'every other file goes to Files/; the resource fork does not');
  assert.equal(input.evalsPath, join(runDir(iid), 'evals.json'));
  assert.deepEqual(packEntries(input).map((e) => e.key),
    ['readme', 'ticket', 'plan', 'testcases', 'result', 'handoffs', 'evals', 'evals-raw', 'demo-pdf', 'shot:C1-pass.png', 'file:notes.txt']);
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

test('othersOf skips dotfiles, the named artifacts and top-level screenshots, and walks subfolders', () => {
  const iid = 8888;
  const dir = mkdtempSync(join(tmpdir(), 'solo-art-'));
  const f = artifactFiles(dir, iid);
  for (const p of [f.plan, f.cases, f.ticket, f.result, f.ledger]) writeFileSync(p, 'x');
  writeFileSync(join(dir, 'C1-pass.png'), 'png');
  writeFileSync(join(dir, '._C1-pass.png'), 'fork');
  writeFileSync(join(dir, 'test-data.json'), '{}');
  writeFileSync(join(dir, '.DS_Store'), 'x');
  mkdirSync(join(dir, 'sub', '.hidden'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'C9.png'), 'png');
  writeFileSync(join(dir, 'sub', '.hidden', 'x.txt'), 'x');
  const others = othersOf(dir, f);
  assert.deepEqual(others.map((o) => o.rel), ['sub/C9.png', 'test-data.json']);
  assert.equal(others[1]!.bytes, 2);
  assert.equal(others[1]!.path, join(dir, 'test-data.json'));
});

test('a handed-off journal reaches the pack: the README says so and lists the findings', () => {
  const iid = 43;
  mkdirSync(artifactDir(iid), { recursive: true });
  const input = packInputFor({ ...journal(iid), merged: false, status: 'done', handedOff: true, handoffFindings: ['GitLab says conflict'] });
  assert.equal(input.handedOff, true);
  assert.deepEqual(input.handoffFindings, ['GitLab says conflict']);
  const readme = (packEntries(input)[0]!.source as { text: string }).text;
  assert.match(readme, /handed over for review/);
  assert.match(readme, /## Look at this before merging\n- GitLab says conflict/);
});

test('othersOf never follows a link out of artifacts/, to a file, a folder or itself', () => {
  const iid = 8889;
  const dir = mkdtempSync(join(tmpdir(), 'solo-art-'));
  const outside = mkdtempSync(join(tmpdir(), 'solo-wt-'));
  writeFileSync(join(outside, 'local_settings.py'), 'SECRET_KEY = "x"');
  writeFileSync(join(dir, 'kept.txt'), 'x');
  symlinkSync(outside, join(dir, 'worktree'));
  symlinkSync(join(outside, 'local_settings.py'), join(dir, 'settings.py'));
  symlinkSync(dir, join(dir, 'loop'));
  assert.deepEqual(othersOf(dir, artifactFiles(dir, iid)).map((o) => o.rel), ['kept.txt']);
});
