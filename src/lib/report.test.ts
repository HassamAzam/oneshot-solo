import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-project-env.js';
import './test-scratch-home.js';
import { RUNS, RUNS_ARCHIVE } from './config.js';
import { buildReportModel, redact, renderHtml } from './report.js';

test('redact leaves the words "Basic Information" alone', () => {
  const step = 'Open Profile › **Basic Information** and click **Edit**';
  assert.equal(redact(step), step);
  assert.equal(redact('Basic Informationen, Basic Authentication'), 'Basic Informationen, Basic Authentication');
});

test('redact still hides a real HTTP Basic credential', () => {
  // base64 of "user:pass" and "user:password"
  assert.equal(redact('curl -H "X: Basic dXNlcjpwYXNz"'), 'curl -H "X: Basic [redacted: basic credentials]"');
  assert.equal(redact('Basic dXNlcjpwYXNzd29yZA== sent'), 'Basic [redacted: basic credentials] sent');
});

test('redact hides a Basic credential whose password is not ASCII', () => {
  for (const pair of ['user:pässwörd', 'svc:p@ss€']) {
    assert.equal(redact(`Basic ${Buffer.from(pair).toString('base64')}`), 'Basic [redacted: basic credentials]', pair);
  }
});

test('redact still hides an Authorization header whatever its scheme', () => {
  assert.equal(redact('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: [redacted: credential header]');
});

const line = (o: unknown): string => JSON.stringify(o);
const init = line({ ts: 1000, type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-opus-5-5' });
const result = line({ ts: 61000, type: 'result', subtype: 'success', num_turns: 4, duration_ms: 60000, total_cost_usd: 1.25, session_id: 's-1',
  modelUsage: { 'claude-opus-5-5': { inputTokens: 35, outputTokens: 11, costUSD: 1.25 } } });

/** A run directory laid out the way journal.ts writes one: run.json, transcripts/, artifacts/. */
function runFixture(dir: string, iid: number, frames: string[]): void {
  mkdirSync(join(dir, 'transcripts'), { recursive: true });
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    runId: `r-${iid}`, iid, project: 'erp', title: `ticket ${iid}`, url: `https://gitlab.example.com/acme/erp/-/issues/${iid}`,
    createdAt: 1000, status: 'done', stoppedAt: 61000, mrIid: 3, mrUrl: 'https://gitlab.example.com/acme/erp/-/merge_requests/3', merged: true,
    phases: [{ phase: 'ticket', lap: 0, status: 'ok', startedAt: 1000, endedAt: 61000, model: 'claude-opus-5-5', turns: 4, sessionId: 's-1',
      durationMs: 60000, costUsd: 1.25, modelUsage: { 'claude-opus-5-5': { inputTokens: 35, outputTokens: 11, costUSD: 1.25 } }, resumed: false }],
  }));
  writeFileSync(join(dir, 'transcripts', 'ticket-lap0.jsonl'), `${frames.join('\n')}\n`);
}

test('buildReportModel takes a directory and renders an archived run', () => {
  const dir = join(RUNS_ARCHIVE, '7-r-7');
  runFixture(dir, 7, [init, result]);
  writeFileSync(join(dir, 'artifacts', '7-plan.md'), '# plan\n');

  const m = buildReportModel(dir);
  assert.ok(m, 'an archived run directory builds a model');
  assert.equal(m.iid, 7);
  assert.equal(m.merged, true);
  assert.equal(m.phases.length, 1);
  assert.equal(m.phases[0]!.attempts, 1);
  assert.equal(m.phases[0]!.results, 1);
  assert.equal(m.phases[0]!.tokens, 46);
  assert.equal(m.phases[0]!.costUsd, 1.25);
  assert.equal(m.summary?.durationMs, 60000);
  assert.equal(m.summary?.archived, '7-r-7');

  const html = renderHtml(m);
  assert.match(html, /ticket 7/);
  assert.match(html, /href="\/artifacts\/7\/7-plan\.md\?archived=7-r-7"/, 'the plan is linked through the archive');
  assert.doesNotMatch(html, /7-design\.md/, 'an artifact that does not exist is not linked');

  assert.equal(buildReportModel(join(RUNS, '7')), null, 'the live directory for the same iid does not exist');
});

