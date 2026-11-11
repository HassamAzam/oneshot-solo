/**
 * Guardrail hooks for the ticket session, passed to the SDK in-process instead
 * of installed into ~/.claude/settings.json.
 *
 * In-process because `settingSources: ['user']` would drag in the operator's
 * whole personal config (a `statusLine: npx …` once hung every session before
 * its first turn), and because guards that travel with the repo protect a
 * fresh clone with no install step. Sessions load `settingSources: ['project']`
 * only; these hooks are the guard layer.
 *
 * The callbacks shell out to the SAME hooks/*.cjs files rather than
 * reimplementing the policy in TypeScript. One implementation, one test suite
 * (scripts/verify-hooks.sh), no chance of the two drifting apart — which for a
 * security guard is the failure that matters.
 *
 * Two sets are registered:
 *   - the seven CORE guards in hooks/, always, because the session holds Bash,
 *     the write tools and the MR tools for hours under bypassPermissions;
 *   - a project PACK, hooks/packs/<name>/, named by config/project.json
 *     `hookPack` and described by that directory's pack.json manifest.
 *
 * A guard child gets guardEnv(): PATH, HOME, CONTEXT_REPO and ONESHOT_* only,
 * less the two ONESHOT_ credentials — never the conductor's full environment,
 * which can hold the GitLab token and Anthropic credentials a guard has no use
 * for.
 *
 * Every guard fails OPEN — timeout, spawn error, non-JSON — because a broken
 * guard must never wedge a session. FAIL_CLOSED is the escape hatch for a guard
 * whose promise is the opposite, and it holds one: handoff-guard. It normalises
 * every dispatch to a foreground call on a named agent; a dispatch that left
 * un-normalised because the guard could not run would go to the background and
 * settle the run on a premature result, so a guard that cannot run must deny.
 * The asymmetry is the load-bearing part — a guard standing between a session
 * and an irreversible action denies when it cannot run, and that belongs in one
 * place rather than being rediscovered by whoever adds the next one.
 *
 * A deny only counts if the CLI is still waiting for it. The CLI runs its own
 * clock on every matcher, starts it before this process starts the guard, and
 * treats a hook it gave up on as one that did not block. So the dispatch
 * matcher's timeout is longer than the guard runner's kill: the runner gives up
 * first and its deny arrives while the CLI is still listening.
 *
 * The in-process callbacks that record and report around a dispatch
 * (HandoffHooks) are not guards and fail open: each is wrapped, logs and
 * answers `{}`. The one that notes a dispatch runs inside the dispatch guard's
 * own callback, after the guard has answered, so it only ever sees a dispatch
 * the guard let through.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, envOr, projectConfig } from '../lib/config.js';
import { log } from '../lib/log.js';
import type { HandoffHooks } from './handoffs.js';

type HookOutput = Record<string, unknown>;

const NODE = envOr('ONESHOT_NODE', process.execPath);

/**
 * The kill timeout for a guard that does not carry its own: every core guard.
 *
 * Deliberately short: a guard stands between the session and its next turn,
 * so every millisecond is paid on every tool call. A pack guard that needs
 * longer says so in its pack.json `timeoutMs` (py-lint's 60 s lives there,
 * beside the hook that needs it, so there is one table of timeouts and not two
 * that can drift).
 */
const HOOK_TIMEOUT_MS = 15_000;

/** Guards that must DENY rather than allow when they cannot run. */
const FAIL_CLOSED = new Set<string>(['handoff-guard.cjs']);

export function failsClosed(label: string): boolean {
  return FAIL_CLOSED.has(label);
}

/** The .cjs deny shape, mirrored exactly so a model reads one contract. */
function denyPayload(reason: string): HookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function guardFailure(label: string, why: string): HookOutput {
  log.warn(`guard ${label} did not run`, { why });
  if (!failsClosed(label)) return {};
  return denyPayload(
    `Denied: the ${label} guard could not run (${why}), and it fails closed. ` +
    'Report this in `blocked` — an operator has to fix the guard, and no retry of yours ' +
    'will change the answer.',
  );
}

