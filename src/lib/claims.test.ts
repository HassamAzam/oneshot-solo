import { test } from 'node:test';
import assert from 'node:assert/strict';
import './test-project-env.js';
import { activeClaims, claimNoteBody, foreignClaim, parseClaims, stoppedRuns } from './claims.js';
import type { IssueNote } from './gitlab.js';

const HOUR = 3_600_000;
const now = Date.parse('2026-11-20T12:00:00Z');
const at = (hoursAgo: number): string => new Date(now - hoursAgo * HOUR).toISOString();
const note = (id: number, body: string, over: Partial<IssueNote> = {}): IssueNote => ({ id, body, created_at: at(1), author: { username: 'bot' }, ...over });
const claim = (id: number, runId: string, hoursAgo = 1, operator = 'server-1'): IssueNote =>
  note(id, `Oneshot claimed this ticket — run \`${runId}\` (${operator}).\n\n<!-- oneshot:claim:${runId} -->`, { created_at: at(hoursAgo) });

test('a Oneshot claim note parses to its run id, note id and author', () => {
  const [c] = parseClaims([claim(10, 'r-abc-123456')]);
  assert.deepEqual({ noteId: c!.noteId, runId: c!.runId, author: c!.author }, { noteId: 10, runId: 'r-abc-123456', author: 'bot' });
});

test('claimNoteBody carries the phrase the claim regex matches and the hidden marker', () => {
  const body = claimNoteBody('r-mv7-00ff00', 'server-1-solo');
  assert.equal(parseClaims([note(1, body)])[0]!.runId, 'r-mv7-00ff00');
  assert.match(body, /<!-- oneshot:claim:r-mv7-00ff00 -->/);
  assert.match(body, /\(server-1-solo\)/);
});

test('a claim followed by a later "Oneshot stopped" note naming its run is not live', () => {
  const notes = [claim(10, 'r-aaa-000001'), note(11, 'Oneshot stopped: **it broke**\n\nRun `r-aaa-000001`, 3m.\n\n<!-- oneshot:stop:r-aaa-000001 -->')];
  assert.deepEqual([...stoppedRuns(notes)], [['r-aaa-000001', 11]]);
  assert.deepEqual(activeClaims(notes, now), []);
});

test('a claim older than the stale bound with no stop note is not live; a younger one is', () => {
  const notes = [claim(10, 'r-old-000001', 30), claim(12, 'r-new-000002', 2)];
  assert.deepEqual(activeClaims(notes, now, 24 * HOUR).map((c) => c.runId), ['r-new-000002']);
});

test('a system note that quotes "stopped" and a run id ends nothing', () => {
  const notes = [claim(10, 'r-aaa-000001'), note(11, 'mentioned in merge request !5 — Oneshot stopped r-aaa-000001', { system: true })];
  assert.deepEqual(activeClaims(notes, now).map((c) => c.runId), ['r-aaa-000001']);
});

test('foreignClaim is the oldest live claim that is not this desk\'s own run, else null', () => {
  const notes = [claim(10, 'r-theirs-000001', 3), claim(11, 'r-mine-000002', 2)];
  assert.equal(foreignClaim(notes, 'r-mine-000002', now)!.runId, 'r-theirs-000001');
  assert.equal(foreignClaim([claim(11, 'r-mine-000002', 2)], 'r-mine-000002', now), null);
  assert.equal(foreignClaim([], null, now), null);
});

test('a Solo finish note (merged / opened / stopped marker) ends the claim of the run it names', () => {
  const notes = [claim(10, 'r-aaa-000001'), note(11, 'Oneshot merged !7\n\nRun `r-aaa-000001`, 40m.\n\n<!-- oneshot:merged:r-aaa-000001 -->')];
  assert.deepEqual(activeClaims(notes, now), []);
});
