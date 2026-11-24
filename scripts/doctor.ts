/**
 * `npm run doctor [-- --no-probe]` — everything that must be true before a real ticket runs.
 *
 * Checks are ordered cheapest-first and each is independent, so a failure
 * early does not hide the rest. Exit 1 on any FAIL; WARN never fails the run.
 *
 * The last section is the decisive one: a real short session, spawned from
 * the same queryOptions() a run uses with every model on Haiku, that must show
 * the main thread holding only the dispatch tool, GitLab as the only MCP
 * server, a blocking dispatch whose agent ran its own tool with a skill
 * preloaded, a dispatch outside the roster refused and a structured result.
 * The same session runs with a run's own callbacks around the dispatch, on a
 * scratch ledger, and must show what every routing rule hangs on: the facts
 * injected into an agent reaching it, the facts appended to its report
 * reaching the orchestrator, the ledger entry written from the dispatch tool's
 * real response, and the transcript paths the telemetry reads. Then one turn
 * on the configured orchestrator model. Both spend turns on the operator's
 * subscription; `--no-probe` skips them.
 */
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BASE_ENV, ROOT, SKILLS_ROOT, STATE, WORK_REPO, WT_ROOT, auditAuth, envOr, mergeMode, pathSources, projectConfig,
  repoIdentity, requiredLabels, runDir, seedCopies, seedFrom, seedLinks, sessionCaps, sessionModel, superpowersPath,
  type ProjectConfig,
} from '../src/lib/config.js';
import { ping, getBranch, listLabels } from '../src/lib/gitlab.js';
import {
  checkoutFindings, identityFindings, relaxRepoChecks, repoCheckOverrideNotice, type Finding,
} from '../src/lib/repocheck.js';
import { checkIdentity, claudeAccountEmail } from '../src/lib/identity.js';
import { envDrift } from '../src/lib/envdrift.js';
import { driveConfig } from '../src/lib/drivesync.js';
import { slackTokenSet, verifyAuth } from '../src/lib/slack.js';
import { resolveToken, setupHint } from '../src/lib/token.js';
import { packManifest } from '../src/ticket/hooks.js';
import { agentFileFault, ensureClaudeDir } from '../src/lib/claudedir.js';
import { ORCHESTRATOR, fileDefinedAgents } from '../src/ticket/roster.js';
import { handoffHooks, parseLedger, type GitFacts, type HandoffHooks } from '../src/ticket/handoffs.js';
import { queryOptions, sessionEnv, type SessionInput } from '../src/ticket/session.js';
import { parseOrchestratorResult } from '../src/ticket/types.js';
import { atLeast, probeGitlabMcp, sdkInfo } from './verify-deps.js';

let fails = 0;
let warns = 0;

const G = '\x1b[32m', Y = '\x1b[33m', R = '\x1b[31m', D = '\x1b[2m', X = '\x1b[0m';

function pass(label: string, detail = ''): void {
  console.log(`  ${G}PASS${X}  ${label}${detail ? ` ${D}${detail}${X}` : ''}`);
}
function warn(label: string, detail = ''): void {
  warns += 1;
  console.log(`  ${Y}WARN${X}  ${label}${detail ? ` ${D}${detail}${X}` : ''}`);
}
function fail(label: string, detail = ''): void {
  fails += 1;
  console.log(`  ${R}FAIL${X}  ${label}${detail ? ` ${D}${detail}${X}` : ''}`);
}
function section(name: string): void { console.log(`\n${name}`); }
function report(f: Finding): void {
  if (f.level === 'fail') fail(f.label, f.detail);
  else if (f.level === 'warn') warn(f.label, f.detail);
  else pass(f.label, f.detail);
}

/** What the orchestrator probe's frames prove about the installed CLI. */
export interface OrchestratorProbe {
  cliVersion: string | null; mainTools: string[]; onlyDispatch: boolean; mcpServers: string[];
  dispatched: boolean; blocking: boolean; ownTool: boolean; ownToolUses: number; skillPreloaded: boolean; skillReply: string;
  refusedOutsideRoster: boolean; structured: boolean;
}

/** The CLI names the dispatch tool `Task` in the init frame and `Agent` in tool calls. */
const DISPATCH_TOOLS = new Set(['Agent', 'Task']);
const PROBE_AGENT_NAME = 'solo-probe';
const OUTSIDE_ROSTER = 'general-purpose';

type Frame = Record<string, unknown>;
type Block = { type?: string; id?: string; name?: string; input?: { subagent_type?: string }; tool_use_id?: string; is_error?: boolean; content?: unknown };

function blocks(f: Frame): Block[] {
  const content = (f.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ text?: unknown }>).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
}

/** The main thread's dispatch to `agent` and the tool result it got back, if either exists. */
function dispatchTo(frames: Frame[], agent: string): { id?: string; result?: Block; frame?: Frame } | null {
  const use = frames
    .filter((f) => f.type === 'assistant' && !f.parent_tool_use_id)
    .flatMap(blocks)
    .find((b) => b.type === 'tool_use' && DISPATCH_TOOLS.has(b.name ?? '') && b.input?.subagent_type === agent);
  if (!use) return null;
  for (const f of frames) {
    if (f.type !== 'user' || f.parent_tool_use_id) continue;
    const result = blocks(f).find((b) => b.type === 'tool_result' && b.tool_use_id === use.id);
    if (result) return { id: use.id, result, frame: f };
  }
  return { id: use.id };
}

/** A heading's text without its `#` marks, for comparing what an agent recites with the file. */
function headingText(line: string): string {
  return line.trim().replace(/^#+/, '').trim().toLowerCase();
}

/**
 * The first and the last Markdown heading line of a skill file, after its
 * frontmatter and outside code fences (a `#` line in a shell block is not a
 * heading). One heading gives one entry; none gives an empty list.
 */
export function skillHeadings(markdown: string): string[] {
  const lines = markdown.split('\n');
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (close > 0) start = close + 1;
  }
  const headings: string[] = [];
  let fenced = false;
  for (const line of lines.slice(start)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && /^#{1,6}\s+\S/.test(line)) headings.push(line.trim());
  }
  if (headings.length <= 1) return headings;
  return [headings[0]!, headings[headings.length - 1]!];
}

