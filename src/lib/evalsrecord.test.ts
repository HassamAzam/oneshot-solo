import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-project-env.js';
import './test-scratch-home.js';
import { appendRound, evalsPath, readEvals, summarise, verdictOf, type EvalRound } from './evalsrecord.js';

const dir = mkdtempSync(join(tmpdir(), 'oneshot-evals-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const round = (n: number, pass: boolean, attempt: 0 | 1 = 0, stage: EvalRound['stage'] = 'plan', agent = 'solo-plan'): EvalRound => ({
  n, agent, stage, attempt, at: '2026-11-20T10:00:00Z', pass, issues: pass ? [] : [{ kind: 'x', detail: `issue on ${n}` }],
  repaired: attempt === 1 && pass, unresolved: attempt === 1 && !pass,
});

test('readEvals is null when the run has no record', () => {
  assert.equal(readEvals(join(dir, 'none')), null);
});

test('appendRound creates the file and keeps rounds in order; the file is plain JSON', () => {
  const run = join(dir, 'r1'); mkdirSync(run);
  appendRound(run, 7, round(1, true));
  appendRound(run, 7, round(2, false));
  const rec = readEvals(run);
  assert.ok(rec && rec !== 'unreadable');
  assert.equal(rec.iid, 7);
  assert.deepEqual(rec.rounds.map((r) => r.n), [1, 2]);
  assert.equal(JSON.parse(readFileSync(evalsPath(run), 'utf8')).rounds.length, 2);
  assert.equal(existsSync(`${evalsPath(run)}.tmp`), false, 'the temp file is renamed away');
});

test('a malformed record reads as unreadable, never throws', () => {
  const run = join(dir, 'r2'); mkdirSync(run);
  writeFileSync(evalsPath(run), '{not json');
  assert.equal(readEvals(run), 'unreadable');
});

test('summarise counts one item per stage dispatch: a repair pairs with the failed round before it', () => {
  const rounds = [round(1, true, 0, 'design', 'solo-design'), round(2, false), round(3, true, 1), round(4, false, 0, 'cases', 'solo-cases'), round(5, false, 1, 'cases', 'solo-cases')];
  assert.deepEqual(summarise(rounds), { graded: 3, passed: 1, repaired: 1, unresolved: 1 });
  assert.deepEqual(summarise([round(1, false)]), { graded: 1, passed: 0, repaired: 0, unresolved: 0 }, 'a failed round with no repair yet is graded only');
});

test('verdictOf names the cell for one ledger entry', () => {
  assert.equal(verdictOf([round(1, true)]), 'pass');
  assert.equal(verdictOf([round(2, false)]), 'failed');
  assert.equal(verdictOf([round(3, true, 1)]), 'repaired');
  assert.equal(verdictOf([round(5, false, 1)]), 'unresolved');
  assert.equal(verdictOf([]), null);
});