test('report entries carry elapsed from ts and a checkpoint row for a Skill tool_use', () => {
  const dir = join(RUNS, '8');
  const assistant = (id: string, ts: number, content: unknown[]): string =>
    line({ ts, type: 'assistant', parent_tool_use_id: null, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content } });
  runFixture(dir, 8, [
    init,
    assistant('m1', 3500, [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'superpowers:brainstorming' } }]),
    line({ ts: 4000, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'loaded' }] } }),
    line({ ts: 5000, type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150000 } }),
    assistant('m2', 9000, [{ type: 'tool_use', id: 't2', name: 'mcp__gitlab__create_merge_request', input: { title: 'X' } }]),
    result,
  ]);

  const p = buildReportModel(dir)!.phases[0]!;
  const at = p.entries.findIndex((e) => e.kind === 'checkpoint');
  assert.ok(at >= 0, 'a superpowers Skill call becomes a checkpoint row');
  assert.deepEqual({ kind: p.entries[at]!.kind, label: p.entries[at]!.label }, { kind: 'checkpoint', label: 'superpowers:brainstorming' });
  assert.equal(p.entries[at + 1]!.kind, 'tool');
  assert.equal(p.entries[at + 1]!.label, 'Skill');
  assert.equal(p.entries[at + 1]!.elapsedMs, 2500, 'elapsed is the ts delta from the previous frame (init at 1000)');
  assert.equal(p.entries[at + 1]!.ts, 3500);

  const result0 = p.entries.find((e) => e.kind === 'result')!;
  assert.equal(result0.elapsedMs, 500);
  const compaction = p.entries.find((e) => e.kind === 'compaction');
  assert.deepEqual({ label: compaction?.label, text: compaction?.text }, { label: 'context compacted', text: '150000 tokens' });
  assert.deepEqual(p.checkpoints, ['superpowers:brainstorming', 'mr-opened']);
});

