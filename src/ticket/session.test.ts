import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/test-project-env.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyApiError, classifySessionEnd, foldFrame, newFrameFold, shouldPark, sessionEnv, queryOptions, sessionMcpServers, NO_STRUCTURED_OUTPUT } from './session.js';
import { ORCHESTRATOR_SCHEMA, SERVER_DENIED_TOOLS_REGEX } from './types.js';
import { orchestratorTools, roster } from './roster.js';
import { projectConfig } from '../lib/config.js';

process.env.ONESHOT_GITLAB_TOKEN = 'glpat-test';   // resolveToken() stops here: no desk file, no keychain lookup

const base = { sawActivity: 10, stalled: false, timedOut: false, cancelled: false, stderrTail: '' };

test('classifySessionEnd: success→ok, error_max_turns→failed, stalled/timeout/cancel/zero-activity/signal→infra', () => {
  assert.equal(classifySessionEnd({ ...base, subtype: 'success' }), 'ok');
  assert.equal(classifySessionEnd({ ...base, subtype: 'error_max_turns' }), 'failed');
  assert.equal(classifySessionEnd({ ...base, subtype: 'error_during_execution', error: 'boom' }), 'failed');
  assert.equal(classifySessionEnd({ ...base, stalled: true }), 'infra');
  assert.equal(classifySessionEnd({ ...base, timedOut: true }), 'infra');
  assert.equal(classifySessionEnd({ ...base, cancelled: true }), 'aborted');
  assert.equal(classifySessionEnd({ ...base, sawActivity: 0, error: 'exited with code 1' }), 'infra');
  assert.equal(classifySessionEnd({ ...base, error: 'Claude Code process exited with signal SIGKILL' }), 'infra');
  assert.equal(classifySessionEnd({ ...base, subtype: 'success', stderrTail: '[ACTION REQUIRED] accept the terms' }), 'ok'); // a finished session is not gated
  assert.equal(classifySessionEnd({ ...base, subtype: 'error_during_execution', stderrTail: '[ACTION REQUIRED] accept the terms' }), 'infra');
});

// ------------------------------------------------------------- the frame fold

const SID = '5f0c2a8e-0000-4000-8000-000000000001';
const init = { type: 'system', subtype: 'init', session_id: SID };
const say = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'assistant', session_id: SID, parent_tool_use_id: null, message: { content: [{ type: 'text', text }] }, ...extra });

test('foldFrame: the session id is taken from the first frame that carries one, with no result frame at all', () => {
  const f = newFrameFold();
  // A session that stalled (or was cancelled, or parked) mid-work: frames, then nothing.
  for (const msg of [init, say('reading the ticket'), say('writing the plan')]) assert.equal(foldFrame(f, msg as never), 'continue');
  assert.equal(f.out.sessionId, SID);
  assert.equal(f.settled, false);
  assert.equal(f.out.resultSubtype, undefined);
  assert.equal(f.turns, 2);
  assert.equal(f.out.sawActivity, 3);
});

test('foldFrame: the first result frame settles and its session id stands; a trailing one is ignored', () => {
  const f = newFrameFold();
  foldFrame(f, init as never);
  foldFrame(f, { type: 'result', subtype: 'success', session_id: 'from-result', num_turns: 9, structured_output: { outcome: 'finished' }, result: '' } as never);
  foldFrame(f, { type: 'result', subtype: 'error_during_execution', session_id: 'late', num_turns: 0, errors: ['x'] } as never);
  assert.equal(f.out.sessionId, 'from-result');
  assert.equal(f.out.turns, 9);
  assert.equal(f.out.resultSubtype, 'success');
  assert.deepEqual(f.out.orchestrator, { outcome: 'finished' });
});

test('model prose that reads like a reset time neither stops the session nor parks the conductor', () => {
  const f = newFrameFold();
  foldFrame(f, init as never);
  assert.equal(foldFrame(f, say('The leave balance resets at 12 am on 1 January, so the accrual job runs then.') as never), 'continue');
  assert.equal(foldFrame(f, say('Users who hit the session limit see a toast.') as never), 'continue');
  // A success without structured output: its prose is not a quota signal either.
  foldFrame(f, { type: 'result', subtype: 'success', session_id: SID, num_turns: 3, result: 'Done — the balance resets at 12 am.' } as never);
  assert.equal(f.out.error, NO_STRUCTURED_OUTPUT);
  assert.equal(f.rateLimited, false);
  assert.deepEqual(f.limitSignals, []);
  assert.equal(shouldPark(f), false);
});