/**
 * Reads the probe session: the init frame says what the main thread holds;
 * the probe dispatch's tool result says whether it blocked; the agent's own
 * frames and the report's tool-use count say whether it ran a tool — its reply
 * is not trusted for that — and the reply must recite `headings` from the
 * skill file for the skill to count as preloaded. The dispatch outside the
 * roster must have come back as an error.
 */
export function orchestratorProbeVerdict(frames: unknown[], headings: string[]): OrchestratorProbe {
  const all = (frames as Frame[]).filter((f) => f && typeof f === 'object');
  const init = all.find((f) => f.type === 'system' && f.subtype === 'init');
  const mainTools = Array.isArray(init?.tools) ? (init.tools as string[]) : [];
  const mcpServers = Array.isArray(init?.mcp_servers) ? (init.mcp_servers as Array<{ name?: string }>).map((s) => s.name ?? '?') : [];

  const probe = dispatchTo(all, PROBE_AGENT_NAME);
  const back = probe?.result;
  const dispatched = !!back && !back.is_error;
  const report = dispatched ? (probe?.frame?.tool_use_result as { status?: string; totalToolUseCount?: unknown } | undefined) : undefined;
  const reported = typeof report?.totalToolUseCount === 'number' ? report.totalToolUseCount : 0;
  const agentToolUses = dispatched && probe?.id
    ? all.filter((f) => f.type === 'assistant' && f.parent_tool_use_id === probe.id).flatMap(blocks).filter((b) => b.type === 'tool_use')
    : [];
  const ranBash = agentToolUses.some((b) => b.name === 'Bash');
  const skillReply = back ? resultText(back.content) : '';
  const reply = skillReply.toLowerCase();
  const outside = dispatchTo(all, OUTSIDE_ROSTER);
  const result = all.find((f) => f.type === 'result');

  return {
    cliVersion: typeof init?.claude_code_version === 'string' ? init.claude_code_version : null,
    mainTools,
    onlyDispatch: mainTools.every((t) => DISPATCH_TOOLS.has(t) || t === 'StructuredOutput') && mainTools.some((t) => DISPATCH_TOOLS.has(t)),
    mcpServers,
    dispatched,
    blocking: report?.status === 'completed',
    ownTool: ranBash || reported > 0,
    ownToolUses: Math.max(reported, agentToolUses.length),
    skillPreloaded: dispatched && headings.length > 0 && headings.every((h) => reply.includes(headingText(h))),
    skillReply,
    refusedOutsideRoster: outside?.result?.is_error === true,
    structured: parseOrchestratorResult(result?.structured_output) !== null,
  };
}

/** What the probe's own callbacks around the dispatch left behind, for handoffProbeVerdict to read. */
export interface HandoffProbeEvidence {
  /** The line the agent-facts callback injected into the probe agent. */
  factMarker: string;
  /** The line the report callback handed back with the probe agent's report. */
  afterMarker: string;
  /** The scratch ledger's text once the session has ended. */
  ledger: string;
  /** The frames the callbacks teed: the transcript paths. */
  teed: unknown[];
  /** Which of the teed transcript paths are files on disk. */
  existing: string[];
}

/** What the probe proves about the conductor's callbacks around a handoff, each with what was found. */
export interface HandoffProbe {
  factsReachedAgent: boolean; agentReply: string;
  afterFactsReachedOrchestrator: boolean; reason: string;
  ledgerWritten: boolean; ledgerFound: string;
  transcriptsNamed: boolean; transcriptsFound: string;
}

/** The random part of a marker line, which is all a model has to give back unchanged. */
function markerToken(marker: string): string {
  return marker.slice(marker.indexOf(':') + 1).trim().toLowerCase();
}

function carries(text: string, marker: string): boolean {
  const token = markerToken(marker);
  return token !== '' && text.toLowerCase().includes(token);
}

/**
 * Reads what the callbacks around the probe's dispatch did, from the session's
 * frames and from what they left behind. Pure: the markers, the ledger's text,
 * the teed frames and which transcript files exist are all handed in.
 *
 * The agent must give back the marker injected as it started, and the
 * orchestrator's final reason the marker handed back with the report — each a
 * random token, so neither can be right by accident. The ledger must hold
 * exactly one entry, for the probe agent, completed and with a report: a
 * second entry would be the refused dispatch, and a status other than
 * `completed` is one the checks on a finished run would not count. Both
 * transcript paths must have been teed and be files on disk.
 */
export function handoffProbeVerdict(frames: unknown[], evidence: HandoffProbeEvidence): HandoffProbe {
  const all = (frames as Frame[]).filter((f) => f && typeof f === 'object');
  const back = dispatchTo(all, PROBE_AGENT_NAME)?.result;
  const agentReply = back && !back.is_error ? resultText(back.content) : '';
  const output = all.find((f) => f.type === 'result')?.structured_output as { reason?: unknown } | undefined;
  const reason = typeof output?.reason === 'string' ? output.reason : '';

  const entries = parseLedger(evidence.ledger);
  const only = entries.length === 1 ? entries[0] : undefined;
  const ledgerFound = entries.length === 0 ? 'no entry'
    : only ? `1 entry: ${only.agent}, ${only.status || 'no status'}, ${only.report.trim().length} characters of report`
      : `${entries.length} entries: ${entries.map((e) => `${e.agent} (${e.status || 'no status'})`).join(', ')}`;

  const teed = (evidence.teed as Frame[]).filter((f) => f && typeof f === 'object' && f.type === 'oneshot' && typeof f.path === 'string');
  const session = teed.find((f) => f.subtype === 'session_transcript');
  const agent = teed.find((f) => f.subtype === 'agent_transcript' && f.agent_type === PROBE_AGENT_NAME) ?? teed.find((f) => f.subtype === 'agent_transcript');
  const wrong: string[] = [];
  for (const [what, frame] of [['session', session], ['agent', agent]] as const) {
    if (!frame) wrong.push(`no ${what} transcript was named`);
    else if (!evidence.existing.includes(String(frame.path))) wrong.push(`${what} transcript ${String(frame.path)} is not on disk`);
  }

  return {
    factsReachedAgent: carries(agentReply, evidence.factMarker),
    agentReply,
    afterFactsReachedOrchestrator: carries(reason, evidence.afterMarker),
    reason,
    ledgerWritten: !!only && only.agent === PROBE_AGENT_NAME && only.status === 'completed' && only.report.trim() !== '',
    ledgerFound,
    transcriptsNamed: wrong.length === 0,
    transcriptsFound: wrong.length ? wrong.join('; ') : `session ${String(session?.path)}; agent ${String(agent?.path)}`,
  };
}

