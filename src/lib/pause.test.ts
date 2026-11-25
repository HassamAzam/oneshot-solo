import './test-scratch-home.js';
import './test-project-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PAUSE } from './config.js';
import { pauseReason, pauseWorker } from './pause.js';

test('pauseWorker writes the reason; pauseReason reads it back', () => {
  rmSync(PAUSE, { force: true });
  assert.equal(pauseReason(), null);
  pauseWorker('the API refused the session: Claude Code 2.0.77 does not support this model');
  assert.match(readFileSync(PAUSE, 'utf8'), /^\d{4}-\d\d-\d\dT[\d:.]+Z the API refused the session: Claude Code 2\.0\.77/);
  assert.equal(pauseReason(), 'the API refused the session: Claude Code 2.0.77 does not support this model');
});

test('an empty PAUSE file, the operator\'s own touch, reads as paused', () => {
  mkdirSync(dirname(PAUSE), { recursive: true });
  writeFileSync(PAUSE, '');
  assert.equal(pauseReason(), 'paused');
  rmSync(PAUSE, { force: true });
});