test('a frame the CLI tags error: rate_limit stops the session and parks; other error tags only when they read as a limit', () => {
  const f = newFrameFold();
  foldFrame(f, init as never);
  assert.equal(foldFrame(f, say("You've hit your limit · resets 4:30pm", { error: 'rate_limit' }) as never), 'stop');
  assert.equal(f.rateLimited, true);
  assert.match(f.out.error!, /^rate_limit: /);
  assert.equal(f.out.sessionId, SID, 'a parked session keeps its id for the resume');
  assert.equal(shouldPark(f), true);

  const g = newFrameFold();
  assert.equal(foldFrame(g, say('Output was cut off', { error: 'max_output_tokens' }) as never), 'continue');
  assert.equal(foldFrame(g, say('Usage limit reached · resets 9pm', { error: 'unknown' }) as never), 'stop');

  // The prose matcher still reads result errors.
  const h = newFrameFold();
  foldFrame(h, { type: 'result', subtype: 'error_during_execution', session_id: SID, num_turns: 1, errors: ["You've hit your usage limit"] } as never);
  assert.equal(shouldPark(h), true);
});

test('sessionEnv carries the identity, write scopes, artifacts and labels, and never a token or API key', () => {
  process.env.GITLAB_TOKEN = 'glpat-secret'; process.env.ANTHROPIC_API_KEY = 'sk-no';
  const env = sessionEnv({ iid: 1, runId: 'r-1', lap: 0, ticket: { iid: 1, title: 't', description: '', labels: ['Loop', 'Bug'], notes: [], documents: [], externalDocs: [] }, worktree: '/wt', branch: 'oneshot/ticket-1-t', port: 8000, previousAttempt: false });
  assert.equal(env.ONESHOT_PHASE, 'ticket');
  // harness.cjs and app.cjs read ONESHOT_IID; without it their files land in state/runs/adhoc.
  assert.equal(env.ONESHOT_IID, '1');
  assert.equal(env.ONESHOT_IID, env.ONESHOT_TICKET);
  assert.equal(env.ONESHOT_TICKET_LABELS, 'Loop,Bug');
  assert.ok(env.ONESHOT_WRITE_SCOPES!.startsWith('/wt:'));
  assert.ok(env.ONESHOT_ARTIFACTS!.endsWith('/state/runs/1/artifacts'));
  assert.equal(env.GITLAB_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

const input = { iid: 1, runId: 'r-1', lap: 0, ticket: { iid: 1, title: 't', description: '', labels: ['Loop'], notes: [], documents: [], externalDocs: [] }, worktree: '/wt', branch: 'b', port: 8000, previousAttempt: false };

test('queryOptions: the main thread is the orchestrator, holding the dispatch tool and StructuredOutput', () => {
  for (const k of ['ONESHOT_MODEL', 'ONESHOT_MAX_TURNS', 'ONESHOT_STAGE_MODEL']) delete process.env[k];
  const o = queryOptions(input, { env: {}, abortController: new AbortController(), stderr: () => {} }) as Record<string, unknown>;
  const agents = o.agents as Record<string, { tools?: string[]; model?: string; effort?: string; prompt: string }>;
  assert.equal(o.agent, 'solo-orchestrator');
  assert.deepEqual(Object.keys(agents).sort(), ['solo-cases', 'solo-design', 'solo-mr', 'solo-orchestrator', 'solo-plan', 'solo-reproduce', 'solo-verify']);
  assert.deepEqual(agents['solo-orchestrator']!.tools, orchestratorTools(projectConfig().agents));
  assert.equal(agents['solo-orchestrator']!.model, 'claude-fable-5-1');
  assert.equal(agents['solo-orchestrator']!.effort, 'low');
  assert.ok(agents['solo-orchestrator']!.prompt.includes('/state/runs/1/artifacts/1-ticket.md'));
  assert.equal(o.model, 'claude-fable-5-1');
  assert.equal(o.cwd, '/wt');
  assert.equal(o.maxTurns, 80);
  assert.equal(o.systemPrompt, undefined);
  assert.deepEqual(o.plugins, []);
  assert.deepEqual(o.skills, []);
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.settingSources, ['project']);
  assert.equal(o.permissionMode, 'bypassPermissions');
  assert.ok((o.disallowedTools as string[]).includes('AskUserQuestion'));
  assert.deepEqual((o.outputFormat as { schema: unknown }).schema, ORCHESTRATOR_SCHEMA);
  assert.ok(Object.keys(o.hooks as Record<string, unknown>).includes('PreToolUse'));
});

test('sessionEnv carries the roster for the guard', () => {
  assert.equal(sessionEnv(input).ONESHOT_ROSTER, roster(projectConfig().agents).join(','));
});

test('foldFrame: a handoff that ends is noted once, with its agent, for the console line', () => {
  const f = newFrameFold();
  foldFrame(f, { type: 'system', subtype: 'task_started', session_id: SID, task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_agent', subagent_type: 'backend-agent' } as never);
  foldFrame(f, { type: 'system', subtype: 'task_started', session_id: SID, task_id: 'b7', task_type: 'local_bash' } as never);
  foldFrame(f, { type: 'system', subtype: 'task_notification', session_id: SID, task_id: 'b7', status: 'completed' } as never);
  assert.deepEqual(f.ended, []);                                             // a shell task is not a handoff
  foldFrame(f, { type: 'system', subtype: 'task_notification', session_id: SID, task_id: 'a1', tool_use_id: 'tu1', status: 'completed', usage: { total_tokens: 900, tool_uses: 3, duration_ms: 2900 } } as never);
  assert.deepEqual(f.ended, [{ agent: 'backend-agent', status: 'completed', durationMs: 2900, toolUses: 3 }]);
});

test('foldFrame: the result is the orchestrator\'s outcome; turns count the main thread only', () => {
  const f = newFrameFold();
  foldFrame(f, init as never);
  foldFrame(f, { type: 'assistant', session_id: SID, parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'a' }] } } as never);
  foldFrame(f, { type: 'assistant', session_id: SID, parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: {} }] } } as never);
  foldFrame(f, { type: 'assistant', session_id: SID, parent_tool_use_id: 'tu1', agent_id: 'a1', message: { id: 'x1', content: [{ type: 'text', text: 'agent' }] } } as never);
  assert.equal(f.turns, 1);
  foldFrame(f, { type: 'result', subtype: 'success', session_id: SID, num_turns: 1, structured_output: { outcome: 'blocked', reason: 'step 2 failed twice' }, result: '' } as never);
  assert.deepEqual(f.out.orchestrator, { outcome: 'blocked', reason: 'step 2 failed twice' });
  assert.equal(f.out.error, undefined);

  const g = newFrameFold();
  foldFrame(g, { type: 'result', subtype: 'success', session_id: SID, num_turns: 1, structured_output: { outcome: 'blocked' }, result: '' } as never);
  assert.deepEqual(g.out.orchestrator, { outcome: 'blocked', reason: 'blocked with no reason given' });
  assert.equal(g.out.error, undefined);

  const none = newFrameFold();
  foldFrame(none, { type: 'result', subtype: 'success', session_id: SID, num_turns: 1, structured_output: { outcome: 'undecided' }, result: '' } as never);
  assert.equal(none.out.orchestrator, null);
  assert.equal(none.out.error, NO_STRUCTURED_OUTPUT);
});