test('the run page model: a Sessions table per attempt, each handoff with its brief and report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-report-'));
  mkdirSync(join(dir, 'transcripts'), { recursive: true }); mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'artifacts', '412-handoffs.md'), 'ledger');
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId: 'r-1', iid: 412, project: 'p', title: 'Invoice reminder', url: 'u', createdAt: 1000, status: 'done', stoppedAt: 8000,
    phases: [{ phase: 'ticket', lap: 0, status: 'ok', startedAt: 1000, endedAt: 7000, model: 'claude-fable-5-1', turns: 2, costUsd: 0.6,
      modelUsage: { 'claude-fable-5-1': { inputTokens: 4, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 }, 'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } } }] }));
  const L = (o: unknown) => JSON.stringify(o);
  writeFileSync(join(dir, 'transcripts', 'ticket-lap0.jsonl'), [
    L({ ts: 1000, type: 'system', subtype: 'init', session_id: 's1', model: 'claude-fable-5-1' }),
    L({ ts: 2000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: { input_tokens: 2, output_tokens: 10 },
      content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { subagent_type: 'backend-agent', description: 'step 1', prompt: 'Do: plan step 1' } },
                { type: 'tool_use', id: 'tu2', name: 'Task', input: { subagent_type: 'general-purpose', description: 'stray', prompt: 'x' } }] } }),
    L({ ts: 2100, type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_agent', subagent_type: 'backend-agent' }),
    L({ ts: 2200, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: "handoff-guard: 'general-purpose' is not on this run's roster. Dispatch one of: solo-design." }] } }),
    L({ ts: 2500, type: 'assistant', parent_tool_use_id: 'tu1', agent_id: 'a1', subagent_type: 'backend-agent', message: { id: 'x1', model: 'claude-sonnet-5-5', usage: { input_tokens: 2, output_tokens: 8 }, content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } }),
    L({ ts: 5100, type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tu1', status: 'completed', usage: { total_tokens: 900, tool_uses: 1, duration_ms: 2900 } }),
    L({ ts: 5200, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '[Subagent hand-back] wrapper. The report follows:\n  commit: abc step 1\nagentId: a1\n<usage>subagent_tokens: 900</usage>' }] }] }, tool_use_result: { status: 'completed', totalDurationMs: 2900, totalToolUseCount: 1 } }),
    L({ ts: 6000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', model: 'claude-fable-5-1', usage: { input_tokens: 2, output_tokens: 10 }, content: [{ type: 'text', text: 'done' }] } }),
    L({ ts: 7000, type: 'result', subtype: 'success', session_id: 's1', num_turns: 2 }),
  ].join('\n') + '\n');

  const m = buildReportModel(dir)!;
  const p = m.phases[0]!;
  assert.deepEqual(p.sessions.map((r) => [r.kind, r.label]), [['orchestrator', 'orchestrator'], ['handoff', 'backend-agent'], ['handoff', 'general-purpose'], ['other', 'other']]);
  assert.equal(p.sessions[1]!.durationMs, 2900);
  assert.equal(p.sessions[1]!.exact, false);                       // no transcript files in this fixture: an estimate, and marked
  const d = p.agents.find((a) => a.agent === 'backend-agent')!;
  assert.equal(d.toolUseId, 'tu1'); assert.equal(d.brief, 'Do: plan step 1'); assert.equal(d.report, 'commit: abc step 1');
  assert.ok(p.agents.some((a) => a.agent === 'general-purpose'), 'the dispatch tool is recognised under both names');
  assert.equal(m.sessions.handoffs, 2); assert.equal(m.sessions.guardDenials, 1, 'only a refused dispatch counts, not another tool error that names the guard');
  assert.ok(m.artifacts.some((a) => a.name === '412-handoffs.md'));
  const html = renderHtml(m);
  for (const s of ['Sessions', 'cache read', 'cache write', 'est.', 'orchestrator share', 'guard denials']) assert.ok(html.includes(s), s);
});

test('an attempt with no tee renders with an empty Sessions table; a guard refusal counts wherever its name sits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-report-'));
  runFixture(dir, 413, [
    init,
    line({ ts: 2000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { subagent_type: 'backend-agent', description: 'd', prompt: 'p' } }] } }),
    line({ ts: 2100, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true,
      content: 'PreToolUse:Agent hook error: the guard could not run, so hooks/handoff-guard.cjs refused the dispatch' }] } }),
    line({ ts: 2200, type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cat hooks/handoff-guard.cjs' } }] } }),
    line({ ts: 2300, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true,
      content: 'cat: hooks/handoff-guard.cjs: No such file or directory' }] } }),
    result,
  ]);
  const journal = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { phases: Array<Record<string, unknown>> };
  journal.phases.push({ phase: 'ticket', lap: 1, status: 'failed', startedAt: 62000, endedAt: 63000, resumed: false,
    modelUsage: { 'claude-opus-5-5': { inputTokens: 3, outputTokens: 2, costUSD: 0.1 } } });
  writeFileSync(join(dir, 'run.json'), JSON.stringify(journal));

  const m = buildReportModel(dir)!;
  assert.equal(m.phases[0]!.sessions[0]!.kind, 'orchestrator', 'an attempt recorded without telemetry is measured from its tee');
  assert.deepEqual(m.phases[1]!.sessions, [], 'no tee: no rows of its own');
  assert.equal(m.sessions.guardDenials, 1, 'only a refused dispatch counts, not another tool error that names the guard');
  assert.match(renderHtml(m), /guard denials <b>1<\/b>/);
});

