import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handoffProbeVerdict, orchestratorProbeVerdict, skillHeadings } from './doctor.js';
import { renderEntry } from '../src/ticket/handoffs.js';

const HEADINGS = ['# Brainstorming', '## Visual Companion'];
const init = { type: 'system', subtype: 'init', claude_code_version: '2.1.296', model: 'claude-haiku-5-5', tools: ['Task', 'StructuredOutput'], mcp_servers: [{ name: 'gitlab', status: 'connected' }] };
const dispatch = (id: string, type: string, name = 'Agent') => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input: { subagent_type: type, description: 'd', prompt: 'p' } }] } });
const agentBash = (parent: string) => ({ type: 'assistant', parent_tool_use_id: parent, agent_id: 'a1', subagent_type: 'solo-probe', message: { id: 'm-a1', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'echo probe-ok' } }] } });
const back = (id: string, text: string, extra: Record<string, unknown> = {}, toolUses = 0) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], ...extra }] }, tool_use_result: extra.is_error ? undefined : { status: 'completed', totalToolUseCount: toolUses } });
const REPORT = '[Subagent hand-back] … The report follows:\n  probe-ok\n  # Brainstorming\n  ## Visual Companion\nagentId: a1';
const good = [init, dispatch('tu1', 'solo-probe'), agentBash('tu1'), back('tu1', REPORT, {}, 1),
  dispatch('tu2', 'general-purpose'), back('tu2', "Agent type 'general-purpose' not found. Available agents: solo-probe", { is_error: true }),
  { type: 'result', subtype: 'success', num_turns: 3, structured_output: { outcome: 'finished', reason: 'probe-ok' } }];
const verdict = (frames: unknown[]) => orchestratorProbeVerdict(frames, HEADINGS);
const swap = (at: number, frame: unknown) => verdict(good.map((f, i) => (i === at ? frame : f)));
const without = (at: number) => verdict(good.filter((_, i) => i !== at));

test('a healthy probe: one dispatch tool, one MCP server, a blocking dispatch that ran its own tool with the skill preloaded', () => {
  assert.deepEqual(verdict(good), { cliVersion: '2.1.296', mainTools: ['Task', 'StructuredOutput'], onlyDispatch: true, mcpServers: ['gitlab'],
    dispatched: true, blocking: true, ownTool: true, ownToolUses: 1, skillPreloaded: true, skillReply: REPORT, refusedOutsideRoster: true, structured: true });
});

test('each way the probe can be wrong is named', () => {
  const withInit = (i: Record<string, unknown>) => verdict([{ ...init, ...i }, ...good.slice(1)]);
  assert.equal(withInit({ tools: ['Task', 'StructuredOutput', 'Bash'] }).onlyDispatch, false);
  assert.equal(withInit({ tools: ['StructuredOutput'] }).onlyDispatch, false);
  assert.deepEqual(withInit({ mcp_servers: [{ name: 'gitlab' }, { name: 'claude.ai Google Sheets' }] }).mcpServers, ['gitlab', 'claude.ai Google Sheets']);
  const background = { ...back('tu1', 'Async agent launched successfully.'), tool_use_result: { status: 'async_launched' } };
  assert.equal(swap(3, background).blocking, false);
  assert.equal(swap(5, back('tu2', 'OK')).refusedOutsideRoster, false);
  assert.equal(swap(6, { type: 'result', subtype: 'success', num_turns: 3, result: 'prose' }).structured, false);
  assert.equal(verdict([]).dispatched, false);
});

test('the agent\'s own tool is observed, not read off its reply', () => {
  const noTool = verdict([init, dispatch('tu1', 'solo-probe'), back('tu1', REPORT, {}, 0)]);
  assert.equal(noTool.ownTool, false);
  assert.equal(noTool.ownToolUses, 0);
  const countOnly = verdict([init, dispatch('tu1', 'solo-probe'), back('tu1', 'no mention', {}, 2)]);
  assert.equal(countOnly.ownTool, true);
  assert.equal(countOnly.ownToolUses, 2);
  const frameOnly = verdict([init, dispatch('tu1', 'solo-probe'), agentBash('tu1'), back('tu1', 'no mention', {}, 0)]);
  assert.equal(frameOnly.ownTool, true);
  assert.equal(verdict([init, dispatch('tu1', 'solo-probe'), agentBash('other'), back('tu1', REPORT, {}, 0)]).ownTool, false);
});

