import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sessionStats, mergeUsage, runSummary, attemptTokens, attemptTelemetry, runSessions, transcriptUsage, weighted } from './telemetry.js';

const line = (o: unknown) => JSON.stringify(o);
const assistant = (id: string, ts: number, usage: Record<string, number>, content: unknown[], parent: string | null = null) =>
  line({ ts, type: 'assistant', parent_tool_use_id: parent, message: { id, model: 'claude-opus-5-5', usage, content } });

function fixture(extra: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'solo-tel-'));
  const f = join(dir, 'ticket-lap0.jsonl');
  writeFileSync(f, [
    line({ ts: 1000, type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-opus-5-5', skills: ['superpowers:brainstorming'], plugins: [{ name: 'superpowers', path: '/sp' }] }),
    assistant('m1', 2000, { input_tokens: 10, output_tokens: 5 }, [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'superpowers:brainstorming' } }]),
    assistant('m1', 2001, { input_tokens: 10, output_tokens: 7 }, [{ type: 'text', text: 'same message, streamed again' }]),
    line({ ts: 2500, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    assistant('m2', 3000, { input_tokens: 20, output_tokens: 3 }, [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }]),
    assistant('m3', 3500, { input_tokens: 4, output_tokens: 1 }, [{ type: 'text', text: 'sub' }], 't2'),
    line({ ts: 4000, type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150000 } }),
    assistant('m4', 5000, { input_tokens: 1, output_tokens: 1 }, [{ type: 'tool_use', id: 't3', name: 'mcp__gitlab__create_merge_request', input: { title: 'X' } }]),
    line({ ts: 6000, type: 'result', subtype: 'success', num_turns: 4, duration_ms: 5000, duration_api_ms: 4000, total_cost_usd: 1.25, session_id: 's-1',
      usage: { input_tokens: 31, output_tokens: 9 }, modelUsage: { 'claude-opus-5-5': { inputTokens: 35, outputTokens: 11, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1.25 } },
      structured_output: { summary: 'done' } }),
    line({ ts: 7000, type: 'result', subtype: 'error_during_execution', num_turns: 0, duration_ms: 0, total_cost_usd: 0 }),
    ...extra,
  ].join('\n') + '\n');
  return f;
}

test('sessionStats: first result wins, usage is max-per-message-id, subagent split, checkpoints and compactions', () => {
  const s = sessionStats(fixture());
  assert.equal(s.turns, 4);
  assert.equal(s.durationMs, 5000);
  assert.equal(s.costUsd, 1.25);
  assert.equal(s.tokens.main, 10 + 7 + 20 + 3 + 1 + 1);       // m1 counted once at its max output (7)
  assert.equal(s.tokens.subagent, 4 + 1);
  assert.deepEqual(s.tokens.byModel, { 'claude-opus-5-5': 46 });  // from modelUsage: 35 + 11
  assert.deepEqual(s.toolCounts, { Skill: 1, Bash: 1, mcp__gitlab__create_merge_request: 1 });
  assert.deepEqual(s.skills, ['superpowers:brainstorming']);
  assert.deepEqual(s.checkpoints.map((c) => c.name), ['superpowers:brainstorming', 'mr-opened']);
  assert.equal(s.checkpoints[1]!.ts, 5000);
  assert.equal(s.compactions, 1);
  assert.equal(s.truncatedTail, false);
});

test('sessionStats tolerates a half-written last line and a missing result frame', () => {
  const f = fixture(['{"ts":8000,"type":"assistant","message":{"id":"m9","usage":{"input_tokens":1']);
  const s = sessionStats(f);
  assert.equal(s.truncatedTail, true);
  assert.equal(s.turns, 4);
});

test('mergeUsage keeps the max of each field per id', () => {
  const m = new Map();
  mergeUsage(m, 'a', { input_tokens: 5, output_tokens: 1 });
  mergeUsage(m, 'a', { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 100 });
  assert.deepEqual(m.get('a'), { input: 5, output: 9, cr: 100, cw: 0 });
});

