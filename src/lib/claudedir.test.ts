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

test('agentFileFault: an agent the composition links has none; a missing, excluded or misnamed one says why', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { agentFileFault } = await import('./claudedir.js');
  const dir = mkdtempSync(join(tmpdir(), 'solo-agents-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'backend-agent.md'), '---\nname: backend-agent\ndescription: builds the backend\nmodel: sonnet\n---\n\nYou build.\n');
  writeFileSync(join(dir, 'renamed-agent.md'), '---\nname: another-name\n---\n\nbody\nname: renamed-agent\n');
  writeFileSync(join(dir, 'planner-agent.md'), '---\nname: planner-agent\n---\n');
  writeFileSync(join(dir, 'bare-agent.md'), 'No frontmatter at all.\n');
  assert.equal(agentFileFault('backend-agent', dir), null);
  assert.equal(agentFileFault('bare-agent', dir), null);
  assert.match(agentFileFault('frontend-agent', dir)!, /no agent file at .*frontend-agent\.md/);
  assert.match(agentFileFault('renamed-agent', dir)!, /names itself 'another-name'/);
  assert.match(agentFileFault('planner-agent', dir)!, /kept out of the session/);
  const { ROOT } = await import('./config.js');
  for (const a of ['backend-agent', 'frontend-agent', 'backend-reviewer-agent', 'frontend-reviewer-agent', 'accessibility-reviewer-agent', 'spec-conformance-agent']) {
    assert.equal(agentFileFault(a, join(ROOT, 'context', 'agents')), null, `${a} ships under context/agents`);
  }
});
