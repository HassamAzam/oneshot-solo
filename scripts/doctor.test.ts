import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orchestratorProbeVerdict, skillHeadings } from './doctor.js';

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
