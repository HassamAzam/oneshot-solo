/**
 * The orchestrator session: one Agent SDK `query()` per attempt whose main
 * thread is `solo-orchestrator`. It holds one tool for the work — the agent
 * dispatch, allowlisted to the roster — and hands each stage to an agent that
 * reads its inputs from disk and writes its outputs there. Conductor code runs
 * around every handoff (handoffs.ts, through hooks.ts), and the run's
 * TicketResult is assembled by code from the files the agents wrote
 * (result.ts); the orchestrator itself only says whether it finished.
 *
 * Lifted from oneshot's `runPhase` (src/conductor/phase.ts at 49899db) and
 * trimmed to one phase. What stays is the machinery that keeps an unattended
 * session honest: the hard deadline, the idle-stream watchdog, the
 * force-settle after any abort, the first-result-frame-settles rule, the
 * rate-limit short-circuit that parks for quota, and the `[ACTION REQUIRED]`
 * check on the CLI's stderr. What each frame means is a pure fold
 * (foldFrame), so those rules are unit-tested on real frame shapes. Every SDK frame is teed to
 * state/runs/<iid>/transcripts/ticket-lap<n>.jsonl with a timestamp.
 *
 * Structured output is enforced by the SDK (`outputFormat: json_schema`), not
 * requested in a prompt: the session physically cannot end with prose where
 * the conductor expects the orchestrator's outcome.
 *
 * This module records nothing in run.json — run.ts calls recordPhase with what
 * this returns.
 */
import { query, type McpStdioServerConfig, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BASE_ENV, DRY_RUN, ROOT, artifactDir, artifactFiles, envOr, gitlabRepo, projectConfig, projectSessionEnv, repoIdentity,
  runDir, sessionCaps, sessionModel, claudeExecutable } from '../lib/config.js';
import { phaseEnv } from '../lib/ids.js';
import { transcriptPath } from '../lib/journal.js';
import { looksLikeUsageLimit, parkForQuota } from '../lib/quota.js';
import { accountActionRequired } from '../lib/accountgate.js';
import { resolveToken } from '../lib/token.js';
import { log } from '../lib/log.js';
import type { Ticket } from '../lib/ticket.js';
import {
  DENIED_TOOLS, ORCHESTRATOR_SCHEMA, SERVER_DENIED_TOOLS_REGEX, parseOrchestratorResult,
  type OrchestratorResult, type TicketResult,
} from './types.js';
import { hooksFor } from './hooks.js';
import { gitFacts, handoffHooks, readLedger, runDigest, type HandoffHooks } from './handoffs.js';
import { evalLines, gradeGit, gradeHandoff } from './evals.js';
import { appendRound } from '../lib/evalsrecord.js';
import { agentFacts, firstMessage, orchestratorPrompt, stageAgents, type PromptContext } from './prompt.js';
import { assembleResult } from './result.js';
import { ORCHESTRATOR, orchestratorTools, roster } from './roster.js';

export interface SessionInput {
  iid: number; runId: string; lap: number; ticket: Ticket; worktree: string; branch: string; port: number;
  /** The previous attempt's session id: this attempt continues that conversation. */
  resume?: string;
  /** The project's numeric id, when the conductor could ask GitLab for it (resolvedProjectId). */
  projectId?: number;
  previousAttempt: boolean;
  /** The digest of the ledger as it stood when this attempt started: what the first message carries. */
  digest?: string;
  /**
   * External cancellation, kept from runPhase. An abort through it is the
   * conductor withdrawing the session, which reports `aborted` — never a
   * timeout, never a verdict about the work.
   */
  signal?: AbortSignal;
}

export interface SessionOutput {
  status: 'ok' | 'failed' | 'infra' | 'parked' | 'aborted';
  /** Assembled by code from the agents' files once the orchestrator has given its outcome. */
  result: TicketResult | null; resultSubtype?: string; error?: string;
  /** The orchestrator's own structured output: only whether the run finished. */
  orchestrator: OrchestratorResult | null;
  /** What assembling the result could not read; each entry is a finding in the hand-off note. */
  resultProblems: string[];
  /** The API refused the session (classifyApiError): the attempt stopped at that frame and is never retried. */
  apiError?: { scope: 'machine' | 'ticket'; message: string };
  turns: number; sessionId?: string; durationMs?: number; apiDurationMs?: number; costUsd?: number; modelUsage?: Record<string, unknown>;
  sawActivity: number; stderrTail: string;
}

/** What runSession hands queryOptions: the session env, the abort/stderr plumbing and the conductor's handoff callbacks. */
export interface SessionIO {
  env: Record<string, string>;
  abortController: AbortController;
  stderr: (data: string) => void;
  handoffs?: HandoffHooks;
}

