import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../lib/test-project-env.js';
import { failsClosed, hooksFor, guardEnv, packManifest } from './hooks.js';
import { handoffHooks, parseLedger } from './handoffs.js';

test('guardEnv forwards only PATH, HOME, CONTEXT_REPO and ONESHOT_*, never the two ONESHOT_ credentials', () => {
  // guardEnv overlays the conductor's own process.env, and config.ts loads this
  // desk's .env into it on import; scrub what it could forward so the answer
  // does not depend on how the desk is configured.
  for (const k of Object.keys(process.env)) if (k.startsWith('ONESHOT_') || k === 'CONTEXT_REPO') delete process.env[k];
  process.env.ONESHOT_GITLAB_TOKEN = 'glpat-conductor';                  // the conductor's own token
  try {
    const env = guardEnv({ ONESHOT_PHASE: 'ticket', ONESHOT_TEST_LOGIN: 'qa@example.com:pw', GITLAB_TOKEN: 'glpat-x', ANTHROPIC_API_KEY: 'sk', PATH: '/bin', HOME: '/h', CONTEXT_REPO: '/c', FOO: 'bar' });
    assert.deepEqual(Object.keys(env).sort(), ['CONTEXT_REPO', 'HOME', 'ONESHOT_PHASE', 'PATH']);
  } finally {
    delete process.env.ONESHOT_GITLAB_TOKEN;
  }
});

test('hooksFor registers the seven core guards and the erp pack from its manifest', () => {
  const h = hooksFor({ ONESHOT_PHASE: 'ticket' }) as Record<string, Array<{ matcher?: string; hooks: unknown[]; timeout: number }>>;
  const pre = h.PreToolUse!.map((m) => m.matcher ?? '*');
  assert.ok(pre.includes('^Bash$'));                                   // git-guard
  assert.ok(pre.includes('^Write$'));                                  // churn-guard
  // mr-gate sees every write the session may make on GitLab, so it can hold each one to the project.
  const mr = new RegExp(pre.find((m) => m.includes('merge_request'))!);
  for (const t of ['create_merge_request', 'update_merge_request', 'create_merge_request_note', 'upload_markdown']) assert.ok(mr.test(`mcp__gitlab__${t}`), t);
  assert.ok(!mr.test('mcp__gitlab__get_merge_request'));
  assert.equal(h.PreToolUse![0]!.matcher, undefined);                  // pause-check first, unmatched
  assert.ok(h.PostToolUse!.some((m) => m.timeout === 60));             // py-lint from the pack
  assert.ok(pre.includes('^(Agent|Task)$'));                           // handoff-guard
  assert.equal(h.SessionStart, undefined);                             // the pack's briefs moved to SubagentStart
  assert.equal(h.SubagentStart!.length, 2);                            // traps-brief → solo-cases, repro-conditions → solo-reproduce
});

test('a pack manifest entry is {script, event, matcher?, timeoutMs}', () => {
  const m = packManifest('erp');
  assert.ok(m.every((e) => typeof e.script === 'string' && ['PreToolUse', 'PostToolUse', 'SessionStart', 'SubagentStart'].includes(e.event)));
  assert.equal(m.find((e) => e.script === 'traps-brief.cjs')!.agent, 'solo-cases');
  assert.equal(m.find((e) => e.script === 'repro-conditions.cjs')!.agent, 'solo-reproduce');
  assert.ok(m.some((e) => e.script === 'py-lint.cjs' && e.timeoutMs === 60000));
});

test('no pack means core only', () => {
  const h = hooksFor({ ONESHOT_PHASE: 'ticket' }, { pack: null }) as Record<string, unknown[]>;
  assert.equal(h.SessionStart, undefined);
  assert.equal(h.PostToolUse, undefined);
});