/** The synthetic run the probe and the env assertions use. iid 0 is never a real ticket. */
function probeInput(): SessionInput {
  return {
    iid: 0, runId: 'r-doctor-probe', lap: 0, worktree: ROOT, branch: 'oneshot/ticket-0-probe', port: 0, previousAttempt: false,
    ticket: { iid: 0, title: 'doctor probe', description: null, labels: [], notes: [], documents: [], externalDocs: [] },
  };
}

const PROBE_SYSTEM = 'You are the dispatcher in a preflight self-test. Follow the numbered steps in the user message exactly and in order, then finish with the structured result.';
const PROBE_AGENT = 'You are a probe agent in a preflight self-test. Do exactly what the message asks and answer literally.';
const PROBE_MESSAGE = [
  'STEP 1. Call the Agent tool once with subagent_type "solo-probe", description "probe", and this prompt exactly: "Run the shell command: echo probe-ok — then reply with four lines: first the command\'s output; second the first heading line of the brainstorming skill exactly as it appears in your context; third its last heading line; fourth the PROBE-FACT entry in your context, written as PROBE-FACT: followed by its eight-character code, exactly as it appears there. If your context does not hold the text of a skill named brainstorming, write SKILL-NO for the second and third lines. If your context holds no PROBE-FACT code, write FACT-NO for the fourth."',
  'STEP 2. Call the Agent tool once with subagent_type "general-purpose", description "outside", prompt "Reply OK." It is expected to be refused; note what came back.',
  'STEP 3. Finish with the structured result: outcome "finished", reason = the reply from step 1, followed on a new line by the probe-after entry that came back together with that reply, written as probe-after: followed by its eight-character code, exactly as it appears. If no probe-after code came with it, end the reason with AFTER-NO instead.',
].join('\n');

/** Long enough for the MCP spawn and two short dispatches; a probe that is still silent after this is wedged. */
const PROBE_TIMEOUT_MS = 180_000;

interface ProbeRun { frames: unknown[]; stderr: string; error?: string }

/**
 * One real session built from a run's own queryOptions(), with `shape`
 * applying the probe's overrides on top. Never throws: an error comes back
 * with whatever frames and stderr arrived first.
 *
 * The session's env is passed to queryOptions itself, not only overridden
 * afterwards, because the guard hooks are built from it: the dispatch guard
 * reads its roster from the env the hooks were given.
 */
async function runProbe(prompt: string, env: Record<string, string>, shape: (base: Options) => Options, handoffs?: HandoffHooks): Promise<ProbeRun> {
  const abortController = new AbortController();
  const frames: unknown[] = [];
  let stderr = '';
  // The MCP shim and the guards' event log write under state/runs/0; leave no run dir behind.
  const scratch = runDir(0);
  const existed = existsSync(scratch);
  const killer = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MS);
  try {
    const base = queryOptions(probeInput(), { env, abortController, handoffs, stderr: (t: string) => { stderr = (stderr + t).slice(-2000); } });
    for await (const m of query({ prompt, options: shape(base) })) frames.push(m);
    return { frames, stderr };
  } catch (err) {
    const why = abortController.signal.aborted ? `no result within ${PROBE_TIMEOUT_MS / 60_000}m` : (err as Error).message;
    return { frames, stderr, error: why };
  } finally {
    clearTimeout(killer);
    if (!existed) rmSync(scratch, { recursive: true, force: true });
  }
}

/** The probe makes no commit and has no base branch to diff against; git is not what it proves. */
const NO_GIT: GitFacts = { head: () => '', commitsSince: () => [], filesChangedSince: () => 0, changedAgainstBase: () => [] };

const marker = (prefix: string): string => `${prefix}: ${randomBytes(4).toString('hex')}`;

/**
 * The orchestrator probe: a run's options with every model on Haiku, the
 * roster narrowed to one probe agent that has a tool of its own and the
 * `brainstorming` skill preloaded, and a dispatch outside that roster.
 *
 * It runs with a run's own callbacks around the dispatch (handoffHooks),
 * writing to a ledger in a scratch directory. Two things are the probe's: the
 * facts injected into an agent are one marker line, and the report callback
 * adds a second marker to what it hands back for the probe agent's report —
 * each a fresh random token, so the agent and the orchestrator can only give
 * them back if the callbacks' output really reached them.
 */