test('runSummary derives wall clock, live flag and totals from the journal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-run-'));
  const j = { runId: 'r-1', iid: 7, project: 'erp', title: 'T', url: 'u', createdAt: 1000, status: 'running' as const, pid: process.pid, phases: [
    { phase: 'ticket' as const, lap: 0, status: 'infra' as const, startedAt: 1000, endedAt: 2000, turns: 3, modelUsage: { m: { inputTokens: 5, outputTokens: 5, costUSD: 0.1 } } },
    { phase: 'ticket' as const, lap: 1, status: 'running' as const, startedAt: 2000 },
  ] };
  const s = runSummary(j, dir);
  assert.equal(s.live, true);
  assert.equal(s.attempts, 2);
  assert.equal(s.turns, 3);
  assert.equal(s.tokens, 10);
  assert.ok(s.durationMs >= Date.now() - 1000 - 5);
  const done = runSummary({ ...j, status: 'done' as const, stoppedAt: 9000, mrUrl: 'https://x/!1', merged: true }, dir);
  assert.equal(done.durationMs, 8000);
  assert.equal(done.live, false);
  assert.equal(done.merged, true);
});

test('attemptTokens falls back to oneshot\'s legacy weighted count when modelUsage is absent', () => {
  assert.equal(attemptTokens({ weighted: 70303 }), 70303);
  assert.equal(attemptTokens({ modelUsage: { m: { inputTokens: 5, outputTokens: 5 } }, weighted: 70303 }), 10);
  assert.equal(attemptTokens({}), 0);
  const dir = mkdtempSync(join(tmpdir(), 'solo-legacy-'));
  const j = { runId: 'r-9', iid: 9, project: 'erp', title: 'legacy', url: 'u', createdAt: 1000, status: 'done' as const, stoppedAt: 5000,
    phases: [{ phase: 'ticket' as const, lap: 0, status: 'ok' as const, startedAt: 1000, endedAt: 4000, weighted: 461000 }] };
  assert.equal(runSummary(j, dir).tokens, 461000);
});

const usage = (i: number, o: number, cr: number, cw: number) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
const entry = (id: string, model: string, u: Record<string, number>, stop: string | null) => line({ type: 'assistant', isSidechain: false, timestamp: '2026-11-10T10:00:00Z', message: { id, model, stop_reason: stop, usage: u } });