/** The error text of a session that settled `success` without the structured output its schema asked for. */
export const NO_STRUCTURED_OUTPUT = 'session produced no structured output despite a schema';

/** The error text of a session the caller's signal withdrew. */
export const CANCELLED_BY_CONDUCTOR = 'cancelled by the conductor';

/** A session killed by a signal — never a verdict about the work. */
const SIGNAL_DEATH_RE = /terminated by signal|SIGKILL|SIGTERM|SIGSEGV/i;

/**
 * How often a long session says it is still alive. A session is otherwise
 * silent for up to its whole timeout, which leaves no way to tell "working"
 * from "wedged" without reading the raw transcript.
 */
const PROGRESS_EVERY_MS = 60_000;

/**
 * After ANY abort, how long the stream gets to unwind before the session is
 * force-settled. A wedged CLI ignores ac.abort() — a hung MCP call, a child
 * that never returns — and the consume loop then never advances (observed
 * live: a session sat wedged 4h past its own timeout). The abandoned
 * subprocess is reaped separately; the invariant is that the conductor always
 * gets its session back.
 */
const FORCE_SETTLE_MS = 30_000;

/**
 * No stream frame for this long means the session is stalled, not slow.
 *
 * Observed live: a stream went silent mid-response — one ESTABLISHED socket,
 * 0% CPU, the API answering fresh requests in 0.1s — and the session waited out
 * its whole wall clock for a reply that was never coming. The only legitimate
 * frameless stretch is a single tool call in flight, and the CLI caps a Bash
 * call at 10 minutes, so 15 is past any real one. ONESHOT_IDLE_MIN overrides
 * it; 0 disables the check.
 */
const IDLE_STALL_MS = Math.max(0, sessionCaps().idleMin) * 60_000;
const IDLE_CHECK_MS = 30_000;

/**
 * The CLI's stderr is kept so an account-action exit can be recognised after
 * the fact. Bounded at BOTH ends: the notice is printed first, so the head is
 * where it normally lands, but startup chatter can run to tens of kilobytes
 * and push it out of a tail-only buffer.
 */
const STDERR_KEEP = 8_000;

/**
 * The session's environment: the BASE_ENV allowlist, the project as the
 * conductor resolved it, and the identity every guard hook reads.
 * ONESHOT_PHASE is the constant 'ticket' — hooks/_common.cjs exits 0 without
 * it, so leaving it out silently disables every guard. No GitLab token: that
 * reaches only the MCP server (sessionMcpServers).
 *
 * ONESHOT_PROJECT_PATH and ONESHOT_PROJECT_ID are what mr-gate holds every
 * GitLab write to. Not ONESHOT_PROJECT: that is a retired selector app.cjs
 * still judges against the project's NAME, so a path there would make every
 * in-session `app.cjs ensure` refuse. The id stays the '' projectSessionEnv
 * gives it when GitLab could not be asked, so a stale one in .env cannot
 * stand in for it.
 */
export function sessionEnv(input: SessionInput): Record<string, string> {
  return {
    ...BASE_ENV,
    ...projectSessionEnv(),
    ...phaseEnv(
      { runId: input.runId, ticket: input.iid, phase: 'ticket', lap: input.lap },
      { worktree: input.worktree, writeScopes: [input.worktree, artifactDir(input.iid)], port: input.port, branch: input.branch },
    ),
    ONESHOT_ARTIFACTS: artifactDir(input.iid),
    // ONESHOT_TICKET under the name harness.cjs and app.cjs read: without it
    // their run files land in state/runs/adhoc instead of this run's directory.
    ONESHOT_IID: String(input.iid),
    ONESHOT_TICKET_LABELS: input.ticket.labels.join(','),
    // handoff-guard denies a dispatch to any agent not named here.
    ONESHOT_ROSTER: roster(projectConfig().agents).join(','),
    ...(repoIdentity().repo ? { ONESHOT_PROJECT_PATH: repoIdentity().repo!.project } : {}),
    ...(input.projectId ? { ONESHOT_PROJECT_ID: String(input.projectId) } : {}),
    // Playwright lives in THIS repo's node_modules; the worktree's resolves
    // into the seed, which does not carry it. NODE_PATH is Node's fallback.
    NODE_PATH: join(ROOT, 'node_modules'),
    // git-guard denies every push under a dry run, but only if it is told.
    ...(DRY_RUN ? { ONESHOT_DRY_RUN: '1' } : {}),
    ...(envOr('ONESHOT_TEST_LOGIN') ? { ONESHOT_TEST_LOGIN: envOr('ONESHOT_TEST_LOGIN') } : {}),
    ...(envOr('ONESHOT_GIT_AUTHOR_NAME') ? { GIT_AUTHOR_NAME: envOr('ONESHOT_GIT_AUTHOR_NAME'), GIT_COMMITTER_NAME: envOr('ONESHOT_GIT_AUTHOR_NAME') } : {}),
    ...(envOr('ONESHOT_GIT_AUTHOR_EMAIL') ? { GIT_AUTHOR_EMAIL: envOr('ONESHOT_GIT_AUTHOR_EMAIL'), GIT_COMMITTER_EMAIL: envOr('ONESHOT_GIT_AUTHOR_EMAIL') } : {}),
  };
}

