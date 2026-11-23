/**
 * What a run cost and how far it got, read back from the files the conductor
 * already writes — the journal and the transcript tee. No database, no
 * collector: `npm run status`, the dashboard index and the report header all
 * call into here, so the three surfaces cannot disagree about one run.
 *
 * Tokens and dollars are ESTIMATES. A Max subscription bills nothing per call;
 * the figures are what the SDK reports the session would have cost, and every
 * surface labels them that way.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS, RUNS_ARCHIVE } from './config.js';
import { readEvals, summarise, type EvalIssue, type EvalsSummary } from './evalsrecord.js';
import {
  pidAlive, readJournalFrom, type HandoffRecord, type OrchestratorUsage, type PhaseRecord, type RunJournal, type TokenCount,
} from './journal.js';
import { stripHandback } from './transcript.js';

export interface SessionStats {
  turns: number; durationMs: number;
  tokens: { main: number; subagent: number; byModel: Record<string, number> };
  costUsd: number; toolCounts: Record<string, number>; skills: string[];
  checkpoints: Array<{ name: string; ts: number | null }>;
  compactions: number; truncatedTail: boolean;
}

type Usage = { input: number; output: number; cr: number; cw: number };

/** A token count as recorded; anything that is not a finite number counts as 0, so no sum turns NaN. */
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Streaming repeats one API message per content block with the same usage: count each id once, max per field. */
export function mergeUsage(map: Map<string, Usage>, id: string, u: Record<string, unknown>): void {
  const cur = map.get(id) ?? { input: 0, output: 0, cr: 0, cw: 0 };
  map.set(id, {
    input: Math.max(cur.input, count(u.input_tokens)),
    output: Math.max(cur.output, count(u.output_tokens)),
    cr: Math.max(cur.cr, count(u.cache_read_input_tokens)),
    cw: Math.max(cur.cw, count(u.cache_creation_input_tokens)),
  });
}

const CHECKPOINT_TOOLS: Record<string, string> = { mcp__gitlab__create_merge_request: 'mr-opened' };

/**
 * The checkpoint a tool call marks, or null: a superpowers skill launched
 * (`superpowers:brainstorming`, `superpowers:writing-plans`, …) or the MR
 * opened. The report draws the same rows from the same rule.
 */
export function checkpointOf(toolName: string, input: unknown): string | null {
  const skill = (input as { skill?: unknown } | null | undefined)?.skill;
  if (toolName === 'Skill' && typeof skill === 'string' && skill.startsWith('superpowers:')) return skill;
  return CHECKPOINT_TOOLS[toolName] ?? null;
}

/**
 * Input + output tokens across a result's `modelUsage` — per model, subagents
 * included. `result.usage` covers the main thread only and under-counts a
 * session that dispatches Task subagents roughly fourfold.
 */
export function modelUsageTokens(modelUsage: Record<string, unknown> | undefined): number {
  return Object.values((modelUsage ?? {}) as Record<string, Record<string, number> | undefined>)
    .reduce((n, u) => n + (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0), 0);
}

/**
 * Tokens for one attempt record: `modelUsage` when Solo wrote it, else the
 * single `weighted` figure oneshot's journals carried, so a run copied in from
 * the old harness still reads a number instead of 0.
 */
export function attemptTokens(rec: { modelUsage?: Record<string, unknown>; weighted?: number }): number {
  const fromUsage = modelUsageTokens(rec.modelUsage);
  return fromUsage > 0 ? fromUsage : Math.max(0, Number(rec.weighted ?? 0) || 0);
}

/**
 * One transcript tee, summarised.
 *
 * The FIRST result frame settles turns, duration and cost: a session can emit a
 * `success` frame followed by an `error_during_execution` frame carrying zeroes,
 * and the conductor records the first (transcript.ts says why). Assistant usage
 * is merged per message id because streaming repeats it per content block.
 */
