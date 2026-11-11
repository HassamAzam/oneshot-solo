#!/usr/bin/env node
'use strict';
/**
 * PreToolUse on the dispatch tool (Agent, or Task under its old name), main
 * thread only: the orchestrator's one way to do anything. Three things are
 * decided here, before a dispatch starts:
 *
 *   - Roster. Only the agents named in ONESHOT_ROSTER may be dispatched; an
 *     empty roster is a misconfigured session, not licence to dispatch anything.
 *   - Blocking. This CLI runs a dispatch in the background by default, which
 *     ends the orchestrator's turn early and settles the run on a premature
 *     result. Every allowed dispatch is rewritten to run_in_background: false.
 *   - No overrides. The input that goes out is rebuilt from the three fields a
 *     dispatch is made of — the agent, its description and its brief — so
 *     model, effort, name and anything a later CLI adds cannot ride along, and
 *     an agent runs as its own definition says. isolation is refused (and a
 *     falsy one dropped) because agents work in the leased worktree.
 *
 * Calls from inside an agent (agent_id set) and other tools are not judged.
 *
 * Unlike the other guards this one fails closed. Their fallthrough is allow,
 * which costs nothing; here it would let a dispatch through un-normalised and
 * background. A payload with no tool name, or an error while judging, denies
 * and tells the orchestrator to finish blocked so an operator sees it.
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.cjs'));

C.bailIfNotOneshot();

const DISPATCH_TOOLS = new Set(['Agent', 'Task']);
const KEPT_FIELDS = ['subagent_type', 'description', 'prompt'];

function readRoster() {
  return (process.env.ONESHOT_ROSTER || '').split(',').map((name) => name.trim()).filter(Boolean);
}

/** The dispatch as it is allowed to go out: the kept fields it carried, as a blocking call. */
function normalised(input) {
  const rewritten = {};
  for (const field of KEPT_FIELDS) if (input[field] !== undefined) rewritten[field] = input[field];
  rewritten.run_in_background = false;
  return rewritten;
}

try {
  const data = C.readInput();
  if (!data.tool_name) {
    C.event('denied_handoff', { why: 'no tool name' });
    C.deny(
      'handoff-guard: this hook call carried no tool name, so the dispatch cannot be checked. ' +
      'Finish with outcome "blocked" and this line as the reason — an operator has to look at the guard.',
    );
  }
  if (!data.agent_id && DISPATCH_TOOLS.has(data.tool_name)) {
    const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
    const roster = readRoster();
    if (roster.length === 0) {
      C.event('denied_handoff', { why: 'no roster' });
      C.deny(
        'handoff-guard: this session has no roster (ONESHOT_ROSTER is empty). ' +
        'Finish with outcome "blocked" and this line as the reason — an operator has to fix the configuration.',
      );
    }
    if (typeof input.subagent_type !== 'string' || !input.subagent_type) {
      C.event('denied_handoff', { why: 'no agent' });
      C.deny(`handoff-guard: this dispatch names no agent. Dispatch one of: ${roster.join(', ')}.`);
    }
    if (!roster.includes(input.subagent_type)) {
      C.event('denied_handoff', { why: 'not on roster', subagent_type: input.subagent_type });
      C.deny(`handoff-guard: '${input.subagent_type}' is not on this run's roster. Dispatch one of: ${roster.join(', ')}.`);
    }
    if (input.isolation) {
      C.event('denied_handoff', { why: 'isolation' });
      C.deny('handoff-guard: agents work in the leased worktree. Dispatch again without `isolation`.');
    }
    // A large rewrite does not fit the pipe in one write; exiting before it drains cuts it off.
    // Returning here also keeps control from reaching the final allow(), which exits at once.
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: normalised(input),
      },
    }), () => process.exit(0));
    return;
  }
} catch (err) {
  C.logFailure('handoff-guard', err);
  C.event('denied_handoff', { why: 'guard error' });
  C.deny(
    `handoff-guard: could not check this dispatch (${err && err.message}). ` +
    'Finish with outcome "blocked" and this line as the reason — an operator has to fix the guard.',
  );
}

C.allow();