/**
 * The GitLab MCP server, started from THIS repo's node_modules through
 * scripts/mcp-gitlab.cjs, which runs it with $ONESHOT_ARTIFACTS as its cwd so
 * upload_markdown can take `screens/01-before.png`.
 *
 * Never `npx`: npx re-resolves against the registry on every spawn, and npm
 * traffic is blocked while the VPN GitLab needs is up — the server never
 * started and the session burned its whole timeout at zero turns.
 *
 * The key is `gitlab` because DENIED_TOOLS and hooks/mr-gate.cjs match
 * `mcp__gitlab__*`. BASE_ENV first, and it is load-bearing: this env REPLACES
 * the subprocess environment, and without PATH and HOME the server died at
 * spawn while the SDK still reported it `connected`. GITLAB_TOOLS adds the two
 * MR write tools the default toolset leaves out. No token, no server: one that
 * cannot authenticate would only exit at spawn.
 *
 * The server's own limits, so it does not depend on the SDK's disallowedTools
 * alone: `modify` blocks every delete and teardown tool (create/update MR, the
 * MR note and upload_markdown stay), SERVER_DENIED_TOOLS_REGEX takes the rest
 * of DENIED_TOOLS, and the project allowlist with strict scope holds every
 * call to this project — the token itself reaches every project the operator
 * can. The allowlist is the numeric id ALONE, and only when the conductor
 * resolved one: 2.2.4's getEffectiveProjectId defaults a call that omits
 * project_id only from a one-entry list, and with two entries (id and path)
 * every such call failed "Multiple projects allowed". Never the path: an
 * unresolved id leaves the server unscoped and mr-gate, which knows the path,
 * holds the writes.
 */
export function sessionMcpServers(iid: number, projectId?: number): Record<string, McpStdioServerConfig> {
  const token = resolveToken().token;
  if (!token) return {};
  return {
    gitlab: {
      type: 'stdio',
      command: process.execPath,
      args: [join(ROOT, 'scripts', 'mcp-gitlab.cjs')],
      env: {
        ...BASE_ENV,
        ONESHOT_ARTIFACTS: artifactDir(iid),
        GITLAB_PERSONAL_ACCESS_TOKEN: token,
        // Already `<origin>/api/v4` (repourl.cjs), so the server and the
        // conductor's own calls can only ever reach the same instance.
        GITLAB_API_URL: gitlabRepo().apiUrl,
        GITLAB_TOOLS: 'create_merge_request_note,upload_markdown',
        GITLAB_PERMISSION_MODE: 'modify',
        GITLAB_DENIED_TOOLS_REGEX: SERVER_DENIED_TOOLS_REGEX,
        ...(projectId ? { GITLAB_PROJECT_ID: String(projectId), GITLAB_ALLOWED_PROJECT_IDS: String(projectId) } : {}),
        ENABLE_STRICT_PROJECT_SCOPE: 'true',
      },
    },
  };
}

function promptContext(input: SessionInput): PromptContext {
  return {
    iid: input.iid, branch: input.branch, worktree: input.worktree, artifactsDir: artifactDir(input.iid),
    port: input.port, labels: input.ticket.labels, attempt: input.lap, previousAttempt: input.previousAttempt,
  };
}