type Stdio = { command: string; args: string[]; env: Record<string, string> };

test('sessionMcpServers: one `gitlab` server through the shim, BASE_ENV underneath, the token only here', () => {
  process.env.ONESHOT_GITLAB_TOKEN = 'glpat-mcp-only';
  const gl = (sessionMcpServers(7) as Record<string, Stdio>).gitlab!;
  assert.deepEqual(Object.keys(sessionMcpServers(7)), ['gitlab']);   // DENIED_TOOLS and mr-gate.cjs match mcp__gitlab__*
  assert.equal(gl.command, process.execPath);
  assert.match(gl.args[0]!, /scripts\/mcp-gitlab\.cjs$/);
  assert.ok(gl.env.PATH && gl.env.HOME, 'the server env REPLACES the subprocess env, so PATH and HOME must be in it');
  assert.ok(gl.env.ONESHOT_ARTIFACTS!.endsWith('/state/runs/7/artifacts'));
  assert.equal(gl.env.GITLAB_PERSONAL_ACCESS_TOKEN, 'glpat-mcp-only');
  assert.equal(gl.env.GITLAB_API_URL, 'https://gitlab.example.com/api/v4');
  assert.deepEqual(gl.env.GITLAB_TOOLS!.split(','), ['create_merge_request_note', 'upload_markdown']);
  assert.equal(gl.env.GITLAB_PERMISSION_MODE, 'modify');
  assert.equal(gl.env.GITLAB_DENIED_TOOLS_REGEX, SERVER_DENIED_TOOLS_REGEX);
  assert.equal(gl.env.ENABLE_STRICT_PROJECT_SCOPE, 'true');
  const s = sessionEnv({ iid: 7, runId: 'r-7', lap: 0, ticket: { iid: 7, title: 't', description: '', labels: [], notes: [], documents: [], externalDocs: [] }, worktree: '/wt', branch: 'b', port: 8000, previousAttempt: false });
  assert.ok(!Object.values(s).includes('glpat-mcp-only'), 'the GitLab token never reaches the session env');
});