/** One attempt: the orchestrator (m1, m2) hands off once to backend-agent (a1: x1, x2). Shapes: spec Appendix A. */
function attempt(opts: { cut?: boolean } = {}): { tee: string; main: string; agent: string } {
  const dir = mkdtempSync(join(tmpdir(), 'solo-att-'));
  const main = join(dir, 'main.jsonl'); const agent = join(dir, 'agent-a1.jsonl'); const tee = join(dir, 'ticket-lap0.jsonl');
  writeFileSync(main, [
    entry('m0', 'claude-fable-5-1', usage(5, 50, 100, 100), 'end_turn'),            // an earlier attempt's message: not in this tee
    entry('m1', 'claude-fable-5-1', usage(2, 8, 0, 3000), null),
    entry('m1', 'claude-fable-5-1', usage(2, 120, 0, 3000), 'tool_use'),
    entry('m2', 'claude-fable-5-1', usage(2, 60, 3100, 400), 'end_turn'),
  ].join('\n') + '\n');
  writeFileSync(agent, [
    entry('x1', 'claude-sonnet-5-5', usage(2, 8, 0, 2000), null),
    entry('x1', 'claude-sonnet-5-5', usage(2, 300, 0, 2000), 'tool_use'),
    entry('x2', 'claude-sonnet-5-5', usage(2, 100, 2000, 500), 'end_turn'),
  ].join('\n') + '\n');
  const frames = [
    line({ ts: 1000, type: 'system', subtype: 'init', session_id: 's1', model: 'claude-fable-5-1' }),
    line({ ts: 1100, type: 'oneshot', subtype: 'session_transcript', path: main }),
    line({ ts: 2000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: usage(2, 8, 0, 3000),
      content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { subagent_type: 'backend-agent', description: 'step 1', prompt: 'Ticket: /art/412-ticket.md' } }] } }),
    line({ ts: 2100, type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_agent', subagent_type: 'backend-agent' }),
    line({ ts: 2500, type: 'assistant', parent_tool_use_id: 'tu1', agent_id: 'a1', subagent_type: 'backend-agent', message: { id: 'x1', model: 'claude-sonnet-5-5', usage: usage(2, 8, 0, 2000),
      content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } }),
  ];
  if (!opts.cut) frames.push(
    line({ ts: 5000, type: 'oneshot', subtype: 'agent_transcript', agent_id: 'a1', agent_type: 'backend-agent', path: agent }),
    line({ ts: 5100, type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tu1', status: 'completed', usage: { total_tokens: 2602, tool_uses: 3, duration_ms: 2900 } }),
    line({ ts: 5200, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'commit: abc step 1' }] }] },
      tool_use_result: { status: 'completed', agentId: 'a1', resolvedModel: 'claude-sonnet-5-5', totalDurationMs: 2900, totalToolUseCount: 3 } }),
    line({ ts: 6000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', model: 'claude-fable-5-1', usage: usage(2, 10, 3100, 400), content: [{ type: 'text', text: 'done' }] } }),
    line({ ts: 7000, type: 'result', subtype: 'success', session_id: 's1', num_turns: 2, usage: usage(4, 180, 3100, 3400), total_cost_usd: 0.601, modelUsage: MODEL_USAGE }),
  );
  writeFileSync(tee, frames.join('\n') + '\n');
  return { tee, main, agent };
}
const MODEL_USAGE = {
  'claude-fable-5-1': { inputTokens: 4, outputTokens: 180, cacheReadInputTokens: 3100, cacheCreationInputTokens: 3400, costUSD: 0.5 },
  'claude-sonnet-5-5': { inputTokens: 4, outputTokens: 400, cacheReadInputTokens: 2000, cacheCreationInputTokens: 2500, costUSD: 0.1 },
  'claude-haiku-5-5': { inputTokens: 1000, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 },
};
const ORCH = { turns: 2, tokens: { input: 4, output: 180, cacheRead: 3100, cacheWrite: 3400 }, exact: true, model: 'claude-fable-5-1' };
const HANDOFF = { n: 1, toolUseId: 'tu1', agentId: 'a1', agent: 'backend-agent', description: 'step 1', model: 'claude-sonnet-5-5', status: 'completed' as const,
  startedAt: 2000, endedAt: 5200, durationMs: 2900, turns: 2, toolUses: 3, tokens: { input: 4, output: 400, cacheRead: 2000, cacheWrite: 2500 }, exact: true,
  contextTokens: 2602, briefChars: 26, reportChars: 18 };

test('transcriptUsage: the last snapshot per message id; onlyIds restricts it; an unreadable file is null', () => {
  const { main } = attempt();
  assert.deepEqual(transcriptUsage(main, new Set(['m1', 'm2'])), { turns: 2, tokens: ORCH.tokens, model: 'claude-fable-5-1' });
  assert.equal(transcriptUsage(main)!.turns, 3);
  assert.equal(transcriptUsage('/nonexistent.jsonl'), null);
  assert.equal(weighted({ input: 4, output: 180, cacheRead: 3100, cacheWrite: 3400 }), 4 + 900 + 310 + 4250);
});

test('attemptTelemetry: exact tokens for the orchestrator and for each handoff, from their own transcripts', () => {
  assert.deepEqual(attemptTelemetry(attempt().tee), { orchestrator: ORCH, handoffs: [HANDOFF] });
});

test('attemptTelemetry: an unreadable agent transcript falls back to the stream and says so', () => {
  const a = attempt(); rmSync(a.agent);
  const h = attemptTelemetry(a.tee).handoffs[0]!;
  assert.deepEqual(h.tokens, { input: 2, output: 8, cacheRead: 0, cacheWrite: 2000 });
  assert.equal(h.exact, false); assert.equal(h.turns, 1); assert.equal(h.model, 'claude-sonnet-5-5');
});