/** The `query()` options for one attempt. Exported so doctor's probe spawns exactly what a run spawns. */
export function queryOptions(input: SessionInput, io: SessionIO): Options {
  const c = promptContext(input);
  return {
    // The main thread runs as the orchestrator agent. Its `tools` are the whole
    // boundary: it cannot read, write, run a shell or reach GitLab, because it
    // does not have those tools — the agents it dispatches keep their own.
    // StructuredOutput is named there because a restricted main thread cannot
    // emit the schema's output without it.
    agent: ORCHESTRATOR,
    agents: {
      [ORCHESTRATOR]: {
        description: 'Runs one ticket by handing each stage to its agent and passing paths and reports between them.',
        prompt: orchestratorPrompt(c),
        tools: orchestratorTools(projectConfig().agents),
        model: sessionModel(),
        // It routes by rule; the thinking is the agents'.
        effort: 'low',
      },
      ...stageAgents(c),
    },
    model: sessionModel(),
    maxTurns: sessionCaps().maxTurns,
    cwd: input.worktree,
    // No systemPrompt: with `agent` set, the agent's prompt is the whole system
    // prompt and the claude_code preset is not added — the orchestrator starts
    // from a few thousand tokens instead of tens of thousands.
    // 'project' ONLY: CLAUDE.md and the composed .claude in the worktree. 'user'
    // drags in the operator's personal config, and a `npx ccusage` statusLine
    // there once wedged every session before its first turn.
    settingSources: ['project'],
    // No plugin: a loaded superpowers plugin injects its intro into the
    // orchestrator on every turn. The agents that need one of its skills get it
    // preloaded through their own definition instead.
    plugins: [],
    skills: [],
    // Without it a logged-in CLI loads the operator's claude.ai connectors into
    // every session; only the GitLab server below belongs here.
    strictMcpConfig: true,
    hooks: hooksFor(io.env, { handoffs: io.handoffs }) as Options['hooks'],
    mcpServers: sessionMcpServers(input.iid, input.projectId),
    disallowedTools: DENIED_TOOLS,
    permissionMode: 'bypassPermissions',
    // Required alongside bypassPermissions. The hook layer, not the permission
    // prompt, is the gate here.
    allowDangerouslySkipPermissions: true,
    outputFormat: { type: 'json_schema', schema: ORCHESTRATOR_SCHEMA },
    env: io.env,
    abortController: io.abortController,
    stderr: io.stderr,
    ...(input.resume ? { resume: input.resume } : {}),
    ...(claudeExecutable() ? { pathToClaudeCodeExecutable: claudeExecutable() as string } : {}),
  };
}

/**
 * How an attempt ended, from what was observed. 'infra' is the machinery, not
 * the work — it is re-attempted; 'failed' is a session that ran and came back
 * without a result worth acting on.
 *
 * A signal death and a session that emitted nothing are both infra: an exit
 * code proves nothing (the SDK reports "exited with code 1" on sessions that
 * succeeded), and a session that never reached `system:init` holds no opinion
 * about the ticket. The `[ACTION REQUIRED]` gate is read only off a session
 * that did not succeed — a finished session is not blocked on anything,
 * whatever its stderr said on the way.
 */
export function classifySessionEnd(x: {
  subtype?: string; error?: string; sawActivity: number; stalled: boolean; timedOut: boolean; cancelled: boolean;
  signal?: string; stderrTail: string;
}): SessionOutput['status'] {
  if (x.cancelled) return 'aborted';
  if (x.stalled || x.timedOut) return 'infra';
  if (!x.subtype && (!!x.signal || SIGNAL_DEATH_RE.test(x.error ?? '') || x.sawActivity === 0)) return 'infra';
  if (x.subtype === 'success') return 'ok';
  if (accountActionRequired(x.stderrTail)) return 'infra';
  return 'failed';
}

/** What the consume loop folds every SDK frame into. */
export interface FrameFold {
  out: SessionOutput;
  /** The first result frame settles the attempt; any later one is ignored. */
  settled: boolean;
  /**
   * The orchestrator's own turns so far — distinct main-thread message ids;
   * `num_turns` arrives only in the result frame. The CLI splits one message
   * into a frame per content block, and an agent's frames are its own turns.
   */
  turns: number;
  /** Main-thread message ids already counted. */
  seenMessages: Set<string>;
  /** Handoffs in flight, task id → agent, from `task_started` until their `task_notification`. */
  handoffsRunning: Map<string, string>;
  /** One entry per handoff that has ended, in the order they ended. */
  ended: Array<{ agent: string; status: string; durationMs: number; toolUses: number }>;
  /**
   * Text that may name a subscription limit: the CLI's error-tagged frames and
   * a result frame's `errors[]` (runSession adds a thrown error). Never model
   * prose — a session on an HR app writes "resets at 12 am" about leave
   * balances, and one such sentence would abort it and park the conductor.
   */
  limitSignals: string[];
  /** The CLI reported the subscription cap mid-stream: stop pulling and park. */
  rateLimited: boolean;
  /** The API refused a request in a way no retry fixes: stop pulling (classifyApiError). */
  apiError?: { scope: 'machine' | 'ticket'; message: string };
}

export type ApiErrorScope = 'machine' | 'ticket' | 'retryable';