export function sessionStats(jsonlPath: string): SessionStats {
  const empty: SessionStats = { turns: 0, durationMs: 0, tokens: { main: 0, subagent: 0, byModel: {} }, costUsd: 0, toolCounts: {}, skills: [], checkpoints: [], compactions: 0, truncatedTail: false };
  if (!existsSync(jsonlPath)) return empty;
  const lines = readFileSync(jsonlPath, 'utf8').split('\n');
  const stats: SessionStats = { ...empty, tokens: { main: 0, subagent: 0, byModel: {} }, toolCounts: {}, skills: [], checkpoints: [] };
  const main = new Map<string, Usage>(); const sub = new Map<string, Usage>();
  let sawResult = false;
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    let d: Record<string, unknown>;
    // A tee killed mid-write leaves half a line at the end; anywhere else it is just skipped.
    try { d = JSON.parse(l) as Record<string, unknown>; } catch { if (i >= lines.length - 2) stats.truncatedTail = true; return; }
    const ts = typeof d.ts === 'number' ? d.ts : null;
    if (d.type === 'system' && d.subtype === 'compact_boundary') { stats.compactions += 1; return; }
    if (d.type === 'result') {
      if (sawResult) return;            // FIRST result frame settles
      sawResult = true;
      stats.turns = Number(d.num_turns ?? 0);
      stats.durationMs = Number(d.duration_ms ?? 0);
      stats.costUsd = Number(d.total_cost_usd ?? 0);
      const mu = (d.modelUsage ?? {}) as Record<string, Record<string, number>>;
      for (const [model, u] of Object.entries(mu)) stats.tokens.byModel[model] = (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
      return;
    }
    if (d.type !== 'assistant') return;
    const msg = d.message as { id?: string; usage?: Record<string, number>; content?: Array<Record<string, unknown>> } | undefined;
    if (!msg) return;
    const parent = (d.parent_tool_use_id as string | null | undefined) ?? null;
    if (msg.id && msg.usage) mergeUsage(parent ? sub : main, msg.id, msg.usage);
    for (const block of msg.content ?? []) {
      if (block.type !== 'tool_use') continue;
      const name = String(block.name);
      stats.toolCounts[name] = (stats.toolCounts[name] ?? 0) + 1;
      const input = (block.input ?? {}) as Record<string, unknown>;
      if (name === 'Skill' && typeof input.skill === 'string' && !stats.skills.includes(input.skill)) stats.skills.push(input.skill);
      const checkpoint = checkpointOf(name, input);
      if (checkpoint) stats.checkpoints.push({ name: checkpoint, ts });
    }
  });
  const sum = (m: Map<string, Usage>) => [...m.values()].reduce((n, u) => n + u.input + u.output, 0);
  stats.tokens.main = sum(main); stats.tokens.subagent = sum(sub);
  return stats;
}

/**
 * How much each kind of token weighs against an input token — the ratio the
 * per-model prices share. Used only to split a model's SDK-reported cost
 * across the sessions that used it, and to say what share the orchestrator
 * took; no price table is kept.
 */
export const WEIGHTS = { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } as const;

export function weighted(t: TokenCount): number {
  return t.input * WEIGHTS.input + t.output * WEIGHTS.output + t.cacheWrite * WEIGHTS.cacheWrite + t.cacheRead * WEIGHTS.cacheRead;
}

const zeroTokens = (): TokenCount => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const addTokens = (a: TokenCount, b: TokenCount): TokenCount =>
  ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
const subtractFloored = (a: TokenCount, b: TokenCount): TokenCount => ({
  input: Math.max(0, a.input - b.input), output: Math.max(0, a.output - b.output),
  cacheRead: Math.max(0, a.cacheRead - b.cacheRead), cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
});
const exceeds = (a: TokenCount, b: TokenCount): boolean =>
  a.input > b.input || a.output > b.output || a.cacheRead > b.cacheRead || a.cacheWrite > b.cacheWrite;
const fromApiUsage = (u: Record<string, unknown>): TokenCount => ({
  input: count(u.input_tokens), output: count(u.output_tokens),
  cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens),
});
const fromUsage = (u: Usage): TokenCount => ({ input: u.input, output: u.output, cacheRead: u.cr, cacheWrite: u.cw });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A JSONL file's parsed objects; a line that does not parse (a tee killed mid-write) is skipped. */
function readJsonl(file: string): Array<Record<string, unknown>> | null {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const out: Array<Record<string, unknown>> = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try {
      const d = JSON.parse(l) as unknown;
      if (isRecord(d)) out.push(d);
    } catch { /* a partial line carries nothing countable */ }
  }
  return out;
}