test('the artifact links follow the reading order and include the earlier run\'s result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-report-'));
  runFixture(dir, 414, [init, result]);
  const names = ['414-result.prev.json', '414-result.json', '414-handoffs.md', '414-verify.md', 'cases.json', '414-plan.md', '414-design.md', '414-repro.md', '414-ticket.md'];
  for (const name of names) writeFileSync(join(dir, 'artifacts', name), 'x');
  assert.deepEqual(buildReportModel(dir)!.artifacts.map((a) => a.name),
    ['414-ticket.md', '414-repro.md', '414-design.md', '414-plan.md', 'cases.json', '414-verify.md', '414-handoffs.md', '414-result.json', '414-result.prev.json']);
});

/** A stand-in for the page: enough of `document` for the viewer script to build its rows into. */
class FakeElement {
  children: FakeElement[] = [];
  className = '';
  textContent = '';
  title = '';
  colSpan = 0;
  private listeners: Record<string, Array<() => void>> = {};
  constructor(readonly tag: string) {}
  classList = {
    add: (c: string) => { if (!this.className.split(' ').includes(c)) this.className = `${this.className} ${c}`.trim(); },
    toggle: (c: string) => { const all = this.className.split(' ').filter(Boolean); this.className = (all.includes(c) ? all.filter((x) => x !== c) : [...all, c]).join(' '); },
  };
  appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
  addEventListener(type: string, fn: () => void): void { (this.listeners[type] ??= []).push(fn); }
  remove(): void {}
  click(): void { for (const fn of this.listeners.click ?? []) fn(); }
  all(): FakeElement[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  text(): string { return this.textContent + this.children.map((c) => c.text()).join(''); }
}

/** Runs the page's own script over its own payload and opens every attempt, as a reader clicking each row would. */
function drawn(html: string): FakeElement {
  const [, payload, script] = /<script type="application\/json" id="payload">([\s\S]*?)<\/script>\s*<script>([\s\S]*?)<\/script>/.exec(html)!;
  const rows = new FakeElement('tbody');
  const document = { createElement: (tag: string) => new FakeElement(tag), getElementById: (id: string) => (id === 'payload' ? { textContent: payload } : rows) };
  new Function('document', script!)(document);
  for (const row of rows.children.filter((r) => r.className.split(' ').includes('row'))) row.click();
  return rows;
}

const fable = (o: number, cr: number) => ({ inputTokens: 4, outputTokens: o, cacheReadInputTokens: cr, cacheCreationInputTokens: 3400, costUSD: 0.5 });
const sonnet = { inputTokens: 4, outputTokens: 400, cacheReadInputTokens: 2000, cacheCreationInputTokens: 2500, costUSD: 0.1 };
function measuredRun(handoffTokens: { input: number; output: number; cacheRead: number; cacheWrite: number }): string {
  const dir = mkdtempSync(join(tmpdir(), 'solo-report-'));
  mkdirSync(join(dir, 'transcripts'), { recursive: true }); mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId: 'r-1', iid: 415, project: 'p', title: 'Invoice reminder', url: 'u', createdAt: 1000, status: 'done', stoppedAt: 8000,
    phases: [{ phase: 'ticket', lap: 0, status: 'ok', startedAt: 1000, endedAt: 7000, model: 'claude-fable-5-1', turns: 2, costUsd: 0.6,
      modelUsage: { 'claude-fable-5-1': fable(180, 3100), 'claude-sonnet-5-5': sonnet },
      orchestrator: { turns: 2, tokens: { input: 4, output: 180, cacheRead: 3100, cacheWrite: 3400 }, exact: true, model: 'claude-fable-5-1' },
      handoffs: [{ n: 1, toolUseId: 'tu1', agentId: 'a1', agent: 'backend-agent', description: 'step 1', model: 'claude-sonnet-5-5', status: 'completed', startedAt: 2000, endedAt: 5200,
        durationMs: 2900, turns: 2, toolUses: 3, tokens: handoffTokens, exact: true, contextTokens: 2602, briefChars: 26, reportChars: 18 }] }] }));
  return dir;
}
const cellsOf = (row: FakeElement): string[] => row.children.map((td) => td.text());