/**
 * The two ONESHOT_ variables that are credentials: the conductor's GitLab token
 * and the managed test login the session signs in with. No guard reads either.
 */
const GUARD_WITHHELD = new Set(['ONESHOT_GITLAB_TOKEN', 'ONESHOT_TEST_LOGIN']);

/**
 * The environment a guard child runs with: PATH, HOME, CONTEXT_REPO and every
 * ONESHOT_* but the credentials in GUARD_WITHHELD — from the conductor's own
 * environment, overlaid by `env` (the session's identity, which wins). Nothing
 * else: no GitLab token in any spelling, no test login, no Anthropic key, no
 * CLAUDE_CODE_USE_*.
 */
export function guardEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) {
    if (v === undefined || GUARD_WITHHELD.has(k)) continue;
    if (k === 'PATH' || k === 'HOME' || k === 'CONTEXT_REPO' || k.startsWith('ONESHOT_')) out[k] = v;
  }
  return out;
}

/**
 * Run one .cjs guard at `absPath` with the hook payload on stdin. `label` names
 * it in logs and in FAIL_CLOSED.
 *
 * Fail-open by default, matching the .cjs contract; fail-closed for the labels
 * in FAIL_CLOSED. Either way the failure is logged loudly — a guard that is
 * silently not running is worse than one that is loudly broken.
 */