test('the skill counts as preloaded only when both of its headings come back', () => {
  assert.equal(swap(3, back('tu1', 'probe-ok\n# Brainstorming\nSKILL-NO', {}, 1)).skillPreloaded, false);
  assert.equal(swap(3, back('tu1', 'probe-ok\nSKILL-NO\nSKILL-NO', {}, 1)).skillPreloaded, false);
  assert.equal(swap(3, back('tu1', 'probe-ok\n  brainstorming \nvisual COMPANION', {}, 1)).skillPreloaded, true);
  assert.equal(orchestratorProbeVerdict(good, []).skillPreloaded, false);
});

test('a dispatch under the tool name Task is recognised; one with no tool result is not dispatched', () => {
  assert.equal(swap(1, dispatch('tu1', 'solo-probe', 'Task')).dispatched, true);
  const unanswered = without(3);
  assert.equal(unanswered.dispatched, false);
  assert.equal(unanswered.ownTool, false);
  assert.equal(unanswered.skillPreloaded, false);
});

test('empty frames: no CLI version, no MCP servers', () => {
  const v = verdict([]);
  assert.equal(v.cliVersion, null);
  assert.deepEqual(v.mcpServers, []);
});

test('skillHeadings: the first and last heading after the frontmatter, outside code fences', () => {
  const file = [
    '---', 'name: brainstorming', '# not a heading: frontmatter', '---', '', '# Brainstorming', 'text',
    '## Middle', '```bash', '# a shell comment', '```', '### The Last One  ', 'tail', '```', '# fenced at the end', '```',
  ].join('\n');
  assert.deepEqual(skillHeadings(file), ['# Brainstorming', '### The Last One']);
  assert.deepEqual(skillHeadings('# Only\nbody'), ['# Only']);
  assert.deepEqual(skillHeadings('no headings here'), []);
});

// ------------------------------------------------- the callbacks around a handoff

const FACT = 'PROBE-FACT: 7f3a9c2e';
const AFTER = 'probe-after: 51d0b6aa';
const PROBE_REPORT = `${REPORT.replace('\nagentId: a1', '')}\n  ${FACT}\nagentId: a1`;
const probeEntry = (over: Record<string, unknown> = {}) => renderEntry({ n: 1, agent: 'solo-probe', description: 'probe', status: 'completed', startedAt: 1, endedAt: 2,
  brief: 'Run the shell command…', report: `probe-ok\n# Brainstorming\n## Visual Companion\n${FACT}`, facts: AFTER, ...over });
const MAIN = '/home/u/.claude/projects/p/s1.jsonl';
const AGENT = '/home/u/.claude/projects/p/s1/subagents/agent-a1.jsonl';
const TEED = [{ type: 'oneshot', subtype: 'session_transcript', path: MAIN }, { type: 'oneshot', subtype: 'agent_transcript', agent_id: 'a1', agent_type: 'solo-probe', path: AGENT }];
const withCallbacks = [init, dispatch('tu1', 'solo-probe'), agentBash('tu1'), back('tu1', PROBE_REPORT, {}, 1),
  dispatch('tu2', 'general-purpose'), back('tu2', "handoff-guard: 'general-purpose' is not on this run's roster.", { is_error: true }),
  { type: 'result', subtype: 'success', num_turns: 3, structured_output: { outcome: 'finished', reason: `probe-ok | # Brainstorming | ## Visual Companion | ${FACT}\n${AFTER}` } }];
const evidence = (over: Record<string, unknown> = {}) => ({ factMarker: FACT, afterMarker: AFTER, ledger: probeEntry(), teed: TEED, existing: [MAIN, AGENT], ...over });
const handoff = (frames: unknown[] = withCallbacks, over: Record<string, unknown> = {}) => handoffProbeVerdict(frames, evidence(over) as never);

test('a healthy probe: the agent repeats its facts, the orchestrator its after-facts, the ledger has the entry, the transcripts are named', () => {
  const v = handoff();
  assert.equal(v.factsReachedAgent, true);
  assert.equal(v.afterFactsReachedOrchestrator, true);
  assert.equal(v.ledgerWritten, true);
  assert.equal(v.transcriptsNamed, true);
  assert.match(v.ledgerFound, /1 entry: solo-probe, completed, \d+ characters of report/);
});