test('the run page shows the SDK\'s own total under the sum, and marks the sum when the rows add up to something else', () => {
  const m = buildReportModel(measuredRun({ input: 4, output: 900, cacheRead: 9000, cacheWrite: 2500 }))!;
  assert.deepEqual(m.phases[0]!.sdk, { attempts: 1, reconciled: false, total: { input: 8, output: 580, cacheRead: 5100, cacheWrite: 5900 } });
  const rows = drawn(renderHtml(m)).all();
  const sum = rows.find((r) => r.tag === 'tr' && r.className.split(' ').includes('stotal'))!;
  const sdk = rows.find((r) => r.tag === 'tr' && r.className.split(' ').includes('ssdk'))!;
  assert.ok(sum && sdk, 'both rows are drawn');
  assert.deepEqual(cellsOf(sum).slice(7, 11), ['~8', '~1k', '~12k', '~6k'], 'the sum of the rows, marked');
  assert.ok(sum.children.slice(7, 11).every((td) => /SDK/.test(td.title)), 'the mark says the rows and the SDK disagree');
  assert.equal(cellsOf(sdk)[1], 'SDK total');
  assert.deepEqual(cellsOf(sdk).slice(7, 11), ['8', '580', '5k', '6k'], 'the SDK\'s own four counts, unmarked');
  const table = rows.find((r) => r.tag === 'tbody' && r.children.includes(sum))!;
  assert.equal(table.children.indexOf(sdk), table.children.indexOf(sum) + 1, 'directly under the sum');
});

test('the run page: rows that add up to the SDK\'s total leave the sum unmarked, and an attempt with no SDK total has no such row', () => {
  const m = buildReportModel(measuredRun({ input: 4, output: 400, cacheRead: 2000, cacheWrite: 2500 }))!;
  assert.deepEqual(m.phases[0]!.sdk, { attempts: 1, reconciled: true, total: { input: 8, output: 580, cacheRead: 5100, cacheWrite: 5900 } });
  const rows = drawn(renderHtml(m)).all();
  const sum = rows.find((r) => r.tag === 'tr' && r.className.split(' ').includes('stotal'))!;
  assert.deepEqual(cellsOf(sum).slice(7, 11), ['8', '580', '5k', '6k']);
  assert.deepEqual(cellsOf(rows.find((r) => r.className.split(' ').includes('ssdk'))!).slice(7, 11), ['8', '580', '5k', '6k']);

  const dir = measuredRun({ input: 4, output: 400, cacheRead: 2000, cacheWrite: 2500 });
  const journal = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { phases: Array<Record<string, unknown>> };
  delete journal.phases[0]!.modelUsage; journal.phases[0]!.status = 'infra';
  writeFileSync(join(dir, 'run.json'), JSON.stringify(journal));
  const partial = buildReportModel(dir)!;
  assert.equal(partial.phases[0]!.sdk, null);
  assert.equal(drawn(renderHtml(partial)).all().some((r) => r.className.split(' ').includes('ssdk')), false);
});

const HANDOFF = (n: number, agent: string) => ({ n, toolUseId: `tu${n}`, agentId: `a${n}`, agent, description: agent, model: 'claude-opus-5-5', status: 'completed', startedAt: 1000 + n, endedAt: 2000 + n, durationMs: 1000, turns: 3, toolUses: 2, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, exact: true, contextTokens: 10, briefChars: 5, reportChars: 5 });
const ROUND = (n: number, agent: string, stage: string, pass: boolean, attempt = 0) => ({ n, agent, stage, attempt, at: 't', pass, issues: pass ? [] : [{ kind: 'k', detail: `d${n}` }], repaired: attempt === 1 && pass, unresolved: attempt === 1 && !pass });
function evalsRun(name: string, evals: string | null): string {
  const dir = join(RUNS, name); mkdirSync(join(dir, 'transcripts'), { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId: `r-${name}`, iid: Number(name), project: 'p', title: 't', url: 'u', createdAt: 1000, status: 'done', stoppedAt: 8000,
    phases: [{ phase: 'ticket', lap: 0, status: 'ok', startedAt: 1000, endedAt: 7000, model: 'claude-fable-5-1', turns: 2, handoffs: [HANDOFF(1, 'solo-design'), HANDOFF(2, 'solo-plan')] }] }));
  if (evals !== null) writeFileSync(join(dir, 'evals.json'), evals);
  return dir;
}