/** SDK error tags that name the account or the machine, not the request. */
const MACHINE_TAGS = new Set([
  'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required',
  'billing_error', 'model_not_found', 'cloud_credential_error',
]);
const MACHINE_TYPES = new Set(['authentication_error', 'permission_error', 'billing_error']);
const RETRYABLE_TYPES = new Set(['rate_limit_error', 'api_error', 'overloaded_error']);
const RETRYABLE_STATUS = new Set([429, 500, 529]);
/** The CLI is too old for the model — the 11-24 case, whose tag was only `unknown`. */
const VERSION_TEXT_RE = /claude code \S+ does not support|version \S+ or newer is required|claude[_ ]code[_ ]version/i;
const API_ERROR_RE = /^API Error: (\d{3})\b/;

/**
 * What an API error the CLI surfaced as an assistant frame means, or null when
 * the text is not one. The CLI writes a refused request as a synthetic
 * assistant message — `API Error: <status> <the API's JSON>` — and tags the
 * frame, often only `unknown` (as on 11-24, `claude_code_version_too_old`). So
 * the tag alone decides nothing: the JSON is read for its type and error code.
 *
 * - `machine`: the account or this machine's CLI. Every ticket would hit it.
 * - `ticket`: a 400 invalid request that is none of those — this session's.
 * - `retryable`: rate limits, overload, 500s, anything unreadable — the CLI and
 *   the quota park already deal with these.
 *
 * A refused request is not retried by the SDK: the structured-output Stop hook
 * re-prompts after it, which fails the same way, until the turn cap. That is
 * why the caller stops at the first such frame.
 */
export function classifyApiError(tag: string, text: string): { scope: ApiErrorScope; message: string } | null {
  const m = API_ERROR_RE.exec(text.trim());
  if (!m) return null;
  const status = Number(m[1]);
  let type = '';
  let code = '';
  let message = '';
  try {
    const body = JSON.parse(text.trim().slice(m[0].length).trim()) as { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } } };
    type = typeof body.error?.type === 'string' ? body.error.type : '';
    message = typeof body.error?.message === 'string' ? body.error.message : '';
    code = typeof body.error?.details?.error_code === 'string' ? body.error.details.error_code : '';
  } catch { /* not JSON: judged by status and text alone */ }
  const said = message || text.trim().slice(0, 200);
  if (MACHINE_TAGS.has(tag) || code === 'claude_code_version_too_old' || VERSION_TEXT_RE.test(text) || MACHINE_TYPES.has(type)) {
    return { scope: 'machine', message: said };
  }
  if (RETRYABLE_STATUS.has(status) || RETRYABLE_TYPES.has(type)) return { scope: 'retryable', message: said };
  if (status === 400 && type === 'invalid_request_error') return { scope: 'ticket', message: said };
  return { scope: 'retryable', message: said };
}

export function newFrameFold(): FrameFold {
  return {
    out: { status: 'failed', result: null, orchestrator: null, resultProblems: [], turns: 0, sawActivity: 0, stderrTail: '' },
    settled: false, turns: 0, seenMessages: new Set(), handoffsRunning: new Map(), ended: [], limitSignals: [], rateLimited: false,
  };
}

/**
 * Fold one SDK frame into the attempt. Returns 'stop' when the frame is the
 * subscription cap and the session must be withdrawn.
 *
 * The session id is recorded from the FIRST frame that carries one — every
 * SDKMessage does — and not only from the result frame: an attempt that ends
 * without one (stalled, timed out, Ctrl-C, parked for quota) is exactly the
 * attempt whose conversation the retry and the next boot resume. The result
 * frame's id is still the one that stands when there is a result frame.
 */