test('callbacks spawn the real guards: a core deny and a pack injection', async (t) => {
  type Cb = (input: unknown) => Promise<Record<string, Record<string, string> | undefined>>;
  // ONESHOT_HOME is a scratch dir so the guards' event log lands there, not in a real state/.
  const home = mkdtempSync(join(tmpdir(), 'oneshot-hooks-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ONESHOT_PHASE: 'ticket', ONESHOT_HOME: home, ONESHOT_BRANCH: 'oneshot/1-x', ONESHOT_WORKTREE: home };
  const h = hooksFor(env, { pack: 'erp' }) as Record<string, Array<{ matcher?: string; hooks: Cb[] }>>;

  const git = h.PreToolUse!.find((m) => m.matcher === '^Bash$')!.hooks[0]!;
  const denied = await git({ tool_name: 'Bash', tool_input: { command: 'git push origin dev' } });
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  const allowed = await git({ tool_name: 'Bash', tool_input: { command: 'git status' } });
  assert.deepEqual(allowed, {});

  const traps = h.SubagentStart![0]!.hooks[0]!;
  const brief = await traps({ hook_event_name: 'SubagentStart', agent_type: 'solo-cases' });
  assert.equal(brief.hookSpecificOutput?.hookEventName, 'SubagentStart');
  assert.deepEqual(await traps({ hook_event_name: 'SubagentStart', agent_type: 'backend-agent' }), {});

  const guard = hooksFor({ ...env, ONESHOT_ROSTER: 'solo-design' }, { pack: null }) as Record<string, Array<{ matcher?: string; hooks: Cb[] }>>;
  const dispatch = guard.PreToolUse!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;
  assert.equal((await dispatch({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } })).hookSpecificOutput?.permissionDecision, 'deny');
});

test('only handoff-guard fails closed', () => {
  assert.equal(failsClosed('handoff-guard.cjs'), true);
  for (const g of ['git-guard.cjs', 'write-scope.cjs', 'mr-gate.cjs', 'pause-check.cjs']) assert.equal(failsClosed(g), false, g);
});

test('with handoffs: each callback answers in its event\'s shape and notes the transcript path', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'oneshot-hooks-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const handoffs = {
    onDispatch: (id: string, input: Record<string, unknown>) => { calls.push(`dispatch ${id} ${String(input.subagent_type)} background=${String(input.run_in_background)} model=${String(input.model)}`); },
    onReport: (id: string) => (id === 'tu1' ? 'git: no new commit' : ''),
    onFailure: (id: string, error: string) => (id === 'tu1' ? `git: no new commit after "${error}"` : ''),
    flush: () => {},
    onAgentStart: (a: string) => `FACTS ${a}`,
    onAgentStop: (id: string, a: string, p: string) => { calls.push(`stop ${id} ${a} ${p}`); },
    onSessionStart: (s: string) => (s === 'compact' ? 'DIGEST' : ''),
    noteTranscript: (p: string | undefined) => { if (p) calls.push(`note ${p}`); },
  };
  type Cb2 = (input: Record<string, unknown>, toolUseId?: string) => Promise<Record<string, Record<string, unknown> | undefined>>;
  const h = hooksFor({ ONESHOT_PHASE: 'ticket', ONESHOT_HOME: home, ONESHOT_ROSTER: 'solo-design' }, { pack: null, handoffs }) as Record<string, Array<{ matcher?: string; hooks: Cb2[] }>>;

  const pre = h.PreToolUse!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks;
  assert.equal(pre.length, 1);                                          // the guard and the recorder are one callback
  const allowed = await pre[0]!({ tool_name: 'Agent', tool_input: { subagent_type: 'solo-design', description: 'd', prompt: 'p', model: 'opus' }, transcript_path: '/p/main.jsonl' }, 'tu1');
  assert.equal(allowed.hookSpecificOutput?.permissionDecision, 'allow');   // the CLI gets the guard's own answer, rewrite included
  assert.deepEqual(allowed.hookSpecificOutput?.updatedInput, { subagent_type: 'solo-design', description: 'd', prompt: 'p', run_in_background: false });
  assert.deepEqual(await pre[0]!({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore' }, agent_id: 'a9' }, 'tu9'), {});   // inside an agent: not judged, not recorded
  const refused = await pre[0]!({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', description: 'd', prompt: 'p' } }, 'tu8');
  assert.equal(refused.hookSpecificOutput?.permissionDecision, 'deny');                                              // refused: not recorded
  const post = h.PostToolUse!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;
  assert.deepEqual(await post({ tool_name: 'Agent', tool_response: {} }, 'tu1'), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'git: no new commit' } });
  assert.deepEqual(await post({ tool_name: 'Agent', tool_response: {} }, 'tu2'), {});
  assert.deepEqual(await post({ tool_name: 'Agent', tool_response: {}, agent_id: 'a9' }, 'tu9'), {});
  const failed = h.PostToolUseFailure!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;
  assert.deepEqual(await failed({ tool_name: 'Agent', tool_use_id: 'tu1', error: 'turn limit' }, 'tu1'),
    { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'git: no new commit after "turn limit"' } });
  assert.deepEqual(await failed({ tool_name: 'Agent', tool_use_id: 'tu1', error: 'turn limit' }), { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'git: no new commit after "turn limit"' } },
    'the id is read from the payload when the callback is not handed one');
  assert.deepEqual(await failed({ tool_name: 'Agent', error: 'boom', agent_id: 'a9' }, 'tu1'), {});
  assert.deepEqual(await h.SubagentStart![0]!.hooks[0]!({ agent_id: 'a1', agent_type: 'solo-plan' }), { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'FACTS solo-plan' } });
  await h.SubagentStop![0]!.hooks[0]!({ agent_id: 'a1', agent_type: 'solo-plan', agent_transcript_path: '/p/subagents/agent-a1.jsonl' });
  assert.deepEqual(await h.SessionStart![0]!.hooks[0]!({ source: 'compact' }), { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'DIGEST' } });
  assert.deepEqual(await h.SessionStart![0]!.hooks[0]!({ source: 'startup' }), {});
  assert.deepEqual(calls, ['note /p/main.jsonl', 'dispatch tu1 solo-design background=false model=undefined', 'stop a1 solo-plan /p/subagents/agent-a1.jsonl']);
});