test('attemptTelemetry: a session killed mid-handoff still has its rows', () => {
  const t = attemptTelemetry(attempt({ cut: true }).tee);
  assert.deepEqual(t.orchestrator, { turns: 1, tokens: { input: 2, output: 120, cacheRead: 0, cacheWrite: 3000 }, exact: true, model: 'claude-fable-5-1' });
  const h = t.handoffs[0]!;
  assert.equal(h.status, 'running'); assert.equal(h.endedAt, null); assert.equal(h.durationMs, 500);       // to the last frame seen
  assert.equal(h.toolUses, 1); assert.equal(h.exact, false); assert.equal(h.reportChars, 0); assert.equal(h.contextTokens, 0);
  assert.deepEqual(attemptTelemetry('/nonexistent/ticket-lap0.jsonl'), { orchestrator: { turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, exact: false, model: '' }, handoffs: [] });
});

test('attemptTelemetry: a refused dispatch is a failed row that spent nothing', () => {
  const tee = join(mkdtempSync(join(tmpdir(), 'solo-att-')), 'ticket-lap0.jsonl');
  writeFileSync(tee, [
    line({ ts: 2000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: usage(2, 8, 0, 0),
      content: [{ type: 'tool_use', id: 'tu9', name: 'Task', input: { subagent_type: 'general-purpose', description: 'stray', prompt: 'x' } }] } }),
    line({ ts: 2010, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu9', is_error: true, content: "Agent type 'general-purpose' not found. Available agents: solo-design" }] } }),
  ].join('\n') + '\n');
  const h = attemptTelemetry(tee).handoffs[0]!;
  assert.equal(h.agent, 'general-purpose'); assert.equal(h.status, 'failed'); assert.equal(h.agentId, '');
  assert.equal(h.endedAt, 2010); assert.equal(h.durationMs, 10);
  assert.deepEqual(h.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }); assert.equal(h.exact, true);
});

const rec = (lap: number, extra: Record<string, unknown>) => ({ phase: 'ticket' as const, lap, status: 'ok' as const, startedAt: 1000 + lap, model: 'claude-fable-5-1', ...extra });

test('runSessions: rows add up to the SDK total; the remainder is its own row; cost is split per model', () => {
  const s = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601, orchestrator: ORCH, handoffs: [HANDOFF] })] as never);
  assert.deepEqual(s.rows.map((r) => [r.kind, r.label, r.costUsd === null ? null : Math.round(r.costUsd * 1000) / 1000]),
    [['orchestrator', 'orchestrator', 0.5], ['handoff', 'backend-agent', 0.1], ['other', 'other', 0.001]]);
  assert.deepEqual(s.rows[2]!.tokens, { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(s.total, { input: 1008, output: 600, cacheRead: 5100, cacheWrite: 5900 });
  assert.equal(s.costUsd, 0.601); assert.equal(s.partial, false); assert.equal(s.handoffs, 1);
  assert.equal(Math.round(s.orchestratorShare! * 100), 46);                  // 5464 of 11893 weighted
});