export function foldFrame(f: FrameFold, msg: SDKMessage, iid = 0): 'continue' | 'stop' {
  f.out.sawActivity += 1;
  const sid = (msg as { session_id?: unknown }).session_id;
  if (!f.out.sessionId && typeof sid === 'string' && sid) f.out.sessionId = sid;

  if (msg.type === 'assistant') {
    const agentId = (msg as { agent_id?: unknown }).agent_id;
    if (!msg.parent_tool_use_id && !agentId) {
      const id = (msg.message as { id?: unknown } | undefined)?.id;
      if (typeof id !== 'string' || !id) f.turns += 1;
      else if (!f.seenMessages.has(id)) { f.seenMessages.add(id); f.turns += 1; }
    }
    // A subscription cap arrives as synthetic assistant frames the CLI tags
    // `error: "rate_limit"` ("You've hit your limit · resets 4:30pm"). Read as
    // ordinary turns they burn the whole maxTurns cap before settling as
    // error_max_turns, hiding the real cause. Only a tagged frame is read: an
    // untagged one is the model talking. Another tag (`unknown`, say) parks
    // only when its text reads as a limit — `max_output_tokens` or
    // `overloaded` is the CLI recovering, not the account.
    const errTag = typeof msg.error === 'string' ? msg.error : '';
    const synthetic = (msg.message as { model?: unknown } | undefined)?.model === '<synthetic>';
    if ((errTag || synthetic) && !f.settled) {
      const content = (msg.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
      const texts = content.map((c) => c.text ?? '').join(' ');
      if (errTag === 'rate_limit' || (errTag && looksLikeUsageLimit(texts))) {
        f.limitSignals.push(errTag, texts);
        f.rateLimited = true;
        f.out.error = `rate_limit: ${texts.slice(0, 200) || errTag}`;
        return 'stop';
      }
      // A refused request: stop before the Stop hook re-prompts into the same
      // refusal. A machine error is the account's, whoever's frame it is; a
      // ticket error stops the run only when it is the orchestrator's own — an
      // agent's is that agent's, and the orchestrator's retry rule deals with it.
      const api = classifyApiError(errTag, texts);
      const own = !msg.parent_tool_use_id && !(msg as { agent_id?: unknown }).agent_id;
      if (api && (api.scope === 'machine' || (api.scope === 'ticket' && own))) {
        f.apiError = { scope: api.scope, message: api.message };
        return 'stop';
      }
    }
    return 'continue';
  }

  if (msg.type === 'system' && msg.subtype === 'task_started') {
    // Only an agent is a handoff; a backgrounded shell is a task too.
    if (msg.task_type === 'local_agent') f.handoffsRunning.set(msg.task_id, msg.subagent_type ?? 'unknown');
    return 'continue';
  }

  if (msg.type === 'system' && msg.subtype === 'task_notification') {
    const agent = f.handoffsRunning.get(msg.task_id);
    if (agent !== undefined) {
      f.handoffsRunning.delete(msg.task_id);
      f.ended.push({ agent, status: msg.status, durationMs: msg.usage?.duration_ms ?? 0, toolUses: msg.usage?.tool_uses ?? 0 });
    }
    return 'continue';
  }

  if (msg.type === 'result') {
    // The FIRST result frame settles the session, and only the first.
    // Observed live: a 'success' frame carrying the real turns and usage,
    // then an 'error_during_execution' frame carrying zero of each. Read as
    // the outcome, the trailing frame failed a passing session and pushed
    // its text into limitSignals, where one limit-shaped string parks the
    // conductor on an account that was never limited.
    if (f.settled) {
      log.warn(`ticket #${iid}: extra result frame ignored`, { subtype: msg.subtype });
      return 'continue';
    }
    f.settled = true;
    f.out.turns = msg.num_turns;
    f.out.sessionId = msg.session_id;
    f.out.durationMs = msg.duration_ms;
    f.out.apiDurationMs = msg.duration_api_ms;
    f.out.costUsd = msg.total_cost_usd;
    f.out.modelUsage = msg.modelUsage;
    f.out.resultSubtype = msg.subtype;
    if (msg.subtype === 'success') {
      // A success without its structured output is a failed session, but its
      // prose is the model's, so it is not a quota signal.
      f.out.orchestrator = parseOrchestratorResult(msg.structured_output);
      if (!f.out.orchestrator) f.out.error = NO_STRUCTURED_OUTPUT;
    } else {
      f.out.error = `${msg.subtype}: ${(msg.errors ?? []).join('; ').slice(0, 300)}`;
      f.limitSignals.push(...(msg.errors ?? []));
    }
  }
  return 'continue';
}

/** The short-circuit parks on its own say-so; any other end parks only when what it collected reads as a limit. */
export function shouldPark(f: FrameFold): boolean {
  return f.rateLimited || looksLikeUsageLimit(f.limitSignals.join('\n'));
}

/** One attempt, on the installed CLI. */
export function runSession(input: SessionInput): Promise<SessionOutput> {
  return runSessionWith(query, input);
}

/**
 * One attempt, with the function that starts the session passed in. `start` is
 * required and comes first so that nothing can reach a real session by leaving
 * an argument out: a test hands in a scripted stream, and only runSession hands
 * in the SDK's own `query`.
 */
export async function runSessionWith(start: typeof query, input: SessionInput): Promise<SessionOutput> {
  const { iid, lap } = input;
  const caps = sessionCaps();
  const transcript = transcriptPath(iid, lap);
  mkdirSync(dirname(transcript), { recursive: true });
  const tee = (frame: Record<string, unknown>): void => {
    appendFileSync(transcript, `${JSON.stringify({ ts: Date.now(), ...frame })}\n`);
  };
  const env = sessionEnv(input);
  const c = promptContext(input);
  const ledgerPath = artifactFiles(artifactDir(iid), iid).ledger;
  // Every agent is told the ledger's path when it starts, and an agent pointed
  // at a file that is not there may refuse its task. So the file is there from
  // the first dispatch on — empty on a fresh run, and left as it is when an
  // earlier attempt or an earlier run already wrote to it.
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, '');
  } catch (err) {
    log.warn(`ticket #${iid}: could not create the handoff ledger`, { error: (err as Error)?.message ?? String(err) });
  }
  const handoffs = handoffHooks({
    facts: (agentType) => agentFacts(c, agentType),
    // Rendered when it is asked for: after a compaction the session needs the
    // handoffs it has made in this attempt, which no digest from before it holds.
    digest: () => runDigest({ artifactsDir: artifactDir(iid), iid, worktree: input.worktree, base: projectConfig().branches.base }),
    cfg: projectConfig().agents,
    git: gitFacts(input.worktree, projectConfig().branches.base),
    ledgerPath,
    tee,
    // The stage eval: graded here, recorded beside run.json, answered as `eval:` lines.
    grade: (entry, toolUseId) => {
      const base = projectConfig().branches.base;
      const round = gradeHandoff(entry, {
        iid, artifactsDir: artifactDir(iid), worktree: input.worktree, base, cfg: projectConfig().agents,
        git: gradeGit(input.worktree, base), ledger: () => readLedger(ledgerPath), toolUseId,
      });
      if (!round) return [];
      appendRound(runDir(iid), iid, round);
      return evalLines(round);
    },
  });

  // Two ways a session ends early, and they are not the same failure: the
  // timer is the session overrunning its own budget; the caller's signal is the
  // conductor withdrawing it.
  const ac = new AbortController();
  let timedOut = false;
  let stalled = false;
  let cancelled = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let forceSettle: (err: Error) => void = () => {};
  const hardDeadline = new Promise<never>((_, reject) => { forceSettle = reject; });
  hardDeadline.catch(() => { /* raced below; never unhandled */ });
  const armForce = (): void => {
    if (!forceTimer) {
      forceTimer = setTimeout(() => forceSettle(new Error('the session did not unwind within the abort grace window')), FORCE_SETTLE_MS);
    }
  };
  const killer = setTimeout(() => { timedOut = true; ac.abort(); armForce(); }, caps.timeoutMin * 60_000);
  let lastFrameAt = Date.now();
  const watchdog = IDLE_STALL_MS > 0
    ? setInterval(() => {
      if (stalled || timedOut || Date.now() - lastFrameAt < IDLE_STALL_MS) return;
      stalled = true;
      log.warn(`ticket #${iid}: no stream message for ${Math.round(IDLE_STALL_MS / 60_000)}m — aborting the stalled session`);
      ac.abort();
      armForce();
    }, IDLE_CHECK_MS)
    : undefined;
  const cancel = (): void => { cancelled = true; ac.abort(); armForce(); };
  if (input.signal) {
    if (input.signal.aborted) cancel();
    else input.signal.addEventListener('abort', cancel, { once: true });
  }

  const fold = newFrameFold();
  const { out, limitSignals } = fold;
  let stderrHead = '';
  let stderrTail = '';
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let thrown: string | undefined;
  let loggedHandoffs = 0;

  try {
    const q = start({
      prompt: firstMessage(c, input.digest ?? ''),
      options: queryOptions(input, {
        env,
        abortController: ac,
        handoffs,
        stderr: (text: string) => {
          try { tee({ type: 'cli-stderr', text }); } catch { /* best effort */ }
          if (stderrHead.length < STDERR_KEEP) stderrHead += text;
          stderrTail = (stderrTail + text).slice(-STDERR_KEEP);
        },
      }),
    });

    // Manual iteration, not `for await`, so each pull can be raced against the
    // hard deadline: a wedged CLI leaves `next()` pending forever.
    const iterator = q[Symbol.asyncIterator]();
    for (;;) {
      const nextFrame = iterator.next();
      nextFrame.catch(() => { /* swallowed if the deadline wins and the pull is abandoned */ });
      const step = await Promise.race([nextFrame, hardDeadline]);
      if (step.done === true) break;
      const msg = step.value;
      lastFrameAt = Date.now();
      try {
        tee(msg as unknown as Record<string, unknown>);
      } catch { /* the tee is best-effort; never fail a session over logging */ }

      const verdict = foldFrame(fold, msg, iid);
      for (; loggedHandoffs < fold.ended.length; loggedHandoffs += 1) {
        const h = fold.ended[loggedHandoffs]!;
        log.info(`ticket #${iid} handoff ${h.agent} ${h.status} time=${Math.round(h.durationMs / 1000)}s tool_uses=${h.toolUses}`);
      }
      if (verdict === 'stop') {
        ac.abort();
        armForce();
        break;
      }

      // Heartbeat. `turns` arrives only in the result frame, so the fold's
      // count of the orchestrator's own messages is the only turn number
      // available while it matters.
      if (Date.now() - lastProgressAt >= PROGRESS_EVERY_MS) {
        lastProgressAt = Date.now();
        const mins = Math.round((Date.now() - startedAt) / 60_000);
        log.info(`ticket #${iid} working turns=${fold.turns}/${caps.maxTurns} elapsed=${mins}m/${caps.timeoutMin}m messages=${out.sawActivity}`);
      }
    }
  } catch (err) {
    thrown = (err as Error).message ?? String(err);
  } finally {
    clearTimeout(killer);
    if (watchdog) clearInterval(watchdog);
    if (forceTimer) clearTimeout(forceTimer);
    input.signal?.removeEventListener('abort', cancel);
  }

  // Whatever ended the stream, a dispatch that never came back goes on record
  // now: the next session, and the checks on a finished run, read the ledger.
  handoffs.flush();

  // Why the attempt ended, read off the flags rather than off the catch alone:
  // an aborted stream may end quietly instead of throwing.
  const { settled } = fold;
  if (settled) {
    // The result frame already decided this attempt; a stream that would not
    // close afterwards is noise, not a verdict.
    if (thrown) log.warn(`ticket #${iid}: the stream failed after the result frame`, { error: thrown.slice(0, 200) });
  } else if (stalled) {
    // The model connection went quiet mid-session. Kept out of limitSignals:
    // it says nothing about the account.
    out.error = `stalled: no stream message for ${Math.round(IDLE_STALL_MS / 60_000)}m after `
      + `${out.sawActivity} message(s) — the model connection went silent mid-session, so it was `
      + 'aborted early rather than left to run out its wall clock';
  } else if (timedOut) {
    // Nothing at all means the spawn wedged; traffic means a session that was
    // working and simply never finished. Conflating them sends whoever reads
    // this at a healthy MCP server when the budget was too small.
    out.error = !out.sawActivity
      ? `timed out after ${caps.timeoutMin}m without a single message — the session never `
        + 'started. Almost always a wedged MCP server spawn: run `npm run deps:verify`.'
      : `timed out after ${caps.timeoutMin}m while still working (${out.sawActivity} stream `
        + 'messages, no final result). ONESHOT_TIMEOUT_MIN is too small for this ticket.';
    if (thrown) limitSignals.push(thrown);
  } else if (cancelled) {
    // Reports nothing about the account, so its text stays away from the
    // usage-limit detector.
    out.error = CANCELLED_BY_CONDUCTOR;
  } else if (thrown) {
    out.error = thrown;
    limitSignals.push(thrown);
  }

  if (out.orchestrator) {
    const assembled = assembleResult(artifactDir(iid), iid, out.orchestrator);
    out.result = assembled.result;
    out.resultProblems = assembled.problems;
  }

  out.stderrTail = stderrTail;
  if (fold.apiError) {
    // Decided by the frame, not by how the aborted stream wound down; and
    // never a quota park, whatever the text says.
    out.apiError = fold.apiError;
    out.error = `api_error (${fold.apiError.scope}): ${fold.apiError.message}`;
    out.status = fold.apiError.scope === 'machine' ? 'infra' : 'failed';
  } else if (shouldPark(fold)) {
    parkForQuota(limitSignals.join('\n'));
    out.status = 'parked';
  } else {
    // A settled session is judged by its result frame: a watchdog or a cancel
    // that fired while the stream was closing afterwards decides nothing. The
    // account gate is read off both ends of stderr (see STDERR_KEEP).
    out.status = classifySessionEnd({
      subtype: out.resultSubtype,
      error: out.error,
      sawActivity: out.sawActivity,
      stalled: stalled && !settled,
      timedOut: timedOut && !settled,
      cancelled: cancelled && !settled,
      stderrTail: stderrHead.length < STDERR_KEEP ? stderrTail : `${stderrHead}\n${stderrTail}`,
    });
  }

  log.phase(`ticket #${iid} lap${lap} ${out.status}`, {
    model: sessionModel(), turns: out.turns,
    ...(out.error ? { error: out.error.slice(0, 120) } : {}),
  });
  return out;
}