/**
 * Exact usage from a CLI session transcript (`~/.claude/projects/…`).
 *
 * The transcript writes one entry per content block, and the LAST entry for a
 * message id carries its final usage — earlier ones are streaming snapshots
 * with a partial output count. `onlyIds` restricts the sum to the messages of
 * one attempt, since a resumed session's transcript also holds the earlier
 * attempts' messages. Null when the file cannot be read.
 */
export function transcriptUsage(file: string, onlyIds?: ReadonlySet<string>): { turns: number; tokens: TokenCount; model: string } | null {
  const read = transcriptMessages(file, onlyIds);
  if (!read) return null;
  return { turns: read.byId.size, tokens: [...read.byId.values()].reduce(addTokens, zeroTokens()), model: read.model };
}

/** transcriptUsage per message id, so the caller can tell which messages the file lacks. */
function transcriptMessages(file: string, onlyIds?: ReadonlySet<string>): { byId: Map<string, TokenCount>; model: string } | null {
  const entries = readJsonl(file);
  if (!entries) return null;
  const byId = new Map<string, TokenCount>();
  let model = '';
  for (const e of entries) {
    if (e.type !== 'assistant' || !isRecord(e.message)) continue;
    const msg = e.message;
    if (typeof msg.id !== 'string' || !isRecord(msg.usage)) continue;
    if (onlyIds && !onlyIds.has(msg.id)) continue;
    byId.set(msg.id, fromApiUsage(msg.usage));
    if (typeof msg.model === 'string') model = msg.model;
  }
  return { byId, model };
}

/**
 * One session's spend: its transcript's messages, plus — for any message the
 * tee saw that the file lacks (truncated, not yet flushed, the wrong file) —
 * the tee's own snapshot of it. Exact only when the file was read and lacked
 * nothing; the tee's snapshots are complete on input but short on output.
 */
function sessionSpend(file: { byId: Map<string, TokenCount>; model: string } | null, tee: Map<string, Usage>, teeModel: string):
  { turns: number; tokens: TokenCount; model: string; exact: boolean } {
  const byId = new Map(file?.byId ?? []);
  let exact = file !== null;
  for (const [id, u] of tee) {
    if (byId.has(id)) continue;
    byId.set(id, fromUsage(u));
    exact = false;
  }
  return { turns: byId.size, tokens: [...byId.values()].reduce(addTokens, zeroTokens()), model: file?.model || teeModel, exact };
}

const DISPATCH_TOOLS = new Set(['Agent', 'Task']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'stopped']);