test('runSessions: a killed attempt and the one that resumed it are one chain, counted once', () => {
  const o0 = { turns: 1, tokens: { input: 1, output: 10, cacheRead: 100, cacheWrite: 1000 }, exact: true, model: 'claude-fable-5-1' };
  const o1 = { turns: 1, tokens: { input: 1, output: 30, cacheRead: 300, cacheWrite: 3000 }, exact: true, model: 'claude-fable-5-1' };
  const h0 = { ...HANDOFF, tokens: { input: 1, output: 20, cacheRead: 200, cacheWrite: 2000 } };
  const chain = { 'claude-fable-5-1': { inputTokens: 2, outputTokens: 40, cacheReadInputTokens: 400, cacheCreationInputTokens: 4000, costUSD: 0.8 },
    'claude-sonnet-5-5': { inputTokens: 1, outputTokens: 20, cacheReadInputTokens: 200, cacheCreationInputTokens: 2000, costUSD: 0.2 } };
  const phases = [rec(0, { status: 'infra', orchestrator: o0, handoffs: [h0] }), rec(1, { resumed: true, modelUsage: chain, costUsd: 1.0, orchestrator: o1, handoffs: [] })];
  const s = runSessions(phases as never);
  assert.deepEqual(s.total, { input: 3, output: 60, cacheRead: 600, cacheWrite: 6000 });
  assert.equal(s.costUsd, 1.0); assert.equal(s.partial, false);
  const cost = (lap: number, kind: string) => s.rows.find((r) => r.lap === lap && r.kind === kind)!.costUsd!;
  assert.ok(Math.abs(cost(0, 'orchestrator') - 0.8 * 1311 / 5242) < 1e-9);
  assert.ok(Math.abs(cost(1, 'orchestrator') - 0.8 * 3931 / 5242) < 1e-9);
  assert.ok(Math.abs(cost(0, 'handoff') - 0.2) < 1e-9);
  assert.deepEqual(s.rows.filter((r) => r.kind === 'other').map((r) => r.lap), [1]);          // once, on the chain's last attempt
  const j = { runId: 'r', iid: 1, project: 'p', title: 't', url: 'u', createdAt: 0, status: 'done', phases } as never;
  assert.equal(runSummary(j, '/x').tokens, 63);                                                // was 126 when every attempt was added
  assert.equal(runSummary(j, '/x').costUsd, 1.0);
  assert.equal(runSummary(j, '/x').handoffs, 1);
});

test('runSessions: a chain with no result frame is partial — rows summed, other unknown, no cost', () => {
  const s = runSessions([rec(0, { status: 'infra', orchestrator: ORCH, handoffs: [HANDOFF] })] as never);
  assert.equal(s.partial, true); assert.equal(s.costUsd, null);
  assert.deepEqual(s.total, { input: 8, output: 580, cacheRead: 5100, cacheWrite: 5900 });
  assert.equal(s.rows.find((r) => r.kind === 'other')!.tokens, null);
  assert.ok(s.rows.every((r) => r.costUsd === null));
});

test('runSessions: a model the SDK names differently costs null, never NaN; a journal from before this change still totals', () => {
  const odd = { 'claude-fable-5-1[1m]': MODEL_USAGE['claude-fable-5-1'], 'claude-sonnet-5-5': MODEL_USAGE['claude-sonnet-5-5'], 'gpt-x': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01 } };
  const s = runSessions([rec(0, { modelUsage: odd, costUsd: 0.61, orchestrator: ORCH, handoffs: [{ ...HANDOFF, model: 'unknown-model' }] })] as never);
  assert.equal(s.rows[0]!.costUsd, 0.5);                                    // a key that starts with the row's model matches
  assert.equal(s.rows[1]!.costUsd, null);
  assert.ok(s.rows.every((r) => r.costUsd === null || Number.isFinite(r.costUsd)));
  const old = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601 })] as never);
  assert.equal(old.handoffs, 0); assert.equal(old.orchestratorShare, null);
  assert.deepEqual(old.total, { input: 1008, output: 600, cacheRead: 5100, cacheWrite: 5900 });
});

test('attemptTelemetry: malformed frames and content blocks never throw', () => {
  const tee = join(mkdtempSync(join(tmpdir(), 'solo-att-')), 'ticket-lap0.jsonl');
  writeFileSync(tee, [
    'null', '[]', '"str"', '{not json',
    line({ type: 'assistant', message: { content: [null, 'x', { type: 'tool_use' }] } }),
    line({ type: 'user', message: { content: [null] } }),
  ].join('\n') + '\n');
  assert.deepEqual(attemptTelemetry(tee), { orchestrator: { turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, exact: false, model: '' }, handoffs: [] });
});

test('attemptTelemetry: a main transcript that lacks a message is filled from the tee and is not exact', () => {
  const a = attempt();
  writeFileSync(a.main, [
    entry('m1', 'claude-fable-5-1', usage(2, 8, 0, 3000), null),
    entry('m1', 'claude-fable-5-1', usage(2, 120, 0, 3000), 'tool_use'),
  ].join('\n') + '\n');
  assert.deepEqual(attemptTelemetry(a.tee).orchestrator,
    { turns: 2, tokens: { input: 4, output: 130, cacheRead: 3100, cacheWrite: 3400 }, exact: false, model: 'claude-fable-5-1' });
});

