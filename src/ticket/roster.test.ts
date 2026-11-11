import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileDefinedAgents, isImplementAgent, layerOf, matchesPattern, orchestratorTools, reviewersFor, roster } from './roster.js';

const cfg = {
  implement: { backend: 'backend-agent', frontend: 'frontend-agent' },
  layers: { backend: ['apps/**', 'common/**', 'hrdb/**'], frontend: ['frontend/**'] },
  review: [
    { agent: 'backend-reviewer-agent', paths: ['apps/**', 'common/**', 'hrdb/**'] },
    { agent: 'frontend-reviewer-agent', paths: ['frontend/src/**'] },
    { agent: 'accessibility-reviewer-agent', paths: ['frontend/src/components/**'] },
    { agent: 'spec-conformance-agent', paths: ['**'] },
  ],
};

test('the roster is the six, the implement agents, then the reviewers', () => {
  assert.deepEqual(roster(cfg), ['solo-reproduce', 'solo-design', 'solo-plan', 'solo-cases', 'solo-verify', 'solo-mr',
    'backend-agent', 'frontend-agent', 'backend-reviewer-agent', 'frontend-reviewer-agent', 'accessibility-reviewer-agent', 'spec-conformance-agent']);
  assert.deepEqual(roster({ ...cfg, review: [...cfg.review, { agent: 'backend-agent', paths: ['x/**'] }] }).filter((a) => a === 'backend-agent'), ['backend-agent']);
});

test('the orchestrator holds the allowlisted dispatch tool and StructuredOutput, nothing else', () => {
  const tools = orchestratorTools(cfg);
  assert.equal(tools.length, 2);
  assert.equal(tools[0], `Agent(${roster(cfg).join(', ')})`);
  assert.equal(tools[1], 'StructuredOutput');
});

test('matchesPattern: ** crosses directories, * stays in one', () => {
  assert.equal(matchesPattern('apps/leaves/models.py', 'apps/**'), true);
  assert.equal(matchesPattern('apps.py', 'apps/**'), false);
  assert.equal(matchesPattern('frontend/src/components/a/B.js', 'frontend/src/components/**'), true);
  assert.equal(matchesPattern('frontend/package.json', 'frontend/src/**'), false);
  assert.equal(matchesPattern('README.md', '**'), true);
  assert.equal(matchesPattern('a/b.test.js', 'a/*.js'), true);
  assert.equal(matchesPattern('a/b/c.js', 'a/*.js'), false);
  assert.equal(matchesPattern('a/b.c/d+e.js', 'a/b.c/**'), true);
});

test('layerOf falls back to the first layer listed; isImplementAgent reads the implement map', () => {
  assert.equal(layerOf('apps/leaves/models.py', cfg), 'backend');
  assert.equal(layerOf('frontend/package.json', cfg), 'frontend');
  assert.equal(layerOf('scripts/deploy.sh', cfg), 'backend');
  assert.equal(isImplementAgent('frontend-agent', cfg), true);
  assert.equal(isImplementAgent('solo-verify', cfg), false);
});

test('reviewersFor matches changed paths against the table, in config order', () => {
  assert.deepEqual(reviewersFor(['apps/a.py'], cfg), ['backend-reviewer-agent', 'spec-conformance-agent']);
  assert.deepEqual(reviewersFor(['frontend/src/components/x/A.js'], cfg), ['frontend-reviewer-agent', 'accessibility-reviewer-agent', 'spec-conformance-agent']);
  assert.deepEqual(reviewersFor([], cfg), []);
});

test('the agents the project must supply a file for: the roster without the six this tool defines', () => {
  assert.deepEqual(fileDefinedAgents(cfg), ['backend-agent', 'frontend-agent', 'backend-reviewer-agent', 'frontend-reviewer-agent', 'accessibility-reviewer-agent', 'spec-conformance-agent']);
});
