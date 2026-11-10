import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-project-env.js';
import { assertComposed, ensureClaudeDir } from './claudedir.js';

test('brainstorming and writing-plans are linked from the plugin dir, and only those two', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'solo-claudedir-'));
  const plugin = mkdtempSync(join(tmpdir(), 'solo-plugin-'));
  const saved = process.env.ONESHOT_SUPERPOWERS_PATH;
  t.after(() => {
    rmSync(repo, { recursive: true, force: true }); rmSync(plugin, { recursive: true, force: true });
    if (saved === undefined) delete process.env.ONESHOT_SUPERPOWERS_PATH; else process.env.ONESHOT_SUPERPOWERS_PATH = saved;
  });
  for (const s of ['brainstorming', 'writing-plans', 'test-driven-development']) {
    mkdirSync(join(plugin, 'skills', s), { recursive: true });
    writeFileSync(join(plugin, 'skills', s, 'SKILL.md'), `# ${s}\n`);
  }
  process.env.ONESHOT_SUPERPOWERS_PATH = plugin;

  ensureClaudeDir(repo);

  assert.equal(readlinkSync(join(repo, '.claude', 'skills', 'brainstorming')), join(plugin, 'skills', 'brainstorming'));
  assert.equal(readlinkSync(join(repo, '.claude', 'skills', 'writing-plans')), join(plugin, 'skills', 'writing-plans'));
  assert.equal(existsSync(join(repo, '.claude', 'skills', 'test-driven-development')), false);
  assert.deepEqual(assertComposed(repo), [], 'a link into the plugin dir is part of the composition');
});