test('attemptTelemetry: an agent transcript that lacks a message the tee saw is not exact', () => {
  const a = attempt();
  writeFileSync(a.agent, entry('x2', 'claude-sonnet-5-5', usage(2, 100, 2000, 500), 'end_turn') + '\n');
  const h = attemptTelemetry(a.tee).handoffs[0]!;
  assert.equal(h.exact, false); assert.equal(h.turns, 2);
  assert.deepEqual(h.tokens, { input: 4, output: 108, cacheRead: 2000, cacheWrite: 2500 });
});

test('attemptTelemetry: a usage field that is not a number counts as 0', () => {
  const tee = join(mkdtempSync(join(tmpdir(), 'solo-att-')), 'ticket-lap0.jsonl');
  writeFileSync(tee, line({ ts: 1, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: { input_tokens: 3, output_tokens: 'abc' }, content: [] } }) + '\n');
  const o = attemptTelemetry(tee).orchestrator;
  assert.equal(o.tokens.output, 0); assert.equal(o.tokens.input, 3);
  assert.ok(Object.values(o.tokens).every(Number.isFinite));
});

test('attemptTelemetry: two dispatches in one message are two handoffs', () => {
  const tee = join(mkdtempSync(join(tmpdir(), 'solo-att-')), 'ticket-lap0.jsonl');
  const dispatch = (id: string, agent: string) => ({ type: 'tool_use', id, name: 'Agent', input: { subagent_type: agent, description: `review ${id}`, prompt: 'p' } });
  writeFileSync(tee, [
    line({ ts: 1000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: usage(1, 1, 0, 0),
      content: [dispatch('tu1', 'backend-reviewer-agent'), dispatch('tu2', 'spec-conformance-agent')] } }),
    line({ ts: 1010, type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_agent', subagent_type: 'backend-reviewer-agent' }),
    line({ ts: 1020, type: 'system', subtype: 'task_started', task_id: 'a2', tool_use_id: 'tu2', task_type: 'local_agent', subagent_type: 'spec-conformance-agent' }),
    line({ ts: 3000, type: 'system', subtype: 'task_notification', task_id: 'a2', tool_use_id: 'tu2', status: 'failed', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 1900 } }),
    line({ ts: 3010, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: 'no' }] }] } }),
    line({ ts: 4000, type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tu1', status: 'completed', usage: { total_tokens: 20, tool_uses: 2, duration_ms: 2900 } }),
    line({ ts: 4010, type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'ok' }] }] } }),
  ].join('\n') + '\n');
  const hs = attemptTelemetry(tee).handoffs;
  assert.deepEqual(hs.map((h) => [h.n, h.agent, h.agentId, h.status, h.durationMs]),
    [[1, 'backend-reviewer-agent', 'a1', 'completed', 2900], [2, 'spec-conformance-agent', 'a2', 'failed', 1900]]);
});

test('runSessions: a missing costUsd is the sum of the per-model costs', () => {
  const s = runSessions([rec(0, { modelUsage: MODEL_USAGE, orchestrator: ORCH, handoffs: [HANDOFF] })] as never);
  assert.ok(Math.abs(s.costUsd! - 0.601) < 1e-9);
});

test('runSessions: two separate chains are summed, each with its own remainder', () => {
  const second = { 'claude-fable-5-1': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: 0.2 } };
  const s = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601 }), rec(1, { modelUsage: second, costUsd: 0.2 })] as never);
  assert.deepEqual(s.total, { input: 1018, output: 620, cacheRead: 5130, cacheWrite: 5940 });
  assert.ok(Math.abs(s.costUsd! - 0.801) < 1e-9);
  assert.deepEqual(s.rows.filter((r) => r.kind === 'other').map((r) => r.lap), [0, 1]);
});

test('runSessions: the remainder is exact only when every row it is derived from is', () => {
  const inexact = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601, orchestrator: ORCH, handoffs: [{ ...HANDOFF, exact: false }] })] as never);
  assert.equal(inexact.rows.find((r) => r.kind === 'other')!.exact, false);
  const exact = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601, orchestrator: ORCH, handoffs: [HANDOFF] })] as never);
  assert.equal(exact.rows.find((r) => r.kind === 'other')!.exact, true);
});