interface Dispatch { toolUseId: string; ts: number; input: Record<string, unknown> }
interface DispatchResult { ts: number; isError: boolean; text: string; toolUseResult: Record<string, unknown> }
interface AgentFrames { usage: Map<string, Usage>; toolUseIds: Set<string>; model: string }

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => !!b && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** Everything attemptTelemetry needs from one tee, collected in a single pass. */
function scanTee(frames: Array<Record<string, unknown>>) {
  let sessionTranscript: string | null = null;
  const agentTranscripts = new Map<string, string>();
  const mainUsage = new Map<string, Usage>();
  let mainModel = '';
  const dispatches: Dispatch[] = [];
  const started = new Map<string, Record<string, unknown>>();
  const notified = new Map<string, Record<string, unknown>>();
  const results = new Map<string, DispatchResult>();
  const agents = new Map<string, AgentFrames>();
  let lastTs = 0;

  for (const d of frames) {
    const ts = typeof d.ts === 'number' ? d.ts : null;
    if (ts !== null) lastTs = Math.max(lastTs, ts);
    if (d.type === 'oneshot') {
      if (d.subtype === 'session_transcript' && typeof d.path === 'string' && sessionTranscript === null) sessionTranscript = d.path;
      if (d.subtype === 'agent_transcript' && typeof d.agent_id === 'string' && typeof d.path === 'string') agentTranscripts.set(d.agent_id, d.path);
      continue;
    }
    if (d.type === 'system' && typeof d.tool_use_id === 'string') {
      if (d.subtype === 'task_started') started.set(d.tool_use_id, d);
      if (d.subtype === 'task_notification') notified.set(d.tool_use_id, d);
      continue;
    }
    const parent = (d.parent_tool_use_id as string | null | undefined) ?? null;
    const msg = isRecord(d.message) ? d.message : undefined;
    const blocks = Array.isArray(msg?.content) ? msg.content.filter(isRecord) : [];
    if (d.type === 'assistant' && msg) {
      if (parent === null) {
        if (typeof msg.id === 'string' && isRecord(msg.usage)) mergeUsage(mainUsage, msg.id, msg.usage);
        if (typeof msg.model === 'string') mainModel = msg.model;
        for (const b of blocks) {
          if (b.type !== 'tool_use' || !DISPATCH_TOOLS.has(String(b.name)) || typeof b.id !== 'string') continue;
          if (dispatches.some((x) => x.toolUseId === b.id)) continue;
          dispatches.push({ toolUseId: b.id, ts: ts ?? lastTs, input: isRecord(b.input) ? b.input : {} });
        }
      } else if (typeof d.agent_id === 'string') {
        const a = agents.get(d.agent_id) ?? { usage: new Map<string, Usage>(), toolUseIds: new Set<string>(), model: '' };
        if (typeof msg.id === 'string' && isRecord(msg.usage)) mergeUsage(a.usage, msg.id, msg.usage);
        if (typeof msg.model === 'string') a.model = msg.model;
        for (const b of blocks) if (b.type === 'tool_use' && typeof b.id === 'string') a.toolUseIds.add(b.id);
        agents.set(d.agent_id, a);
      }
      continue;
    }
    if (d.type === 'user' && parent === null) {
      for (const b of blocks) {
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || results.has(b.tool_use_id)) continue;
        results.set(b.tool_use_id, {
          ts: ts ?? lastTs, isError: b.is_error === true, text: resultText(b.content),
          toolUseResult: isRecord(d.tool_use_result) ? d.tool_use_result : {},
        });
      }
    }
  }
  return { sessionTranscript, agentTranscripts, mainUsage, mainModel, dispatches, started, notified, results, agents, lastTs };
}

type TeeScan = ReturnType<typeof scanTee>;

function handoffStatus(note: Record<string, unknown> | undefined, result: DispatchResult | undefined): HandoffRecord['status'] {
  if (note && TERMINAL_STATUSES.has(String(note.status))) return note.status as HandoffRecord['status'];
  if (result?.isError) return 'failed';
  if (result?.toolUseResult.status === 'completed') return 'completed';
  return 'running';
}

function handoffRecord(scan: TeeScan, dispatch: Dispatch, n: number): HandoffRecord {
  const start = scan.started.get(dispatch.toolUseId);
  const note = scan.notified.get(dispatch.toolUseId);
  const noteUsage = isRecord(note?.usage) ? note.usage : {};
  const result = scan.results.get(dispatch.toolUseId);
  const agentId = typeof start?.task_id === 'string' ? start.task_id : '';
  const status = handoffStatus(note, result);
  const endedAt = result?.ts ?? null;
  const frames = agentId ? scan.agents.get(agentId) : undefined;
  const resolvedModel = typeof result?.toolUseResult.resolvedModel === 'string' ? result.toolUseResult.resolvedModel : '';

  let spend = { turns: 0, tokens: zeroTokens(), model: '', exact: true };
  if (agentId) {
    const path = scan.agentTranscripts.get(agentId);
    const fromFile = status !== 'running' && path ? transcriptMessages(path) : null;
    spend = sessionSpend(fromFile, frames?.usage ?? new Map(), frames?.model ?? '');
  }

  return {
    n, toolUseId: dispatch.toolUseId, agentId,
    agent: String(dispatch.input.subagent_type ?? start?.subagent_type ?? ''),
    description: String(dispatch.input.description ?? ''),
    model: spend.model || resolvedModel,
    status, startedAt: dispatch.ts, endedAt,
    durationMs: typeof noteUsage.duration_ms === 'number' ? noteUsage.duration_ms : Math.max(0, (endedAt ?? scan.lastTs) - dispatch.ts),
    turns: spend.turns,
    toolUses: typeof noteUsage.tool_uses === 'number' ? noteUsage.tool_uses : frames?.toolUseIds.size ?? 0,
    tokens: spend.tokens, exact: spend.exact,
    contextTokens: count(noteUsage.total_tokens),
    briefChars: typeof dispatch.input.prompt === 'string' ? dispatch.input.prompt.length : 0,
    reportChars: result ? stripHandback(result.text).length : 0,
  };
}