function runGuard(
  absPath: string, label: string, input: unknown, env: Record<string, string>,
  timeoutMs: number = HOOK_TIMEOUT_MS,
): Promise<HookOutput> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const done = (out: HookOutput) => { if (!settled) { settled = true; resolve(out); } };

    // A missing guard file surfaces as a spawn error, which used to be
    // indistinguishable from a guard that ran and allowed.
    if (!existsSync(absPath)) {
      return done(guardFailure(label, 'the script is missing'));
    }

    // spawn reports most failures on the child's `error` event, but some it
    // throws at once (an environment value it will not pass on, say). Thrown
    // inside this executor that would reject the callback, which is an answer
    // from nobody: it has to be the same failure as any other guard that could
    // not run, so that the fail-closed one still denies.
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(NODE, [absPath], {
        env: guardEnv(env),
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      return done(guardFailure(label, `it failed to spawn: ${err instanceof Error ? err.message : String(err)}`));
    }

    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      done(guardFailure(label, 'it timed out'));
    }, timeoutMs);

    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.on('error', (err) => {
      clearTimeout(killer);
      done(guardFailure(label, `it failed to spawn: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      // Already answered — a guard killed at its timeout closes afterwards, and that is not a second failure.
      if (settled) return;
      if (!stdout.trim()) {
        // The .cjs contract is exit-0-always, so a non-zero exit means the
        // process died before it reached its own allow().
        if (code !== 0) return done(guardFailure(label, `it exited ${code}`));
        return done({});                            // empty stdout = allow
      }
      try {
        done(JSON.parse(stdout) as HookOutput);
      } catch {
        done(guardFailure(label, 'it emitted non-JSON'));
      }
    });

    try {
      child.stdin?.write(JSON.stringify(input));
      child.stdin?.end();
    } catch { /* the close handler still resolves */ }
    return undefined;
  });
}

/** One entry of hooks/packs/<name>/pack.json. */
export interface PackHook { script: string; event: 'PreToolUse' | 'PostToolUse' | 'SessionStart' | 'SubagentStart'; matcher?: string; agent?: string; timeoutMs: number }

/** Read a pack's manifest. Throws when the pack has none: a named pack that cannot load is a config fault, not "no pack". */
export function packManifest(name: string): PackHook[] {
  const file = join(ROOT, 'hooks', 'packs', name, 'pack.json');
  if (!existsSync(file)) throw new Error(`hook pack '${name}' has no manifest at ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as PackHook[];
}

/** Tool-name matchers for the core guards. */
const WRITE_TOOLS = '^(Write|Edit|NotebookEdit)$';
const WRITE = '^Write$';
const BASH = '^Bash$';
/** Every GitLab write the session is allowed: mr-gate holds each to the run's project. */
const MR_TOOLS = '^mcp__gitlab__(create_merge_request|update_merge_request|create_merge_request_note|upload_markdown)$';
const DISPATCH = '^(Agent|Task)$';
const READ_OR_BASH = '^(Read|NotebookRead|Grep|Bash)$';

type Entry = { matcher?: string; hooks: unknown[]; timeout: number };
type Payload = Record<string, unknown>;
type HookArgs = [input: unknown, toolUseId?: string];

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * An in-process callback for one event: it notes the payload's transcript path,
 * runs `body`, and answers with `body`'s text as that event's additional
 * context, or `{}` when there is none. It never throws — a recorder that broke
 * a dispatch would be worse than one that went quiet.
 */
function inProcess(
  handoffs: HandoffHooks, event: string,
  body: (input: Payload, toolUseId: string) => string | void,
): (...args: HookArgs) => Promise<HookOutput> {
  return async (raw, toolUseId) => {
    try {
      const input = (raw ?? {}) as Payload;
      handoffs.noteTranscript(str(input.transcript_path) || undefined);
      const context = body(input, str(toolUseId));
      return context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : {};
    } catch (err) {
      log.warn(`${event} callback failed`, { why: err instanceof Error ? err.message : String(err) });
      return {};
    }
  };
}

const onMainThread = (input: Payload): boolean => !input.agent_id;

/** The dispatch's tool-use id: the callback's own argument, else the one the payload carries. */
const dispatchId = (input: Payload, toolUseId: string): string => toolUseId || str(input.tool_use_id);

const denies = (out: HookOutput): boolean =>
  (out.hookSpecificOutput as { permissionDecision?: unknown } | undefined)?.permissionDecision === 'deny';

/**
 * The dispatch guard and the recorder as ONE callback. The recorder notes a
 * dispatch only on the main thread and only once the guard has not denied it —
 * a refused dispatch never ran, and an entry for it would later read as a
 * handoff that was lost. What it notes is the input the guard rewrote, which
 * is what actually goes out. The CLI gets the guard's answer unchanged, and a
 * recorder that throws changes nothing about it.
 */
function guardedDispatch(
  guard: (input: unknown) => Promise<HookOutput>, handoffs: HandoffHooks,
): (...args: HookArgs) => Promise<HookOutput> {
  return async (raw, toolUseId) => {
    const verdict = await guard(raw);
    try {
      const input = (raw ?? {}) as Payload;
      handoffs.noteTranscript(str(input.transcript_path) || undefined);
      if (onMainThread(input) && !denies(verdict)) {
        const rewritten = (verdict.hookSpecificOutput as { updatedInput?: unknown } | undefined)?.updatedInput;
        handoffs.onDispatch(dispatchId(input, str(toolUseId)), (rewritten ?? input.tool_input ?? {}) as Payload);
      }
    } catch (err) {
      log.warn('PreToolUse callback failed', { why: err instanceof Error ? err.message : String(err) });
    }
    return verdict;
  };
}

/** The callbacks that record and report around a dispatch, keyed by event. */
function handoffEntries(handoffs: HandoffHooks): Record<string, Entry[]> {
  return {
    PostToolUse: [{
      matcher: DISPATCH, timeout: 15,
      hooks: [inProcess(handoffs, 'PostToolUse', (input, id) => (onMainThread(input) ? handoffs.onReport(dispatchId(input, id), input.tool_response) : ''))],
    }],
    // A dispatch whose tool call errors never reaches PostToolUse; without this it would be in no record at all.
    PostToolUseFailure: [{
      matcher: DISPATCH, timeout: 15,
      hooks: [inProcess(handoffs, 'PostToolUseFailure', (input, id) => (onMainThread(input) ? handoffs.onFailure(dispatchId(input, id), str(input.error)) : ''))],
    }],
    SubagentStart: [{
      timeout: 15,
      hooks: [inProcess(handoffs, 'SubagentStart', (input) => handoffs.onAgentStart(str(input.agent_type)))],
    }],
    SubagentStop: [{
      timeout: 15,
      hooks: [inProcess(handoffs, 'SubagentStop', (input) => {
        handoffs.onAgentStop(str(input.agent_id), str(input.agent_type), str(input.agent_transcript_path));
      })],
    }],
    SessionStart: [{
      timeout: 15,
      hooks: [inProcess(handoffs, 'SessionStart', (input) => handoffs.onSessionStart(str(input.source)))],
    }],
  };
}

/** The SDK's timeout, in seconds, for a matcher whose guard has the default kill timeout and fails open. */
const MATCHER_TIMEOUT_S = HOOK_TIMEOUT_MS / 1000;
/** The same with a margin over the kill timeout, for a guard whose answer must arrive: see the note on FAIL_CLOSED above. */
const MATCHER_TIMEOUT_WITH_MARGIN_S = MATCHER_TIMEOUT_S + 5;

export interface HooksOptions {
  /** Overrides config/project.json `hookPack`; `null` means core guards only. */
  pack?: string | null;
  /** Adds the in-process callbacks around a dispatch. */
  handoffs?: HandoffHooks;
  /** Where `hooks/` with the core guard scripts lives; this repo unless a test says otherwise. */
  guardRoot?: string;
  /** The core guards' kill timeout; the default unless a test needs a guard to time out quickly. */
  guardTimeoutMs?: number;
}

/**
 * Build the SDK `hooks` option for one session.
 *
 * `env` carries the identity the guards read (ONESHOT_PHASE=ticket,
 * ONESHOT_WRITE_SCOPES, ONESHOT_WORKTREE, ONESHOT_BRANCH, ONESHOT_TICKET_LABELS,
 * …).
 */
export function hooksFor(env: Record<string, string>, opts: HooksOptions = {}): Record<string, unknown[]> {
  const pack = opts.pack === undefined ? (projectConfig().hookPack ?? null) : opts.pack;
  const guardRoot = opts.guardRoot ?? ROOT;
  const core = (script: string) => async (input: unknown) => runGuard(join(guardRoot, 'hooks', script), script, input, env, opts.guardTimeoutMs);
  const { handoffs } = opts;
  const dispatchGuard = core('handoff-guard.cjs');
  const out: Record<string, Entry[]> = {
    PreToolUse: [
      // pause-check first and unmatched: the brake has to see every call.
      { hooks: [core('pause-check.cjs')], timeout: MATCHER_TIMEOUT_S },
      { matcher: WRITE_TOOLS, hooks: [core('write-scope.cjs')], timeout: MATCHER_TIMEOUT_S },
      { matcher: WRITE, hooks: [core('churn-guard.cjs')], timeout: MATCHER_TIMEOUT_S },
      { matcher: BASH, hooks: [core('git-guard.cjs')], timeout: MATCHER_TIMEOUT_WITH_MARGIN_S },
      { matcher: DISPATCH, hooks: [handoffs ? guardedDispatch(dispatchGuard, handoffs) : dispatchGuard], timeout: MATCHER_TIMEOUT_WITH_MARGIN_S },
      { matcher: MR_TOOLS, hooks: [core('mr-gate.cjs')], timeout: MATCHER_TIMEOUT_S },
      { matcher: READ_OR_BASH, hooks: [core('secret-guard.cjs')], timeout: MATCHER_TIMEOUT_S },
    ],
  };
  if (handoffs) {
    for (const [event, entries] of Object.entries(handoffEntries(handoffs))) (out[event] ??= []).push(...entries);
  }
  if (pack) {
    for (const h of packManifest(pack)) {
      const run = async (input: unknown) => runGuard(join(ROOT, 'hooks', 'packs', pack, h.script), h.script, input, env, h.timeoutMs);
      const fn = h.event === 'SubagentStart' && h.agent
        ? async (input: unknown) => ((input as Payload | null)?.agent_type === h.agent ? run(input) : {})
        : run;
      (out[h.event] ??= []).push({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [fn], timeout: Math.ceil(h.timeoutMs / 1000) });
    }
  }
  return out;
}