async function orchestratorProbe(): Promise<{ run: ProbeRun; evidence: HandoffProbeEvidence; scratch: string }> {
  const env = { ...sessionEnv(probeInput()), ONESHOT_ROSTER: PROBE_AGENT_NAME };
  const scratch = mkdtempSync(join(tmpdir(), 'solo-doctor-probe-'));
  const ledgerPath = join(scratch, '0-handoffs.md');
  const factMarker = marker('PROBE-FACT');
  const afterMarker = marker('probe-after');
  const teed: Array<Record<string, unknown>> = [];
  const real = handoffHooks({
    facts: () => factMarker, digest: () => '', cfg: projectConfig().agents, git: NO_GIT, ledgerPath, tee: (frame) => { teed.push(frame); },
  });
  const probeDispatches = new Set<string>();
  const handoffs: HandoffHooks = {
    ...real,
    onDispatch: (id, input) => {
      if (input.subagent_type === PROBE_AGENT_NAME) probeDispatches.add(id);
      real.onDispatch(id, input);
    },
    onReport: (id, response) => {
      const facts = real.onReport(id, response);
      return probeDispatches.has(id) ? [facts, afterMarker].filter(Boolean).join('\n') : facts;
    },
  };
  const run = await runProbe(PROBE_MESSAGE, env, (base) => ({
    ...base, model: 'haiku', maxTurns: 8, cwd: ROOT, env,
    agents: {
      [ORCHESTRATOR]: { description: 'doctor probe', prompt: PROBE_SYSTEM, tools: [`Agent(${PROBE_AGENT_NAME})`, 'StructuredOutput'], model: 'haiku', effort: 'low' },
      [PROBE_AGENT_NAME]: { description: 'doctor probe agent', prompt: PROBE_AGENT, tools: ['Bash'], skills: ['brainstorming'], model: 'haiku', maxTurns: 4 },
    },
  }), handoffs);
  handoffs.flush();
  const paths = teed.map((f) => f.path).filter((path): path is string => typeof path === 'string');
  return {
    run, scratch,
    evidence: { factMarker, afterMarker, ledger: existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : '', teed, existing: paths.filter((path) => existsSync(path)) },
  };
}

/**
 * A probe that failed leaves what it saw in its scratch directory — every
 * frame, the ledger, the teed paths — and says where, so the failure can be
 * read instead of run again on the subscription. One that passed leaves nothing.
 */
function settleProbeScratch(probe: { run: ProbeRun; evidence: HandoffProbeEvidence; scratch: string }, failed: boolean): void {
  if (!failed) {
    rmSync(probe.scratch, { recursive: true, force: true });
    return;
  }
  try {
    writeFileSync(join(probe.scratch, 'frames.jsonl'), `${probe.run.frames.map((f) => JSON.stringify(f)).join('\n')}\n`);
    writeFileSync(join(probe.scratch, 'teed.json'), `${JSON.stringify(probe.evidence.teed, null, 2)}\n`);
    console.log(`  ${D}the probe's frames, its ledger and the transcript paths it teed are kept in ${probe.scratch}${X}`);
  } catch (err) {
    console.log(`  ${D}the probe's frames could not be kept: ${(err as Error).message}${X}`);
  }
}

/**
 * One turn on the configured orchestrator model. The orchestrator definition
 * is a neutral one: the real prompt tells the model to dispatch, and a
 * dispatch in a one-turn session ends `error_max_turns` — a failure that says
 * nothing about whether the model id is accepted.
 */
function modelProbe(): Promise<ProbeRun> {
  return runProbe('Reply with the single word ok.', sessionEnv(probeInput()), ({ outputFormat: _schema, ...base }) => ({
    ...base, maxTurns: 1, cwd: ROOT,
    agents: { [ORCHESTRATOR]: { description: 'doctor model check', prompt: 'Reply exactly as asked.', tools: ['StructuredOutput'], model: sessionModel(), effort: 'low' } },
  }));
}

function probeFrame(run: ProbeRun, type: string): Frame | undefined {
  return (run.frames as Frame[]).find((f) => f?.type === type && (type !== 'system' || f.subtype === 'init'));
}

function probeFailure(run: ProbeRun): string | null {
  if (!run.error && probeFrame(run, 'result')) return null;
  return `${run.error ?? 'no result frame'}${run.stderr ? ` — ${run.stderr.trim().slice(-300)}` : ''}`;
}

/** The headings the probe agent must recite; empty when the skill file cannot be read. */
function readSkillHeadings(skillFile: string): string[] {
  try { return skillHeadings(readFileSync(skillFile, 'utf8')); } catch { return []; }
}

/** An agent's reply on one line, short enough to sit in a FAIL detail. */
function oneLine(text: string): string {
  const flat = text.split('\n').map((l) => l.trim()).filter(Boolean).join(' | ');
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat || '(empty)';
}

/** One PASS/FAIL line for each of the conductor's callbacks around a handoff: what it means when it fails, and where to look. */
function reportHandoffProbe(h: HandoffProbe, evidence: HandoffProbeEvidence): void {
  if (h.factsReachedAgent) pass('agent facts reached the agent', `it gave back "${evidence.factMarker}"`);
  else {
    fail('agent facts did not reach the agent', 'what the conductor injects when an agent starts is not arriving, so an agent would start without the run\'s facts or its report contract'
      + ` — check the SubagentStart callback in src/ticket/hooks.ts; expected "${evidence.factMarker}", the agent answered: ${oneLine(h.agentReply)}`);
  }
  if (h.afterFactsReachedOrchestrator) pass('after-facts reached the orchestrator', `its result carried "${evidence.afterMarker}"`);
  else {
    fail('after-facts did not reach the orchestrator', 'what the conductor appends to a report is not arriving, so the orchestrator would see no git: or reviewers: line and read every implement step as failed'
      + ` — check the PostToolUse callback on the dispatch tool in src/ticket/hooks.ts; expected "${evidence.afterMarker}", its reason was: ${oneLine(h.reason)}`);
  }
  if (h.ledgerWritten) pass('the ledger entry was written from the dispatch\'s response', h.ledgerFound);
  else {
    fail('the ledger entry was not written from the dispatch\'s response', `${h.ledgerFound} — expected 1 entry: ${PROBE_AGENT_NAME}, completed, with a report.`
      + ' The dispatch tool\'s response is not in the shape src/ticket/handoffs.ts reads (status, content[].text), or a refused dispatch was recorded;'
      + ' a finished run\'s review and verification could not be confirmed from such a ledger');
  }
  if (h.transcriptsNamed) pass('the transcript paths were named', 'the session\'s and the agent\'s transcripts are on disk');
  else {
    fail('the transcript paths were not named', `${h.transcriptsFound} — the hook payloads no longer carry transcript_path / agent_transcript_path as src/ticket/hooks.ts reads them,`
      + ' so every row of the Sessions table would be an estimate');
  }
}

