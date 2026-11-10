import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orchestratorProbeVerdict } from './doctor.js';

const init = { type: 'system', subtype: 'init', claude_code_version: '2.1.296', model: 'claude-haiku-5-5', tools: ['Task', 'StructuredOutput'], mcp_servers: [{ name: 'gitlab', status: 'connected' }] };
const dispatch = (id: string, type: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, description: 'd', prompt: 'p' } }] } });
const back = (id: string, text: string, extra: Record<string, unknown> = {}) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], ...extra }] }, tool_use_result: extra.is_error ? undefined : { status: 'completed' } });
const good = [init, dispatch('tu1', 'solo-probe'), back('tu1', '[Subagent hand-back] … The report follows:\n  probe-ok\n  SKILL-YES\nagentId: a1'),
  dispatch('tu2', 'general-purpose'), back('tu2', "Agent type 'general-purpose' not found. Available agents: solo-probe", { is_error: true }),
  { type: 'result', subtype: 'success', num_turns: 3, structured_output: { outcome: 'finished', reason: 'probe-ok SKILL-YES' } }];

test('a healthy probe: one dispatch tool, one MCP server, a blocking dispatch that ran its own tool with the skill preloaded', () => {
  assert.deepEqual(orchestratorProbeVerdict(good), { cliVersion: '2.1.296', mainTools: ['Task', 'StructuredOutput'], onlyDispatch: true, mcpServers: ['gitlab'],
    dispatched: true, blocking: true, ownTool: true, skillPreloaded: true, refusedOutsideRoster: true, structured: true });
});

test('each way the probe can be wrong is named', () => {
  const withInit = (i: Record<string, unknown>) => orchestratorProbeVerdict([{ ...init, ...i }, ...good.slice(1)]);
  assert.equal(withInit({ tools: ['Task', 'StructuredOutput', 'Bash'] }).onlyDispatch, false);
  assert.equal(withInit({ tools: ['StructuredOutput'] }).onlyDispatch, false);
  assert.deepEqual(withInit({ mcp_servers: [{ name: 'gitlab' }, { name: 'claude.ai Google Sheets' }] }).mcpServers, ['gitlab', 'claude.ai Google Sheets']);
  const swap = (at: number, frame: unknown) => orchestratorProbeVerdict(good.map((f, i) => (i === at ? frame : f)));
  assert.equal(swap(2, back('tu1', 'probe-ok\nSKILL-NO')).skillPreloaded, false);
  assert.equal(swap(2, back('tu1', 'SKILL-YES')).ownTool, false);
  const background = { ...back('tu1', 'Async agent launched successfully.'), tool_use_result: { status: 'async_launched' } };
  assert.equal(swap(2, background).blocking, false);
  assert.equal(swap(4, back('tu2', 'OK')).refusedOutsideRoster, false);
  assert.equal(swap(5, { type: 'result', subtype: 'success', num_turns: 3, result: 'prose' }).structured, false);
  assert.equal(orchestratorProbeVerdict([]).dispatched, false);
});