test('sessionMcpServers holds the server to the numeric project id alone: one allowlist entry, never the path', () => {
  process.env.ONESHOT_GITLAB_TOKEN = 'glpat-test';
  const scoped = (sessionMcpServers(7, 123) as Record<string, Stdio>).gitlab!;
  // 2.2.4's getEffectiveProjectId defaults a call that omits project_id only from a ONE-entry allowlist.
  assert.equal(scoped.env.GITLAB_ALLOWED_PROJECT_IDS, '123');
  assert.equal(scoped.env.GITLAB_PROJECT_ID, '123');
  const unknown = (sessionMcpServers(7) as Record<string, Stdio>).gitlab!;
  assert.equal(unknown.env.GITLAB_ALLOWED_PROJECT_IDS, undefined);
  assert.equal(unknown.env.GITLAB_PROJECT_ID, undefined);
  for (const env of [scoped.env, unknown.env]) {
    assert.ok(!(env.GITLAB_ALLOWED_PROJECT_IDS ?? '').includes(','), 'no multi-entry allowlist');
    assert.ok(!Object.values(env).includes('acme/erp'), 'the path is never a server project value');
  }
});

test('sessionEnv names the project for mr-gate: its path always, its numeric id when the conductor resolved one', () => {
  const input = { iid: 7, runId: 'r-7', lap: 0, ticket: { iid: 7, title: 't', description: '', labels: [], notes: [], documents: [], externalDocs: [] }, worktree: '/wt', branch: 'b', port: 8000, previousAttempt: false };
  const unknown = sessionEnv(input);
  assert.equal(unknown.ONESHOT_PROJECT_PATH, 'acme/erp');
  assert.equal(unknown.ONESHOT_PROJECT_ID, '', 'blank, so a retired ONESHOT_PROJECT_ID in .env cannot stand in for it');
  // ONESHOT_PROJECT is a retired selector that app.cjs judges against the project NAME; a path there would refuse every bring-up.
  assert.equal(unknown.ONESHOT_PROJECT, '');
  assert.equal(sessionEnv({ ...input, projectId: 304 }).ONESHOT_PROJECT_ID, '304');
});

/**
 * Speaks MCP over stdio to the configured server, spawned with EXACTLY the
 * configured env (the SDK replaces the subprocess env), and asks it to upload
 * `screens/01-before.png` — a path relative to ONESHOT_ARTIFACTS. A fake GitLab
 * records the multipart POST; the file's bytes arriving there is the proof that
 * the server ran with ONESHOT_ARTIFACTS as its cwd.
 */
