import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DASHBOARD, topBar } from './dashboardid.js';

test('the top bar names the dashboard, its character and the bound host and port', () => {
  assert.equal(DASHBOARD.name, 'Jam');
  assert.ok(topBar('0.0.0.0', 8788).includes('Jam · non-deterministic · one orchestrator · 0.0.0.0:8788'));
  assert.ok(topBar('127.0.0.1', 8787).includes('localhost:8787'), 'loopback reads as localhost');
  assert.ok(topBar('172.30.1.64', 8788).includes('172.30.1.64:8788'));
  assert.ok(topBar('0.0.0.0', 8788).includes('class="topbar"'));
});