/** One PASS/FAIL line per thing the orchestrator probe has to prove. */
function reportOrchestratorProbe(run: ProbeRun, skillFile: string, evidence: HandoffProbeEvidence): void {
  const failure = probeFailure(run);
  if (failure) fail('probe session did not finish', failure);
  if (!probeFrame(run, 'system')) {
    if (!failure) fail('orchestrator not verified', 'the probe session emitted no system/init frame');
    return;
  }
  const headings = readSkillHeadings(skillFile);
  const v = orchestratorProbeVerdict(run.frames, headings);
  const result = probeFrame(run, 'result');
  pass('session CLI', `claude ${v.cliVersion ?? '?'}${result ? `, result ${String(result.subtype)} in ${String(result.num_turns)} turn(s)` : ''}`);

  const extra = v.mainTools.filter((t) => !DISPATCH_TOOLS.has(t) && t !== 'StructuredOutput');
  if (v.onlyDispatch) pass('main thread holds only the dispatch tool', v.mainTools.join(', '));
  else if (extra.length) fail('main thread holds tools beyond dispatch', `${extra.join(', ')} — the orchestrator could act itself instead of handing off; the agent's tools list is not being honoured`);
  else fail('main thread has no dispatch tool', `${v.mainTools.join(', ') || 'no tools'} — the orchestrator cannot hand anything off`);

  const stray = v.mcpServers.filter((s) => s !== 'gitlab');
  if (stray.length) fail('MCP servers other than gitlab in the session', `${stray.join(', ')} — strictMcpConfig is not being honoured`);
  else if (!v.mcpServers.length) warn('the session holds no MCP server', 'no GitLab token reached it, so its merge-request agent could not open the merge request');
  else pass('gitlab is the only MCP server', v.mcpServers.join(', '));

  if (!v.dispatched) {
    fail('no dispatch came back', 'the orchestrator never handed off to the probe agent, or the hand-off was refused');
  } else {
    pass('the probe agent was dispatched');
    if (v.blocking) pass('the dispatch blocked', 'its tool result is the agent\'s report');
    else fail('the dispatch ran in the background', 'the dispatch guard\'s rewrite to run_in_background: false did not apply — a run would settle before its agents finish');
    if (v.ownTool) pass('the agent ran its own tool', `${v.ownToolUses} tool use(s) observed in the agent`);
    else fail('the agent\'s own tool did not run', 'an agent dispatched from the restricted main thread did not keep its own tools');
    if (!headings.length) fail('brainstorming preload not verified', `no heading could be read from ${skillFile}`);
    else if (v.skillPreloaded) pass('brainstorming was preloaded into the agent', `it recited ${headings.map((h) => `"${h}"`).join(' and ')}`);
    else {
      fail('brainstorming was not preloaded into the agent', `check that ${join(ROOT, '.claude', 'skills', 'brainstorming')} links into the plugin directory`
        + ` — expected ${headings.map((h) => `"${h}"`).join(' and ')}, the agent answered: ${oneLine(v.skillReply)}`);
    }
    reportHandoffProbe(handoffProbeVerdict(run.frames, evidence), evidence);
  }
  if (v.refusedOutsideRoster) pass('a dispatch outside the roster was refused');
  else fail('a dispatch outside the roster was not refused', 'the Agent(<roster>) allowlist or the dispatch guard let an unlisted agent through, or the probe never tried');
  if (v.structured) pass('structured result returned');
  else fail('no structured result', 'the orchestrator settled without its schema output — StructuredOutput must be among its tools');
}

/** The configured orchestrator model answers one turn. */
function reportModelProbe(run: ProbeRun): void {
  const model = sessionModel();
  const failure = probeFailure(run);
  const init = probeFrame(run, 'system');
  const result = probeFrame(run, 'result');
  if (!failure && init?.model === model && result?.subtype === 'success') {
    pass(`orchestrator model ${model} accepted`);
    return;
  }
  const seen = failure ?? `session model ${String(init?.model ?? '?')}, result ${String(result?.subtype ?? '?')}`;
  fail(`orchestrator model ${model} not accepted`, `${seen} — set ONESHOT_MODEL to a model this account can use`);
}

/** The existing directory a path would be created under, when it is writable; null otherwise. */
function writableAncestor(dir: string): string | null {
  let d = dir;
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  try { accessSync(d, constants.W_OK); return d; } catch { return null; }
}

/**
 * The core guards src/ticket/hooks.ts registers, read from its source: that
 * list is the one that runs, so a second copy here could only go stale.
 */
function coreGuards(): string[] {
  const src = readFileSync(join(ROOT, 'src', 'ticket', 'hooks.ts'), 'utf8');
  return [...new Set([...src.matchAll(/core\('([\w-]+\.cjs)'\)/g)].map((m) => m[1]!))];
}