/**
 * The orchestrator's and every handoff's own spend in one attempt, read from
 * the attempt's tee and the session transcripts it names. Never throws: an
 * unreadable tee is an attempt that spent nothing, and a session transcript
 * that is unreadable or lacks a message the tee saw is filled from the tee's
 * frames with `exact: false`. A handoff cut
 * off mid-way is still a row — `running`, timed to the last frame seen.
 */
export function attemptTelemetry(teePath: string): { orchestrator: OrchestratorUsage; handoffs: HandoffRecord[] } {
  try {
    const scan = scanTee(readJsonl(teePath) ?? []);
    const mainIds = new Set(scan.mainUsage.keys());
    const fromFile = scan.sessionTranscript ? transcriptMessages(scan.sessionTranscript, mainIds) : null;
    const { turns, tokens, exact, model } = sessionSpend(fromFile, scan.mainUsage, scan.mainModel);
    return { orchestrator: { turns, tokens, exact, model }, handoffs: scan.dispatches.map((d, i) => handoffRecord(scan, d, i + 1)) };
  } catch {
    // Runs as every attempt ends: a frame shaped in a way nothing here expects must not take the conductor down with it.
    return { orchestrator: { turns: 0, tokens: zeroTokens(), exact: false, model: '' }, handoffs: [] };
  }
}

/** One line of a run's Sessions table: the orchestrator of an attempt, one handoff, or a chain's remainder. */
export interface SessionRow {
  lap: number; kind: 'orchestrator' | 'handoff' | 'other'; n: number | null; label: string; description: string;
  model: string; status: string; startedAt: number | null; durationMs: number | null; turns: number | null; toolUses: number | null;
  /** Null only for the remainder of a chain that has no SDK total. */
  tokens: TokenCount | null;
  exact: boolean;
  /** An estimate: the SDK's per-model `costUSD` split by weighted tokens. Null when the chain has no SDK total or the row's model is not in it. */
  costUsd: number | null;
  toolUseId: string | null;
  /** The stage eval's verdict for this handoff (src/lib/evalsrecord.ts verdictOf); null for the orchestrator, an ungraded agent, or no record. */
  eval: 'pass' | 'repaired' | 'unresolved' | 'failed' | null;
  evalIssues: EvalIssue[];
}

/** A chain that ended with a result frame: the SDK's own total, and whether the chain's rows add up to it. */
export interface ChainTotal {
  /** The lap of the chain's last attempt, where its remainder row sits. */
  lap: number;
  /** How many attempts the chain holds; the SDK's total covers all of them. */
  attempts: number;
  /** The SDK's `modelUsage`, summed over models. */
  sdkTotal: TokenCount;
  /** Every row of the chain, remainder included, summed. */
  rowsTotal: TokenCount;
  /** True when the two are the same, count for count. False means a row holds more than the SDK reports in all. */
  reconciled: boolean;
}

export interface RunSessions {
  rows: SessionRow[];
  /** One entry per chain that has an SDK total, in order. */
  chains: ChainTotal[];
  /** Per chain the SDK's `modelUsage`, else the chain's rows; summed over chains. */
  total: TokenCount;
  /** The SDK's own cost of each chain, summed; null when any chain has no result frame. */
  costUsd: number | null;
  /** True when some chain has no SDK total, so its remainder is unknown. */
  partial: boolean;
  handoffs: number;
  /** The orchestrator rows' weighted tokens over the weighted total; null when no attempt recorded an orchestrator. */
  orchestratorShare: number | null;
}