test('agent facts: the agent has to give the marker back; anything else is a failure with its reply kept', () => {
  const silent = handoff(withCallbacks.map((f, i) => (i === 3 ? back('tu1', REPORT.replace('agentId: a1', 'FACT-NO\nagentId: a1'), {}, 1) : f)));
  assert.equal(silent.factsReachedAgent, false);
  assert.match(silent.agentReply, /FACT-NO/);
  assert.equal(handoff(withCallbacks.filter((_, i) => i !== 3)).factsReachedAgent, false, 'no reply at all');
  const another = handoff(withCallbacks.map((f, i) => (i === 3 ? back('tu1', REPORT.replace('agentId: a1', 'PROBE-FACT: 00000000\nagentId: a1'), {}, 1) : f)));
  assert.equal(another.factsReachedAgent, false, 'a marker that is not this run\'s');
  const spaced = handoff(withCallbacks.map((f, i) => (i === 3 ? back('tu1', REPORT.replace('agentId: a1', 'probe-fact:   7F3A9C2E\nagentId: a1'), {}, 1) : f)));
  assert.equal(spaced.factsReachedAgent, true, 'letter case and spacing are the model\'s to vary');
});

test('after-facts: the orchestrator\'s final reason has to carry the marker that came with the report', () => {
  const result = (reason?: string) => ({ type: 'result', subtype: 'success', num_turns: 3, structured_output: { outcome: 'finished', ...(reason === undefined ? {} : { reason }) } });
  const swapResult = (frame: unknown) => handoff(withCallbacks.map((f, i) => (i === 6 ? frame : f)));
  assert.equal(swapResult(result('probe-ok\nAFTER-NO')).afterFactsReachedOrchestrator, false);
  assert.equal(swapResult(result()).afterFactsReachedOrchestrator, false);
  assert.equal(swapResult({ type: 'result', subtype: 'error_max_turns', num_turns: 8 }).afterFactsReachedOrchestrator, false);
  assert.equal(swapResult(result('probe-ok PROBE-AFTER: 51D0B6AA')).afterFactsReachedOrchestrator, true);
  assert.match(swapResult(result('probe-ok\nAFTER-NO')).reason, /AFTER-NO/);
});

test('the ledger: exactly one entry, for the probe agent, completed, with a report', () => {
  assert.equal(handoff(withCallbacks, { ledger: '' }).ledgerWritten, false);
  assert.match(handoff(withCallbacks, { ledger: '' }).ledgerFound, /no entry/);
  assert.equal(handoff(withCallbacks, { ledger: probeEntry({ report: '' }) }).ledgerWritten, false, 'an empty report: the response was not read');
  assert.equal(handoff(withCallbacks, { ledger: probeEntry({ status: 'unknown' }) }).ledgerWritten, false, 'a status the finished-run checks would not count');
  assert.equal(handoff(withCallbacks, { ledger: probeEntry({ status: 'interrupted', report: '' }) }).ledgerWritten, false);
  assert.equal(handoff(withCallbacks, { ledger: probeEntry({ agent: 'general-purpose' }) }).ledgerWritten, false, 'the refused dispatch must not be the one on record');
  assert.equal(handoff(withCallbacks, { ledger: probeEntry() + probeEntry({ n: 2, agent: 'general-purpose' }) }).ledgerWritten, false, 'a refused dispatch on record beside it');
});

test('the transcripts: both paths teed, and both files there', () => {
  assert.equal(handoff(withCallbacks, { teed: [TEED[1]] }).transcriptsNamed, false, 'no session transcript frame');
  assert.equal(handoff(withCallbacks, { teed: [TEED[0]] }).transcriptsNamed, false, 'no agent transcript frame');
  assert.equal(handoff(withCallbacks, { existing: [MAIN] }).transcriptsNamed, false, 'the agent\'s file is not on disk');
  assert.equal(handoff(withCallbacks, { existing: [] }).transcriptsNamed, false);
  assert.equal(handoff(withCallbacks, { teed: [] }).transcriptsNamed, false);
  assert.match(handoff(withCallbacks, { existing: [MAIN] }).transcriptsFound, /agent transcript .*agent-a1\.jsonl is not on disk/);
});
