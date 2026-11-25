import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../lib/test-project-env.js';
import '../lib/test-scratch-home.js';
import type { Options, query } from '@anthropic-ai/claude-agent-sdk';
import { PAUSE, PAUSE_QUOTA, artifactDir, artifactFiles, projectConfig } from '../lib/config.js';
import { ensureRunDirs } from '../lib/journal.js';
import { parseLedger, renderEntry } from './handoffs.js';
import { runSessionWith, type SessionInput } from './session.js';

process.env.ONESHOT_GITLAB_TOKEN = 'glpat-test';   // resolveToken() stops here: no desk file, no keychain lookup

type Hook = (input: Record<string, unknown>, toolUseId?: string) => Promise<Record<string, Record<string, unknown> | undefined>>;
type Hooks = Record<string, Array<{ matcher?: string; hooks: Hook[] }>>;
const DISPATCH = '^(Agent|Task)$';
const dispatchHook = (hooks: Hooks, event: string): Hook => hooks[event]!.find((m) => m.matcher === DISPATCH)!.hooks[0]!;

/** A worktree with one commit on `dev` and `origin/dev` pointing at it, and a way to commit more. */
function worktree(): { path: string; commit: (file: string, subject: string) => void } {
  const path = mkdtempSync(join(tmpdir(), 'solo-session-wt-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', path, ...a], { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const commit = (file: string, subject: string): void => {
    mkdirSync(join(path, 'apps'), { recursive: true });
    writeFileSync(join(path, file), subject);
    git('add', '.'); git('commit', '-q', '-m', subject);
  };
  git('init', '-q', '-b', projectConfig().branches.base);
  commit('base.txt', 'base');
  git('update-ref', `refs/remotes/origin/${projectConfig().branches.base}`, 'HEAD');
  return { path, commit };
}

const input = (iid: number, path: string): SessionInput => ({
  iid, runId: `r-${iid}`, lap: 0, worktree: path, branch: `oneshot/ticket-${iid}-x`, port: 8000, previousAttempt: false,
  ticket: { iid, title: 't', description: '', labels: ['Loop'], notes: [], documents: [], externalDocs: [] },
});

/** A session whose stream is `script`: it is handed the options a run built and calls their hooks as the CLI would. */
const scripted = (script: (hooks: Hooks) => AsyncGenerator<unknown>): typeof query =>
  ((args: { options: Options }) => script(args.options.hooks as unknown as Hooks)) as unknown as typeof query;

const SID = '5f0c2a8e-0000-4000-8000-000000000009';
const init = { type: 'system', subtype: 'init', session_id: SID };
const implementAgent = Object.values(projectConfig().agents.implement)[0]!;

test('a handoff still in flight when the session ends is put on record as interrupted, with the commit it had made', async () => {
  const iid = 9001;
  ensureRunDirs(iid);
  const wt = worktree();
  const out = await runSessionWith(scripted(async function* stream(hooks) {
    yield init;
    const allowed = await dispatchHook(hooks, 'PreToolUse')({ tool_name: 'Agent', tool_input: { subagent_type: implementAgent, description: 'plan step 1', prompt: 'Do: plan step 1' } }, 'tu1');
    assert.equal(allowed.hookSpecificOutput?.permissionDecision, 'allow');
    wt.commit('apps/models.py', 'step 1: add the field');
    throw new Error('the stream died mid-handoff');
  }), input(iid, wt.path));
  assert.equal(out.status, 'failed');
  const entries = parseLedger(readFileSync(artifactFiles(artifactDir(iid), iid).ledger, 'utf8'));
  assert.deepEqual(entries.map((e) => [e.n, e.agent, e.description, e.status, e.report]), [[1, implementAgent, 'plan step 1', 'interrupted', '']]);
  assert.match(entries[0]!.facts, /^git: [0-9a-f]{7,} step 1: add the field\ngit: 1 files changed\nreviewers: /);
});

test('a session that ends with every handoff answered adds nothing to the ledger', async () => {
  const iid = 9002;
  ensureRunDirs(iid);
  const wt = worktree();
  await runSessionWith(scripted(async function* stream(hooks) {
    yield init;
    await dispatchHook(hooks, 'PreToolUse')({ tool_name: 'Agent', tool_input: { subagent_type: 'solo-design', description: 'design', prompt: 'Ticket: x' } }, 'tu1');
    await dispatchHook(hooks, 'PostToolUse')({ tool_name: 'Agent', tool_response: { status: 'completed', content: [{ type: 'text', text: 'wrote: /art/9002-design.md' }] } }, 'tu1');
    yield { type: 'result', subtype: 'error_max_turns', session_id: SID, num_turns: 1, errors: [] };
  }), input(iid, wt.path));
  const entries = parseLedger(readFileSync(artifactFiles(artifactDir(iid), iid).ledger, 'utf8'));
  assert.deepEqual(entries.map((e) => [e.agent, e.status]), [['solo-design', 'completed']]);
});

test('the digest handed back after a compaction is rendered from the ledger as it stands then, not from before the attempt', async () => {
  const iid = 9003;
  ensureRunDirs(iid);
  const wt = worktree();
  let afterCompaction: unknown;
  await runSessionWith(scripted(async function* stream(hooks) {
    yield init;
    await dispatchHook(hooks, 'PreToolUse')({ tool_name: 'Agent', tool_input: { subagent_type: 'solo-design', description: 'design the change', prompt: 'Ticket: x' } }, 'tu1');
    await dispatchHook(hooks, 'PostToolUse')({ tool_name: 'Agent', tool_response: { status: 'completed', content: [{ type: 'text', text: 'wrote: /art/9003-design.md\nassumed: the cut-off is month end' }] } }, 'tu1');
    const answer = await hooks.SessionStart![0]!.hooks[0]!({ hook_event_name: 'SessionStart', source: 'compact' });
    afterCompaction = answer.hookSpecificOutput?.additionalContext;
    yield { type: 'result', subtype: 'error_max_turns', session_id: SID, num_turns: 1, errors: [] };
  }), input(iid, wt.path));
  assert.equal(typeof afterCompaction, 'string', 'a fresh ticket\'s first attempt has no digest of its own, and still answers a compaction');
  const digest = afterCompaction as string;
  assert.ok(digest.startsWith('## Handoffs so far\n1. solo-design — design the change — completed\n   wrote: /art/9003-design.md\n   assumed: the cut-off is month end'));
  assert.ok(digest.includes('On disk: 9003-handoffs.md'));
});

test('the ledger file is there, empty, before the first dispatch; one carried from an earlier run is left as it is', async () => {
  const fresh = 9004;
  ensureRunDirs(fresh);
  const ledger = artifactFiles(artifactDir(fresh), fresh).ledger;
  assert.equal(existsSync(ledger), false);
  let atFirstDispatch: string | null = null;
  await runSessionWith(scripted(async function* stream() {
    yield init;
    atFirstDispatch = existsSync(ledger) ? readFileSync(ledger, 'utf8') : null;
    yield { type: 'result', subtype: 'error_max_turns', session_id: SID, num_turns: 1, errors: [] };
  }), input(fresh, worktree().path));
  assert.equal(atFirstDispatch, '', 'an agent told to read the ledger finds a file, with nothing in it yet');

  const cameBack = 9005;
  ensureRunDirs(cameBack);
  const carried = renderEntry({ n: 1, agent: 'solo-design', description: 'design', status: 'completed', startedAt: 1, endedAt: 2, brief: 'b', report: 'wrote: x', facts: '' });
  const carriedLedger = artifactFiles(artifactDir(cameBack), cameBack).ledger;
  writeFileSync(carriedLedger, carried);
  await runSessionWith(scripted(async function* stream() {
    yield init;
    yield { type: 'result', subtype: 'error_max_turns', session_id: SID, num_turns: 1, errors: [] };
  }), input(cameBack, worktree().path));
  assert.equal(readFileSync(carriedLedger, 'utf8'), carried);
});

test('a version-error stream ends infra with apiError at its first frame, without parking or pausing', async () => {
  const iid = 9090;
  ensureRunDirs(iid);
  const wt = worktree();
  const text = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.0.77 does not support this model; version 2.1.251 or newer is required.","details":{"error_code":"claude_code_version_too_old"}}}';
  const frame = { type: 'assistant', error: 'unknown', parent_tool_use_id: null, session_id: SID, message: { id: 'm', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] } };
  let pulled = 0;
  const out = await runSessionWith(scripted(async function* stream() {
    yield init;
    // The Stop hook's re-prompt would follow each error frame; the stream must never get that far.
    for (let i = 0; i < 79; i += 1) { pulled += 1; yield frame; }
  }), input(iid, wt.path));
  assert.equal(pulled, 1, 'stopped at the first error frame');
  assert.equal(out.status, 'infra');
  assert.equal(out.apiError?.scope, 'machine');
  assert.match(out.error ?? '', /^api_error \(machine\): Claude Code 2\.0\.77 does not support this model/);
  assert.equal(existsSync(PAUSE_QUOTA), false, 'not a quota park');
  assert.equal(existsSync(PAUSE), false, 'the session does not pause; finish does');
});