test('the gitlab shim runs the server from ONESHOT_ARTIFACTS, so upload_markdown takes a relative path — on this project only', async () => {
  const artifacts = join(mkdtempSync(join(tmpdir(), 'solo-mcp-')), 'artifacts');   // not created: the shim must create it
  const uploads: string[] = [];
  const requests: string[] = [];
  const gitlab = createServer((req, res) => {
    const chunks: Buffer[] = [];
    requests.push(`${req.method} ${req.url}`);
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.startsWith('/api/v4/projects/1/merge_requests')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[]');
      } else if (req.method === 'POST' && req.url === '/api/v4/projects/1/uploads') {
        uploads.push(Buffer.concat(chunks).toString('latin1'));
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, alt: '01-before', url: '/uploads/x/01-before.png', full_path: '/acme/erp/uploads/x/01-before.png', markdown: '![01-before](/uploads/x/01-before.png)' }));
      } else { res.writeHead(404); res.end('{}'); }
    });
  });
  await new Promise<void>((r) => gitlab.listen(0, '127.0.0.1', r));
  const port = (gitlab.address() as { port: number }).port;

  process.env.ONESHOT_GITLAB_TOKEN = 'glpat-test';
  const gl = (sessionMcpServers(7, 1) as Record<string, Stdio>).gitlab!;
  const env = { ...gl.env, ONESHOT_ARTIFACTS: artifacts, GITLAB_API_URL: `http://127.0.0.1:${port}/api/v4`, GITLAB_DISABLE_VERSION_CHECK: 'true' };
  const child = spawn(gl.command, gl.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const replies = new Map<number, (v: Record<string, unknown>) => void>();
  let buf = '';
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line) as { id?: number }; if (typeof m.id === 'number') replies.get(m.id)?.(m); } catch { /* not a JSON-RPC line */ }
    }
  });
  let next = 0;
  const call = (method: string, params: unknown): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const id = ++next;
    const t = setTimeout(() => reject(new Error(`${method} timed out; server stderr:\n${stderr.slice(-2000)}`)), 15_000);
    replies.set(id, (v) => { clearTimeout(t); resolve(v); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'session.test', version: '0' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = ((await call('tools/list', {})).result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(tools.includes('upload_markdown'), 'GITLAB_TOOLS adds upload_markdown to the default toolset');
    assert.ok(tools.includes('create_merge_request_note'), 'GITLAB_TOOLS adds create_merge_request_note to the default toolset');
    for (const t of ['create_merge_request', 'update_merge_request']) assert.ok(tools.includes(t), `${t} stays listed`);
    // The server's own limits: the deny regex and modify mode, whatever the SDK does.
    for (const t of ['merge_merge_request', 'create_issue_note', 'push_files', 'execute_graphql', 'delete_branch']) {
      assert.ok(!tools.includes(t), `${t} must not be listed`);
    }

    mkdirSync(join(artifacts, 'screens'), { recursive: true });
    writeFileSync(join(artifacts, 'screens', '01-before.png'), 'PNG-BYTES-FROM-ARTIFACTS');
    const res = await call('tools/call', { name: 'upload_markdown', arguments: { project_id: '1', file_path: 'screens/01-before.png' } });
    assert.equal(res.error, undefined, JSON.stringify(res.error));
    assert.notEqual((res.result as { isError?: boolean }).isError, true, JSON.stringify(res.result));
    assert.equal(uploads.length, 1);
    assert.ok(uploads[0]!.includes('PNG-BYTES-FROM-ARTIFACTS'));

    // Another project the token could reach is refused by the server before any request.
    const other = await call('tools/call', { name: 'upload_markdown', arguments: { project_id: '2', file_path: 'screens/01-before.png' } });
    assert.equal((other.result as { isError?: boolean }).isError, true);
    assert.match(JSON.stringify(other.result), /not in the allowed project list/);
    assert.equal(uploads.length, 1);

    // A call that omits project_id defaults to the one allowed project instead of failing "Multiple projects allowed".
    const mrs = await call('tools/call', { name: 'list_merge_requests', arguments: {} });
    assert.equal(mrs.error, undefined, JSON.stringify(mrs.error));
    assert.notEqual((mrs.result as { isError?: boolean }).isError, true, JSON.stringify(mrs.result));
    assert.ok(requests.some((r) => r.startsWith('GET /api/v4/projects/1/merge_requests')), requests.join('\n'));
  } finally {
    child.kill();
    gitlab.close();
    rmSync(join(artifacts, '..'), { recursive: true, force: true });
  }
});