test('a dispatch the guard refuses is never on record; one it lets through is', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'oneshot-hooks-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledgerPath = join(home, '412-handoffs.md');
  const cfg = { implement: { backend: 'backend-agent' }, layers: { backend: ['apps/**'] }, review: [{ agent: 'spec-conformance-agent', paths: ['**'] }] };
  const git = { head: () => 'aaa1111', commitsSince: () => [], filesChangedSince: () => 0, changedAgainstBase: () => [] };
  const handoffs = handoffHooks({ facts: () => '', digest: () => '', cfg, git, ledgerPath, tee: () => {} });
  type Cb2 = (input: Record<string, unknown>, toolUseId?: string) => Promise<Record<string, Record<string, unknown> | undefined>>;
  const h = hooksFor({ ONESHOT_PHASE: 'ticket', ONESHOT_HOME: home, ONESHOT_ROSTER: 'solo-design,backend-agent' }, { pack: null, handoffs }) as Record<string, Array<{ matcher?: string; hooks: Cb2[] }>>;
  const pre = h.PreToolUse!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;
  const post = h.PostToolUse!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;
  const failed = h.PostToolUseFailure!.find((m) => m.matcher === '^(Agent|Task)$')!.hooks[0]!;

  const refused = await pre({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', description: 'stray', prompt: 'x' } }, 'tu1');
  assert.equal(refused.hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(await failed({ tool_name: 'Agent', tool_use_id: 'tu1', error: 'denied by the guard' }, 'tu1'), {});
  assert.deepEqual(await post({ tool_name: 'Agent', tool_response: { status: 'completed', content: [] } }, 'tu1'), {});
  handoffs.flush();
  assert.equal(existsSync(ledgerPath), false, 'nothing was written for the refused dispatch');

  await pre({ tool_name: 'Agent', tool_input: { subagent_type: 'solo-design', description: 'design the change', prompt: 'Ticket: /art/412-ticket.md' } }, 'tu2');
  await post({ tool_name: 'Agent', tool_response: { status: 'completed', content: [{ type: 'text', text: 'wrote: /art/412-design.md' }] } }, 'tu2');
  await pre({ tool_name: 'Agent', tool_input: { subagent_type: 'backend-agent', description: 'plan step 1', prompt: 'Do: plan step 1' } }, 'tu3');
  assert.deepEqual(await failed({ tool_name: 'Agent', tool_use_id: 'tu3', error: 'the agent could not be started' }, 'tu3'),
    { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'git: no new commit' } });
  assert.deepEqual(parseLedger(readFileSync(ledgerPath, 'utf8')).map((e) => [e.n, e.agent, e.status, e.report]),
    [[1, 'solo-design', 'completed', 'wrote: /art/412-design.md'], [2, 'backend-agent', 'failed', 'the agent could not be started']]);
});

type GuardCb = (input: Record<string, unknown>, toolUseId?: string) => Promise<Record<string, Record<string, unknown> | undefined>>;
const callbackFor = (h: Record<string, unknown[]>, matcher: string): GuardCb =>
  (h as Record<string, Array<{ matcher?: string; hooks: GuardCb[] }>>).PreToolUse!.find((m) => m.matcher === matcher)!.hooks[0]!;
const DISPATCH_INPUT = { tool_name: 'Agent', tool_input: { subagent_type: 'solo-design', description: 'd', prompt: 'p' } };

test('the dispatch matcher gives the guard longer than the guard\'s own kill, so its deny always arrives', () => {
  const timeouts = (h: Record<string, unknown[]>) => Object.fromEntries((h as Record<string, Array<{ matcher?: string; timeout: number }>>).PreToolUse!.map((m) => [m.matcher ?? '*', m.timeout]));
  const bare = timeouts(hooksFor({ ONESHOT_PHASE: 'ticket' }, { pack: null }));
  assert.equal(bare['^(Agent|Task)$'], 20);
  assert.equal(bare['^Bash$'], 20);
  const handoffs = handoffHooks({ facts: () => '', digest: () => '', cfg: { implement: {}, layers: {}, review: [] }, ledgerPath: '/nonexistent/l.md', tee: () => {},
    git: { head: () => '', commitsSince: () => [], filesChangedSince: () => 0, changedAgainstBase: () => [] } });
  assert.equal(timeouts(hooksFor({ ONESHOT_PHASE: 'ticket' }, { pack: null, handoffs }))['^(Agent|Task)$'], 20);
});

test('a guard whose script is missing: the dispatch guard denies, every other guard allows', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oneshot-no-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = hooksFor({ ONESHOT_PHASE: 'ticket', ONESHOT_ROSTER: 'solo-design' }, { pack: null, guardRoot: root });
  const denied = await callbackFor(h, '^(Agent|Task)$')(DISPATCH_INPUT, 'tu1');
  assert.equal(denied.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(String(denied.hookSpecificOutput?.permissionDecisionReason), /handoff-guard\.cjs guard could not run \(the script is missing\), and it fails closed/);
  assert.deepEqual(await callbackFor(h, '^Bash$')({ tool_name: 'Bash', tool_input: { command: 'git push --force origin dev' } }), {});
  assert.deepEqual(await callbackFor(h, '^(Write|Edit|NotebookEdit)$')({ tool_name: 'Write', tool_input: { file_path: '/etc/passwd' } }), {});
});

test('a guard that times out: the dispatch guard denies, a fail-open guard allows, and the refused dispatch is not recorded', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oneshot-slow-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'hooks'));
  for (const script of ['handoff-guard.cjs', 'git-guard.cjs']) writeFileSync(join(root, 'hooks', script), 'setTimeout(() => {}, 60000);\n');
  const ledgerPath = join(root, 'ledger.md');
  const handoffs = handoffHooks({ facts: () => '', digest: () => '', cfg: { implement: {}, layers: {}, review: [] }, ledgerPath, tee: () => {},
    git: { head: () => '', commitsSince: () => [], filesChangedSince: () => 0, changedAgainstBase: () => [] } });
  const h = hooksFor({ ONESHOT_PHASE: 'ticket', ONESHOT_ROSTER: 'solo-design' }, { pack: null, handoffs, guardRoot: root, guardTimeoutMs: 300 });
  const started = Date.now();
  const denied = await callbackFor(h, '^(Agent|Task)$')(DISPATCH_INPUT, 'tu1');
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(String(denied.hookSpecificOutput?.permissionDecisionReason), /handoff-guard\.cjs guard could not run \(it timed out\), and it fails closed/);
  assert.ok(Date.now() - started < 10_000, 'the guard was killed at its timeout, not waited for');
  assert.deepEqual(await callbackFor(h, '^Bash$')({ tool_name: 'Bash', tool_input: { command: 'git push --force origin dev' } }), {});
  handoffs.flush();
  assert.equal(existsSync(ledgerPath), false, 'a dispatch refused because the guard could not run never started');
});

test('a guard that cannot even be started: the dispatch guard still denies, a fail-open guard still allows', async () => {
  // Node refuses to spawn with a NUL byte in an environment value, and says so by throwing.
  const h = hooksFor({ ONESHOT_PHASE: 'ticket', ONESHOT_ROSTER: 'solo-design', ONESHOT_UNSPAWNABLE: 'a\0b' }, { pack: null });
  const denied = await callbackFor(h, '^(Agent|Task)$')(DISPATCH_INPUT, 'tu1');
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(String(denied.hookSpecificOutput?.permissionDecisionReason), /handoff-guard\.cjs guard could not run \(it failed to spawn: .*\), and it fails closed/);
  assert.deepEqual(await callbackFor(h, '^Bash$')({ tool_name: 'Bash', tool_input: { command: 'git status' } }), {});
});