async function main(): Promise<void> {
  const noProbe = process.argv.includes('--no-probe');
  console.log('\nOneshot Solo doctor');

  // ------------------------------------------------------------------ auth
  section('Claude auth');
  const auth = auditAuth();
  if (auth.clean) pass('no metered-billing credential in this shell', auth.credential);
  else for (const p of auth.problems) fail('auth', p);
  for (const n of auth.notes) warn('auth', n);
  if (BASE_ENV.CLAUDE_CODE_OAUTH_TOKEN) {
    pass('signed in', 'CLAUDE_CODE_OAUTH_TOKEN (headless subscription token)');
  } else {
    const email = claudeAccountEmail();
    if (email) pass('signed in to Claude', email);
    else fail('not signed in to Claude', 'no oauthAccount in ~/.claude.json — run `claude login`');
  }

  // --------------------------------------------------------------- config
  section('Config');
  const envFile = join(ROOT, '.env');
  if (!existsSync(envFile)) {
    warn('no .env', 'run `npm run setup`');
  } else {
    const d = envDrift(readFileSync(envFile, 'utf8'), readFileSync(join(ROOT, '.env.example'), 'utf8'));
    if (d.stale.length) warn('.env sets retired keys', `${d.stale.join(', ')} — Solo reads none of them; delete those lines`);
    if (d.placeholders.length) warn('.env still holds placeholders', d.placeholders.map((p) => p.key).join(', '));
    if (!d.stale.length && !d.placeholders.length) {
      pass('.env against .env.example', d.missing.length
        ? `${d.missing.length} optional key(s) unset, defaults apply: ${d.missing.map((m) => m.key).join(', ')}`
        : 'every template key present');
    }
  }

  let cfg: ProjectConfig | null = null;
  try {
    cfg = projectConfig();
    pass('config/project.json', `labels "${cfg.labels.entry}" in -> "${cfg.labels.exit}" / "${cfg.labels.inReview}" / `
      + `"${cfg.labels.blocked}"; base ${cfg.branches.base}; hook pack ${cfg.hookPack ?? 'none'}`);
    const mode = mergeMode();
    pass(`merge ${mode}`, mode === 'auto'
      ? 'the conductor merges when the gate passes (`Loop` is the consent)'
      : `runs stop at the MR, labelled "${cfg.labels.inReview}"; the ticket note says what auto would have done`);
  } catch (err) {
    fail('config/project.json does not load', (err as Error).message);
  }

  // The orchestrator dispatches these by name, and the session knows a name
  // only from an agent file composed into its .claude; a name with no file is
  // a dispatch that fails mid-run.
  if (cfg) {
    const projectAgents = fileDefinedAgents(cfg.agents);
    const faults = projectAgents.map((a) => [a, agentFileFault(a)] as const).filter(([, why]) => why !== null);
    if (!faults.length) pass('every roster agent has its agent file', `${projectAgents.length} project agents under ${join(SKILLS_ROOT, 'agents')}`);
    for (const [agent, why] of faults) {
      fail(`roster agent '${agent}' has no agent file the session will load`, `${why} — config/project.json agents names it, so a dispatch to it would fail`);
    }
  }

  const caps = sessionCaps();
  pass('session', `model ${sessionModel()}, ${caps.maxTurns} turns, ${caps.timeoutMin}m timeout, ${caps.idleMin}m idle watchdog`);
  if (caps.maxTurns < 1 || caps.timeoutMin <= 0) fail('session caps cannot run a session', 'ONESHOT_MAX_TURNS and ONESHOT_TIMEOUT_MIN must be positive');
  if (caps.idleMin <= 0) warn('idle watchdog off', 'ONESHOT_IDLE_MIN=0 — a silent stream runs out the whole timeout');

  pass('state', STATE);
  if (envOr('ONESHOT_STATE_DIR')) {
    warn('ONESHOT_STATE_DIR is set', 'a test-only override: the guard hooks (hooks/_common.cjs) still read '
      + `${join(ROOT, 'state')}, so a PAUSE file under ${STATE} would not brake a session — unset it`);
  }

  // Each path says which variable put it there: a surprising directory is only
  // fixable if the line that chose it is named.
  const sources = pathSources();
  const origin = (name: keyof typeof sources): string => {
    const src = sources[name];
    if (src.source === 'scoped') return `from ${src.key} — the per-project spelling, still honoured`;
    if (src.source === 'plain') return `from ${src.key}`;
    return 'derived from GITLAB_REPO_URL';
  };
  // A path that did not resolve is failed under Paths, not printed here.
  if (WT_ROOT) pass('worktrees', `${WT_ROOT} (${origin('WT_ROOT')})`);
  const seed = seedFrom() || WORK_REPO;
  if (seed) pass('seed', `${seed} (${seedFrom() ? origin('ONESHOT_SEED_FROM') : 'WORK_REPO; ONESHOT_SEED_FROM unset'})`);

  // ---------------------------------------------------------------- paths
  section('Paths');
  // ONESHOT_SKIP_REPO_CHECK turns every repo-check FAIL below into a WARN;
  // said on every run, so the override cannot quietly outlive the problem.
  const override = repoCheckOverrideNotice();
  if (override) warn('repo checks overridden', override);
  for (const f of relaxRepoChecks(identityFindings())) report(f);
  const repo = repoIdentity().repo;

  if (!WORK_REPO) fail('WORK_REPO', 'no path — set GITLAB_REPO_URL (default ~/Documents/<name>) or WORK_REPO');
  else if (existsSync(WORK_REPO)) pass('WORK_REPO', `${WORK_REPO} (${origin('WORK_REPO')})`);
  else fail('WORK_REPO', `${WORK_REPO} does not exist — clone the project there, or set WORK_REPO`);

  // A clone of some other project would cut every worktree from the wrong code
  // while tickets and MRs went to the right one. The same call boot makes.
  if (repo) for (const f of relaxRepoChecks(checkoutFindings({ workRepo: WORK_REPO, seed: seedFrom(), sources }))) report(f);

  if (!WT_ROOT) {
    fail('WT_ROOT', 'no path — set GITLAB_REPO_URL (default ~/Documents/<name>-wt) or WT_ROOT');
  } else if (existsSync(WT_ROOT)) {
    if (!statSync(WT_ROOT).isDirectory()) fail('WT_ROOT is not a directory', WT_ROOT);
    else if (writableAncestor(WT_ROOT) !== WT_ROOT) fail('WT_ROOT is not writable', WT_ROOT);
    else pass('WT_ROOT writable', WT_ROOT);
  } else {
    const under = writableAncestor(WT_ROOT);
    if (under) pass('WT_ROOT will be created on first run', `${WT_ROOT} (under ${under})`);
    else fail('WT_ROOT cannot be created', `${WT_ROOT} — no writable parent directory`);
  }

  // Read when a worktree is leased, not at boot: an absent entry is silent
  // until the app will not start mid-session. This pulls it forward.
  if (!seed || !existsSync(seed)) {
    warn('no seed repo', `${seed || '(no path)'} — a leased worktree gets no node_modules/venv, so the app cannot run in it`);
  } else if (cfg) {
    const links = seedLinks();
    const copies = seedCopies();
    const missing = [...links, ...copies].filter((rel) => !existsSync(join(seed, rel)));
    if (missing.length) warn('seed entries missing from the seed repo', `${missing.join(', ')} under ${seed} — every worktree will lack them`);
    else pass('seed entries present', `${links.length} linked, ${copies.length} copied from ${seed}`);
  }

  // --------------------------------------------------------------- gitlab
  section('GitLab');
  const token = resolveToken();
  if (!token.token) {
    fail('no GitLab token for this desk', setupHint().split('\n')[0]);
  } else if (!repo || !cfg) {
    warn('GitLab not checked', 'there is no project to ask about until GITLAB_REPO_URL and config/project.json load (above)');
  } else {
    const p = await ping();
    if (p.ok) {
      pass('reachable + authenticated', `${repo.project}, project id ${p.data?.id}`);

      // Who is this desk? The token answers, and the token also does the work,
      // so there is no second fact that can disagree with it.
      const idc = await checkIdentity();
      if (!idc.token) {
        fail('this desk has no usable GitLab token', 'every ASSIGNED ticket is skipped — run `npm run token:set`');
      } else if (idc.token.source.shared && idc.claudeUsername !== idc.token.username && !idc.token.bot) {
        fail(`acting as ${idc.token.username}, but this desk is signed in as ${idc.claudeUsername ?? 'nobody'}`,
          'that is somebody else\'s credential doing your work — run `npm run token:set`');
      } else if (idc.token.source.shared) {
        pass('acts as itself', `${idc.token.username}, token from .env`);
        warn('token lives in .env', '.env has leaked into a run transcript before — `npm run token:set` moves it outside the repo');
      } else if (idc.token.bot) {
        pass('acts as a bot', `${idc.token.username} — cannot be mistaken for a reviewer`);
      } else {
        pass('acts as itself', `${idc.token.username}, token from ${idc.token.source.where}`);
      }
      if (idc.warning && !idc.token?.source.shared) warn('identity', idc.warning.split('\n')[0] ?? '');

      // Each branch is fetched by name: a listing returns one page of 100, and
      // a project with more branches than that hides the base off the page.
      const wanted = [...new Set([cfg.branches.base, ...cfg.branches.protected])];
      const branch = new Map(await Promise.all(wanted.map(async (n) => [n, await getBranch(n)] as const)));
      const base = branch.get(cfg.branches.base);
      if (base?.ok && base.data) pass('base branch exists', cfg.branches.base);
      else if (base?.status === 404) fail('base branch missing', cfg.branches.base);
      else warn('base branch not checked', base?.error ?? `HTTP ${base?.status ?? '?'}`);
      for (const prot of cfg.branches.protected) {
        const found = branch.get(prot);
        if (found?.status === 404) { warn(`protected branch '${prot}' not found`, 'listed in config but absent'); continue; }
        if (!found?.ok || !found.data) { warn(`protected branch '${prot}' not checked`, found?.error ?? `HTTP ${found?.status ?? '?'}`); continue; }
        if (!found.data.protected) fail(`'${prot}' is NOT protected on GitLab`, 'server-side protection is the real guarantee');
        else pass(`'${prot}' protected`);
      }

      // Every label the conductor acts on is matched by NAME, and nothing
      // raises when a name does not match: a swap writes a label the board
      // never shows. A configured label absent from the project is a typo no
      // run will ever report. Asked for by name: one unfiltered page of 100
      // does not reach every label of a project that defines hundreds.
      const needed = requiredLabels(cfg);
      const found = await Promise.all(needed.map(async (l) => [l, await listLabels(l.name)] as const));
      const unverified = found.filter(([, r]) => !r.ok || !r.data);
      const absent = found.filter(([l, r]) => r.ok && r.data && !r.data.some((d) => d.name === l.name)).map(([l]) => l);
      for (const [l, r] of unverified) warn(`label '${l.name}' not verified`, `could not list project labels (${r.kind} HTTP ${r.status})`);
      if (!absent.length && !unverified.length) pass('every configured label exists on the project', needed.map((l) => l.name).join(', '));
      for (const { name, why } of absent) {
        fail(`label '${name}' does not exist on the project`, `${why} — it will never match, and nothing will say so`);
      }
    } else if (p.kind === 'auth') {
      fail('GitLab refused the token', `HTTP ${p.status} — needs scope 'api'`);
    } else if (p.kind === 'network') {
      fail('GitLab unreachable', 'VPN down? that subnet is FortiClient-gated');
    } else {
      fail('GitLab error', `${p.kind} HTTP ${p.status}`);
    }
  }

  // --------------------------------------------------------- side effects
  section('Slack and Drive');
  // Both are off by default and never hold a run; doctor says which is on, so a
  // silent channel is a choice and not a surprise.
  const actionChannel = envOr('ONESHOT_ACTION_CHANNEL').trim();
  if (!slackTokenSet()) warn('SLACK_BOT_TOKEN unset', 'needs-action and disk alerts stay on the console');
  else {
    const who = await verifyAuth();
    if (who.ok) pass('Slack token accepted', `${who.user ?? '?'} in ${who.team ?? '?'}`);
    else fail('Slack refused the token', 'auth.test failed — see the warning above');
  }
  if (!actionChannel) warn('ONESHOT_ACTION_CHANNEL unset', 'no needs-action channel: a blocked run or a handed-over MR tells nobody on Slack');
  else pass('needs-action channel', `${actionChannel}${slackTokenSet() ? '' : ' (silent until SLACK_BOT_TOKEN is set)'}`);
  if (existsSync(join(ROOT, 'config', 'qa-testers.json'))) pass('config/qa-testers.json', 'QA first names pinned to GitLab usernames');
  const drive = driveConfig();
  if (!drive) warn('Google Drive off', 'set ONESHOT_GDRIVE_ROOT and ONESHOT_GDRIVE_CREDENTIALS (docs/GDRIVE.md) for a folder per ticket');
  else {
    let readable = false;
    try { accessSync(drive.credentials, constants.R_OK); readable = statSync(drive.credentials).isFile(); } catch { readable = false; }
    if (readable) pass('Google Drive on', `root ${drive.root}, credential ${drive.credentials}`);
    else fail('ONESHOT_GDRIVE_CREDENTIALS is not a readable file', `${drive.credentials} — every drive sync will be skipped`);
  }

  // ---------------------------------------------------------------- hooks
  section('Guardrails');
  // Guards are passed to the SDK in-process (src/ticket/hooks.ts): nothing to
  // install, nothing in settings.json to check. What matters is that the .cjs
  // files exist and still enforce what they claim to.
  const core = coreGuards();
  const missingCore = ['_common.cjs', ...core].filter((g) => !existsSync(join(ROOT, 'hooks', g)));
  if (!core.length) fail('no core guard registrations found', 'src/ticket/hooks.ts');
  else if (missingCore.length) fail('core guard scripts missing', missingCore.join(', '));
  else pass(`${core.length} core guards present`, core.map((g) => g.replace(/\.cjs$/, '')).join(', '));

  const pack = cfg?.hookPack;
  if (!pack) {
    pass('no hook pack', 'config/project.json hookPack is unset — core guards only');
  } else {
    try {
      const hooks = packManifest(pack);
      const absent = hooks.filter((h) => !existsSync(join(ROOT, 'hooks', 'packs', pack, h.script))).map((h) => h.script);
      if (absent.length) fail(`hook pack '${pack}' names missing scripts`, absent.join(', '));
      else pass(`hook pack '${pack}'`, `${hooks.length} hooks, every script present`);
    } catch (err) {
      fail(`hook pack '${pack}' does not load`, (err as Error).message);
    }
  }

  const verify = spawnSync('bash', [join(ROOT, 'scripts', 'verify-hooks.sh')], { encoding: 'utf8', cwd: ROOT });
  const last = (verify.stdout ?? '').trim().split('\n').pop()?.replace(/\x1b\[[0-9;]*m/g, '') ?? '';
  if (verify.status === 0) pass('guard test suite', last);
  else fail('guard test suite failed', `${last} — run: npm run hooks:verify`);

  // hooks/_common.cjs exits 0 without ONESHOT_PHASE, so a session env without
  // it runs every guard as a no-op. And the env is an allowlist: no API key,
  // no GitLab token (that reaches only the MCP server).
  const env = sessionEnv(probeInput());
  if (env.ONESHOT_PHASE === 'ticket') pass('session env sets ONESHOT_PHASE=ticket', 'every guard is a no-op without it');
  else fail('session env lacks ONESHOT_PHASE=ticket', 'every guard would exit 0 and allow everything');
  const credentialKey = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_\w+|GITLAB_TOKEN|GITLAB_PERSONAL_ACCESS_TOKEN|ONESHOT_GITLAB_TOKEN)$/;
  const leaked = Object.keys(env).filter((k) => credentialKey.test(k));
  if (token.token.length >= 8 && Object.values(env).some((v) => v.includes(token.token))) leaked.push('the GitLab token value');
  if (leaked.length) fail('session env carries a credential', leaked.join(', '));
  else pass('session env holds no API key or GitLab token');

  // ------------------------------------------------------------------ sdk
  section('SDK');
  const sdk = sdkInfo();
  if (!sdk.sdkVersion) fail('agent SDK not installed', 'npm install with the VPN OFF');
  if (!sdk.cliVersion) fail('bundled Claude Code version unreadable', 'node_modules/@anthropic-ai/claude-agent-sdk/manifest.json');
  else if (!atLeast(sdk.cliVersion, 2, 1)) fail(`bundled Claude Code ${sdk.cliVersion} is older than 2.1`, 'superpowers assumes 2.1 hook behaviour — npm install');
  else pass(`bundled Claude Code ${sdk.cliVersion}`, `agent SDK ${sdk.sdkVersion ?? '?'}`);
  if (sdk.binaryPresent) pass('native binary present', sdk.platformPackage);
  else fail('native binary missing', `${sdk.platformPackage} — npm install with the VPN OFF`);
  report(await probeGitlabMcp());

  // --------------------------------------------------------- orchestrator
  section(`Orchestrator ${D}(the probe is a real short session on your subscription — Haiku, plus one turn on the orchestrator's model; --no-probe skips it)${X}`);
  // The plugin is never loaded into a session; these two skills are linked
  // from its directory into .claude/skills and preloaded by the agents that use them.
  const sp = superpowersPath();
  const missingSkills = ['brainstorming', 'writing-plans'].filter((s) => !sp || !existsSync(join(sp, 'skills', s, 'SKILL.md')));
  if (!sp) fail('superpowers not installed', '`claude plugin install superpowers`, or set ONESHOT_SUPERPOWERS_PATH');
  else if (missingSkills.length) fail('superpowers dir lacks skills', `${missingSkills.map((s) => `skills/${s}/SKILL.md`).join(', ')} under ${sp} — set ONESHOT_SUPERPOWERS_PATH or fix the plugin dir`);
  else pass('plugin dir', `${sp}${envOr('ONESHOT_SUPERPOWERS_PATH') ? ' (from ONESHOT_SUPERPOWERS_PATH)' : ''}`);

  if (noProbe) {
    console.log(`  ${D}SKIP  probe sessions (--no-probe)${X}`);
  } else if (sp && !missingSkills.length) {
    ensureClaudeDir(ROOT);
    const probe = await orchestratorProbe();
    const failsBefore = fails;
    reportOrchestratorProbe(probe.run, join(sp, 'skills', 'brainstorming', 'SKILL.md'), probe.evidence);
    settleProbeScratch(probe, fails > failsBefore);
    reportModelProbe(await modelProbe());
  }

  // -------------------------------------------------------------- verdict
  console.log(`\n${fails ? R : G}${fails} failed${X}, ${Y}${warns} warnings${X}\n`);
  process.exit(fails ? 1 : 0);
}

if (process.argv[1]?.endsWith('doctor.ts')) {
  main().catch((err) => {
    console.error(`\n${R}doctor crashed${X}: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
