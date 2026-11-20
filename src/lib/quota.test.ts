import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-project-env.js';
import './test-scratch-home.js';
import { PAUSE_QUOTA, STATE } from './config.js';
import { quotaParked } from './quota.js';

const peer = mkdtempSync(join(tmpdir(), 'oneshot-peer-'));
process.on('exit', () => rmSync(peer, { recursive: true, force: true }));
const peerFile = join(peer, 'PAUSE-QUOTA');
process.env.ONESHOT_PEER_STATE_DIRS = peer;
mkdirSync(STATE, { recursive: true });
const future = Date.now() + 3_600_000;
const past = Date.now() - 1_000;
const reset = (): void => { rmSync(PAUSE_QUOTA, { force: true }); rmSync(peerFile, { force: true }); };

test('an expired own park is removed and reads as not parked', () => {
  reset(); writeFileSync(PAUSE_QUOTA, JSON.stringify({ until: past }));
  assert.equal(quotaParked(), null);
  assert.equal(existsSync(PAUSE_QUOTA), false);
});

test('a live peer park parks this desk, names the peer, and the peer file is left alone', () => {
  reset(); writeFileSync(peerFile, JSON.stringify({ until: future }));
  assert.deepEqual(quotaParked(), { until: future, owner: peer });
  assert.equal(existsSync(peerFile), true);
});

test('an unparseable peer park is ignored and left alone', () => {
  reset(); writeFileSync(peerFile, '{not json');
  assert.equal(quotaParked(), null);
  assert.equal(existsSync(peerFile), true);
});

test('an expired peer park is ignored and left alone', () => {
  reset(); writeFileSync(peerFile, JSON.stringify({ until: past }));
  assert.equal(quotaParked(), null);
  assert.equal(existsSync(peerFile), true);
});

test('own and peer both live: the one that ends first wins', () => {
  reset();
  writeFileSync(PAUSE_QUOTA, JSON.stringify({ until: future + 10_000 }));
  writeFileSync(peerFile, JSON.stringify({ until: future }));
  assert.deepEqual(quotaParked(), { until: future, owner: peer });
  writeFileSync(peerFile, JSON.stringify({ until: future + 20_000 }));
  assert.deepEqual(quotaParked(), { until: future + 10_000, owner: 'self' });
});