/**
 * A chain is an attempt plus every later attempt that resumed its session. The
 * SDK's `modelUsage` and `total_cost_usd` carry on across a resume, so a chain
 * has one total — its last attempt's — and adding attempts would count the
 * earlier ones twice.
 */
function chainsOf(phases: PhaseRecord[]): PhaseRecord[][] {
  const chains: PhaseRecord[][] = [];
  for (const p of phases) {
    const current = chains[chains.length - 1];
    if (p.resumed === true && current) current.push(p);
    else chains.push([p]);
  }
  return chains;
}

const modelTokens = (u: Record<string, unknown>): TokenCount => ({
  input: count(u.inputTokens), output: count(u.outputTokens),
  cacheRead: count(u.cacheReadInputTokens), cacheWrite: count(u.cacheCreationInputTokens),
});

/** The `modelUsage` entries of an attempt, or null when it recorded none. */
function modelEntries(p: PhaseRecord): Array<[string, Record<string, unknown>]> | null {
  const entries = Object.entries(p.modelUsage ?? {})
    .filter((e): e is [string, Record<string, unknown>] => !!e[1] && typeof e[1] === 'object');
  return entries.length > 0 ? entries : null;
}

/** The `modelUsage` key a row's model belongs to: the same name, else one that starts with the other (`claude-x` and `claude-x[1m]`). */
function keyFor(model: string, keys: string[]): string | null {
  if (!model) return null;
  return keys.find((k) => k === model) ?? keys.find((k) => k.startsWith(model) || model.startsWith(k)) ?? null;
}

function attemptRows(p: PhaseRecord): SessionRow[] {
  const rows: SessionRow[] = [];
  const o = p.orchestrator;
  if (o) {
    rows.push({
      lap: p.lap, kind: 'orchestrator', n: null, label: 'orchestrator', description: '', model: o.model, status: p.status,
      startedAt: p.startedAt ?? null,
      durationMs: p.startedAt !== undefined && p.endedAt !== undefined ? Math.max(0, p.endedAt - p.startedAt) : null,
      turns: o.turns, toolUses: null, tokens: o.tokens, exact: o.exact, costUsd: null, toolUseId: null, eval: null, evalIssues: [],
    });
  }
  for (const h of p.handoffs ?? []) {
    rows.push({
      lap: p.lap, kind: 'handoff', n: h.n, label: h.agent, description: h.description, model: h.model, status: h.status,
      startedAt: h.startedAt, durationMs: h.durationMs, turns: h.turns, toolUses: h.toolUses, tokens: h.tokens, exact: h.exact,
      costUsd: null, toolUseId: h.toolUseId, eval: null, evalIssues: [],
    });
  }
  return rows;
}

/**
 * Split each model's SDK cost across the rows that ran on it and that model's
 * part of the remainder, in proportion to weighted tokens. A model no row ran
 * on goes whole to the remainder; a row whose model the SDK does not name
 * keeps a null cost. Every weight of zero sends the cost to the remainder, so
 * no cost is ever NaN.
 */
function splitCost(entries: Array<[string, Record<string, unknown>]>, rows: SessionRow[], other: SessionRow): void {
  const keys = entries.map(([k]) => k);
  const keyOf = new Map(rows.map((r) => [r, keyFor(r.model, keys)]));
  let otherCost = 0;
  for (const [key, u] of entries) {
    const cost = count(u.costUSD);
    const mine = rows.filter((r) => keyOf.get(r) === key);
    const used = mine.reduce((t, r) => addTokens(t, r.tokens ?? zeroTokens()), zeroTokens());
    const otherWeight = weighted(subtractFloored(modelTokens(u), used));
    const whole = mine.reduce((n, r) => n + weighted(r.tokens ?? zeroTokens()), 0) + otherWeight;
    for (const r of mine) r.costUsd = (r.costUsd ?? 0) + (whole > 0 ? cost * weighted(r.tokens ?? zeroTokens()) / whole : 0);
    otherCost += whole > 0 ? cost * otherWeight / whole : cost;
  }
  other.costUsd = otherCost;
}