test('queryOptions names the Claude executable only when ONESHOT_CLAUDE_BIN is set', () => {
  delete process.env.ONESHOT_CLAUDE_BIN;
  const io = () => ({ env: {}, abortController: new AbortController(), stderr: () => {} });
  assert.equal('pathToClaudeCodeExecutable' in (queryOptions(input, io()) as Record<string, unknown>), false);
  process.env.ONESHOT_CLAUDE_BIN = '/usr/bin/claude';
  assert.equal((queryOptions(input, io()) as Record<string, unknown>).pathToClaudeCodeExecutable, '/usr/bin/claude');
  delete process.env.ONESHOT_CLAUDE_BIN;
});

// ------------------------------------------------------------- API errors

/** The 11-24 frame, verbatim from the 2.0.77 CLI's session log for #8901, in the SDK stream's shape. */
const VERSION_TEXT = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.0.77 does not support this model; version 2.1.251 or newer is required. Run \'claude update\', or update the Claude desktop app, then try again.","details":{"error_code":"claude_code_version_too_old"}},"request_id":"req_011ChMXG4HW7pcFSAqKzTWRh"}';
const VERSION_MESSAGE = 'Claude Code 2.0.77 does not support this model; version 2.1.251 or newer is required. Run \'claude update\', or update the Claude desktop app, then try again.';
const apiFrame = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'assistant', error: 'unknown', parent_tool_use_id: null, session_id: SID, uuid: 'u1',
  message: { id: 'm-err', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, ...extra,
});
const TOO_LONG = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}';

test('classifyApiError: the 11-24 version error is machine-level although tagged unknown', () => {
  assert.deepEqual(classifyApiError('unknown', VERSION_TEXT), { scope: 'machine', message: VERSION_MESSAGE });
  assert.equal(classifyApiError('', VERSION_TEXT)?.scope, 'machine', 'no tag at all: the text decides');
});

test('classifyApiError: account errors are machine-level; a plain invalid request is the ticket\'s; overloaded and 500 are retryable; prose is no API error', () => {
  assert.equal(classifyApiError('authentication_failed', 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')?.scope, 'machine');
  assert.equal(classifyApiError('unknown', 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"no"}}')?.scope, 'machine');
  assert.deepEqual(classifyApiError('invalid_request', TOO_LONG), { scope: 'ticket', message: 'prompt is too long: 210000 tokens > 200000 maximum' });
  assert.equal(classifyApiError('unknown', 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')?.scope, 'retryable');
  assert.equal(classifyApiError('server_error', 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal"}}')?.scope, 'retryable');
  assert.equal(classifyApiError('unknown', 'API Error: 400 not json at all')?.scope, 'retryable', 'unparseable: left to the CLI');
  assert.equal(classifyApiError('unknown', 'The API Error: 400 page says so'), null);
  assert.equal(classifyApiError('', 'Fixed the 400 error on the API'), null);
});

test('foldFrame stops on the first version-error frame, before any re-prompt', () => {
  const f = newFrameFold();
  foldFrame(f, init as never);
  assert.equal(foldFrame(f, apiFrame(VERSION_TEXT) as never), 'stop');
  assert.deepEqual(f.apiError, { scope: 'machine', message: VERSION_MESSAGE });
  assert.equal(f.rateLimited, false, 'not a quota park');
});

test('a ticket-level error inside an agent does not stop the session; on the main thread it does', () => {
  const inAgent = newFrameFold();
  assert.equal(foldFrame(inAgent, apiFrame(TOO_LONG, { parent_tool_use_id: 'toolu_1' }) as never), 'continue');
  assert.equal(inAgent.apiError, undefined);
  const main = newFrameFold();
  assert.equal(foldFrame(main, apiFrame(TOO_LONG) as never), 'stop');
  assert.equal(main.apiError?.scope, 'ticket');
  // A machine error inside an agent is the same account: it stops.
  const machineInAgent = newFrameFold();
  assert.equal(foldFrame(machineInAgent, apiFrame(VERSION_TEXT, { parent_tool_use_id: 'toolu_1' }) as never), 'stop');
  // A retryable one never stops.
  const busy = newFrameFold();
  assert.equal(foldFrame(busy, apiFrame('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}') as never), 'continue');
});