test('runSummary measures a running run\'s unrecorded attempt from its tee; a finished run reads the journal alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-live-'));
  mkdirSync(join(dir, 'transcripts'));
  writeFileSync(join(dir, 'transcripts', 'ticket-lap0.jsonl'), [
    line({ ts: 2000, type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-fable-5-1', usage: usage(2, 8, 0, 0),
      content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { subagent_type: 'backend-agent', description: 'step 1', prompt: 'p' } }] } }),
  ].join('\n') + '\n');
  const j = { runId: 'r-1', iid: 7, project: 'erp', title: 'T', url: 'u', createdAt: 1000, status: 'running' as const, pid: process.pid,
    phases: [{ phase: 'ticket' as const, lap: 0, status: 'running' as const, startedAt: 1000 }] };
  const live = runSummary(j, dir);
  assert.equal(live.handoffs, 1);
  assert.equal(live.tokens, 10);
  assert.equal(runSummary({ ...j, status: 'done' as const, stoppedAt: 3000 }, dir).handoffs, 0);
});

test('runSessions: rows that add up to more than the SDK total are not reconciled, and the remainder is not called exact', () => {
  const over = { ...HANDOFF, tokens: { input: 4, output: 900, cacheRead: 9000, cacheWrite: 2500 } };          // with ORCH: 1,080 out, 12,100 cache read
  const sdk = { 'claude-fable-5-1': MODEL_USAGE['claude-fable-5-1'], 'claude-sonnet-5-5': MODEL_USAGE['claude-sonnet-5-5'] };   // 580 out, 5,100 cache read
  const s = runSessions([rec(0, { modelUsage: sdk, costUsd: 0.6, orchestrator: ORCH, handoffs: [over] })] as never);
  const other = s.rows.find((r) => r.kind === 'other')!;
  assert.deepEqual(other.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(other.exact, false, 'a remainder floored at zero is not a measured zero');
  assert.deepEqual(s.chains, [{ lap: 0, attempts: 1, reconciled: false,
    sdkTotal: { input: 8, output: 580, cacheRead: 5100, cacheWrite: 5900 }, rowsTotal: { input: 8, output: 1080, cacheRead: 12100, cacheWrite: 5900 } }]);

  const good = runSessions([rec(0, { modelUsage: MODEL_USAGE, costUsd: 0.601, orchestrator: ORCH, handoffs: [HANDOFF] })] as never);
  const total = { input: 1008, output: 600, cacheRead: 5100, cacheWrite: 5900 };
  assert.deepEqual(good.chains, [{ lap: 0, attempts: 1, reconciled: true, sdkTotal: total, rowsTotal: total }]);
  assert.equal(good.rows.find((r) => r.kind === 'other')!.exact, true);
  assert.deepEqual(runSessions([rec(0, { status: 'infra', orchestrator: ORCH, handoffs: [HANDOFF] })] as never).chains, [], 'no result frame: no SDK total to hold the rows to');
});

test('runSessions: a resumed chain has one SDK total, on its last attempt, covering every attempt in it', () => {
  const o = { turns: 1, tokens: { input: 1, output: 10, cacheRead: 100, cacheWrite: 1000 }, exact: true, model: 'claude-fable-5-1' };
  const chain = { 'claude-fable-5-1': { inputTokens: 2, outputTokens: 25, cacheReadInputTokens: 200, cacheCreationInputTokens: 2000, costUSD: 0.8 } };
  const s = runSessions([rec(0, { status: 'infra', orchestrator: o, handoffs: [] }), rec(1, { resumed: true, modelUsage: chain, costUsd: 0.8, orchestrator: o, handoffs: [] })] as never);
  const total = { input: 2, output: 25, cacheRead: 200, cacheWrite: 2000 };
  assert.deepEqual(s.chains, [{ lap: 1, attempts: 2, reconciled: true, sdkTotal: total, rowsTotal: total }]);
});