/**
 * Every session of a run, as rows that add up to the SDK's own total.
 *
 * Per chain: when its last attempt has a result frame, the total is that
 * frame's `modelUsage` and the remainder — compaction, the CLI's helper calls —
 * is the total minus every row of the chain, floored at 0, shown once on the
 * last attempt. Otherwise the chain is partial: its total is its rows, its
 * remainder is unknown and nothing in it is costed.
 *
 * The rows are meant to add up to the SDK's total, and that has to be able to
 * fail visibly. When the rows of a chain hold more than its total in any
 * count, the remainder was floored rather than measured: it is not exact, and
 * the chain is reported as not reconciled, with both totals.
 */
export function runSessions(phases: PhaseRecord[]): RunSessions {
  const rows: SessionRow[] = [];
  const chains: ChainTotal[] = [];
  let total = zeroTokens();
  let costUsd: number | null = 0;
  let partial = false;
  for (const chain of chainsOf(phases)) {
    const last = chain[chain.length - 1]!;
    const chainRows = chain.flatMap(attemptRows);
    const used = chainRows.reduce((t, r) => addTokens(t, r.tokens ?? zeroTokens()), zeroTokens());
    const entries = modelEntries(last);
    const other: SessionRow = {
      lap: last.lap, kind: 'other', n: null, label: 'other', description: '', model: '', status: '',
      startedAt: null, durationMs: null, turns: null, toolUses: null, tokens: null, exact: false, costUsd: null, toolUseId: null, eval: null, evalIssues: [],
    };
    if (entries) {
      const chainTotal = entries.reduce((t, [, u]) => addTokens(t, modelTokens(u)), zeroTokens());
      const overrun = exceeds(used, chainTotal);
      other.tokens = subtractFloored(chainTotal, used);
      // A row counted from the tee is short on output, so what is left over is overstated by the same amount;
      // and rows that hold more than the total leave a remainder that was floored, not measured.
      other.exact = chainRows.every((r) => r.exact) && !overrun;
      chains.push({ lap: last.lap, attempts: chain.length, sdkTotal: chainTotal, rowsTotal: addTokens(used, other.tokens), reconciled: !overrun });
      splitCost(entries, chainRows, other);
      total = addTokens(total, chainTotal);
      if (costUsd !== null) costUsd += typeof last.costUsd === 'number' ? count(last.costUsd) : entries.reduce((n, [, u]) => n + count(u.costUSD), 0);
    } else {
      partial = true;
      costUsd = null;
      total = addTokens(total, used);
    }
    rows.push(...chainRows, other);
  }
  const orchestratorRows = rows.filter((r) => r.kind === 'orchestrator');
  const weightedTotal = weighted(total);
  return {
    rows, chains, total, costUsd, partial,
    handoffs: rows.filter((r) => r.kind === 'handoff').length,
    orchestratorShare: orchestratorRows.length > 0 && weightedTotal > 0
      ? orchestratorRows.reduce((n, r) => n + weighted(r.tokens ?? zeroTokens()), 0) / weightedTotal
      : null,
  };
}

/** An attempt with its telemetry measured from its tee when the journal has none yet and the tee exists. */
function measuredLive(p: PhaseRecord, dir: string): PhaseRecord {
  if (p.orchestrator) return p;
  const tee = join(dir, 'transcripts', `${p.phase}-lap${p.lap}.jsonl`);
  if (!existsSync(tee)) return p;
  return { ...p, ...attemptTelemetry(tee) };
}

export interface RunSummary {
  iid: number; title: string; status: string; runId: string; createdAt: number; durationMs: number;
  attempts: number; turns: number; tokens: number; costUsd: number; mrUrl: string | null; merged: boolean;
  live: boolean; archived: string | null;
  /** Dispatches across every attempt. */
  handoffs: number;
  /** See RunSessions.orchestratorShare. */
  orchestratorShare: number | null;
  /** The stage evals summed; 'unreadable' for a malformed record, null for none. */
  evals: EvalsSummary | 'unreadable' | null;
}