test('the run page model joins eval rounds to the Sessions rows and sums them for the header', () => {
  const dir = evalsRun('901', JSON.stringify({ iid: 901, rounds: [ROUND(1, 'solo-design', 'design', true), ROUND(2, 'solo-plan', 'plan', false)] }));
  const m = buildReportModel(dir)!;
  assert.deepEqual(m.sessions.evals, { graded: 2, passed: 1, repaired: 0, unresolved: 0 });
  const rows = m.phases[0]!.sessions.filter((r) => r.kind === 'handoff');
  assert.deepEqual(rows.map((r) => r.eval), ['pass', 'failed']);
  assert.deepEqual(rows[1]!.evalIssues, [{ kind: 'k', detail: 'd2' }]);
  const html = renderHtml(m);
  assert.ok(html.includes('evals <b>1/2</b>'), 'the header count');
  assert.ok(html.includes('Jam · non-deterministic · one orchestrator'), 'the top bar');
  assert.ok(html.includes("'Eval'"), 'the Sessions column');
});

test('a malformed evals.json reads as unreadable and the page still builds; no file is null', () => {
  const m = buildReportModel(evalsRun('902', '{nope'))!;
  assert.equal(m.sessions.evals, 'unreadable');
  assert.ok(renderHtml(m).includes('evals: unreadable'));
  assert.equal(buildReportModel(evalsRun('903', null))!.sessions.evals, null);
  assert.deepEqual(buildReportModel(evalsRun('903', null))!.phases[0]!.sessions.filter((r) => r.kind === 'handoff').map((r) => r.eval), [null, null]);
});

test('eval rounds join Sessions rows by tool use id, so a second attempt and out-of-order reviewers land on the right row', () => {
  const dir = join(RUNS, '904'); mkdirSync(join(dir, 'transcripts'), { recursive: true });
  const h = (n: number, agent: string, tu: string) => ({ ...HANDOFF(n, agent), toolUseId: tu });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId: 'r-904', iid: 904, project: 'p', title: 't', url: 'u', createdAt: 1000, status: 'done', stoppedAt: 8000,
    phases: [
      { phase: 'ticket', lap: 0, status: 'aborted', startedAt: 1000, endedAt: 3000, model: 'm', turns: 1, handoffs: [h(1, 'solo-design', 'tuA')] },
      { phase: 'ticket', lap: 1, status: 'ok', startedAt: 3000, endedAt: 7000, model: 'm', turns: 2, handoffs: [h(1, 'backend-reviewer-agent', 'tuB'), h(2, 'frontend-reviewer-agent', 'tuC')] },
    ] }));
  writeFileSync(join(dir, 'evals.json'), JSON.stringify({ iid: 904, rounds: [
    { ...ROUND(1, 'solo-design', 'design', true), toolUseId: 'tuA' },
    { ...ROUND(2, 'backend-reviewer-agent', 'review', false), toolUseId: 'tuB' },
    { ...ROUND(3, 'frontend-reviewer-agent', 'review', true), toolUseId: 'tuC' }] }));
  const m = buildReportModel(dir)!;
  const rows = (lap: number) => m.phases[lap]!.sessions.filter((r) => r.kind === 'handoff').map((r) => [r.label, r.eval]);
  assert.deepEqual(rows(0), [['solo-design', 'pass']]);
  assert.deepEqual(rows(1), [['backend-reviewer-agent', 'failed'], ['frontend-reviewer-agent', 'pass']], 'by tool use id, not by the per-attempt number');
});