/** The run's eval record summed, read from its directory. */
export function evalsSummaryOf(dir: string): EvalsSummary | 'unreadable' | null {
  const rec = readEvals(dir);
  return rec === null || rec === 'unreadable' ? rec : summarise(rec.rounds);
}

/**
 * Input + output tokens of a run, counting each chain once: its SDK total, else
 * its session rows, else — a journal copied from the old harness, which has
 * neither — attemptTokens over its attempts.
 */
function runTokens(phases: PhaseRecord[]): number {
  return chainsOf(phases).reduce((n, chain) => {
    const s = runSessions(chain);
    const hasRows = s.rows.some((r) => r.kind !== 'other');
    if (s.partial && !hasRows) return n + chain.reduce((m, p) => m + attemptTokens(p), 0);
    return n + s.total.input + s.total.output;
  }, 0);
}

/** The SDK's cost of each chain — the last one its attempts recorded, since the figure carries on across a resume — summed. */
function runCost(phases: PhaseRecord[]): number {
  return chainsOf(phases).reduce((n, chain) => {
    const recorded = chain.filter((p) => typeof p.costUsd === 'number');
    return n + (recorded[recorded.length - 1]?.costUsd ?? 0);
  }, 0);
}

/**
 * One run, as the index row and the report header show it.
 *
 * Wall clock is `(stoppedAt ?? last endedAt) − createdAt`, and still ticking
 * only while the conductor that holds the run is alive. A run whose conductor
 * died before it recorded anything stops at the last moment the journal saw it
 * — the latest attempt start, else its creation — rather than growing forever.
 *
 * A finished run is read from the journal alone. While the run is `running`,
 * an attempt the journal has no telemetry for yet is measured from its tee
 * under `dir`, so the index and `npm run status` move while the run does.
 */
export function runSummary(j: RunJournal, dir: string, archived: string | null = null): RunSummary {
  const phases = j.status === 'running' ? (j.phases ?? []).map((p) => measuredLive(p, dir)) : j.phases ?? [];
  const live = (j.status === 'running' || j.status === 'claimed') && pidAlive(j.pid);
  const lastEnd = phases.reduce((m, p) => Math.max(m, p.endedAt ?? 0), 0);
  const lastSeen = phases.reduce((m, p) => Math.max(m, p.startedAt ?? 0), j.createdAt);
  const end = j.stoppedAt ?? (live ? Date.now() : lastEnd || lastSeen);
  const sessions = runSessions(phases);
  return {
    iid: j.iid, title: j.title ?? '', status: j.status, runId: j.runId, createdAt: j.createdAt,
    durationMs: Math.max(0, end - j.createdAt),
    attempts: phases.length,
    turns: phases.reduce((n, p) => n + (p.turns ?? 0), 0),
    tokens: runTokens(phases),
    costUsd: runCost(phases),
    mrUrl: j.mrUrl ?? null, merged: j.merged === true, live, archived,
    handoffs: sessions.handoffs, orchestratorShare: sessions.orchestratorShare,
    evals: evalsSummaryOf(dir),
  };
}

/**
 * Every run on this desk, live and archived, newest first.
 *
 * Archived runs are included because a re-run of a ticket moves the previous
 * run's directory aside (archiveRun), and the run you want to read is often the
 * one that was moved. An unreadable journal is skipped, never fatal.
 */
export function allRuns(): RunSummary[] {
  const out: RunSummary[] = [];
  const scan = (root: string, archived: boolean, keep: (name: string) => boolean): void => {
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) {
      if (!keep(name)) continue;
      const dir = join(root, name);
      const j = readJournalFrom(dir);
      if (j) out.push(runSummary(j, dir, archived ? name : null));
    }
  };
  scan(RUNS, false, (name) => /^\d+$/.test(name));
  scan(RUNS_ARCHIVE, true, () => true);
  return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** `45s`, `12m`, `3h05` — one spelling for every surface. */
export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

/** `950`, `12k`, `3.4M`. */
export function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}
