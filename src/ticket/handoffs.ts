/**
 * The record of what each dispatched agent was asked and what it answered, and
 * the digest a later session starts from.
 *
 * The conductor writes the ledger, not the model: one section per handoff with
 * the brief, the report and the facts the conductor appended (git, reviewers).
 * A session that begins after a retry, a returning ticket or a compaction has
 * lost the conversation, so it is handed a digest rendered from this file
 * instead of a summary the model wrote about itself.
 *
 * Briefs and reports are agent text, so every body line is indented four
 * spaces. The only un-indented lines in the file are then the ledger's own,
 * and text that looks like a heading (`## 3 · x · y`, `### Report`) cannot
 * start a new entry or section when the file is read back.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { log } from '../lib/log.js';
import { stripHandback } from '../lib/transcript.js';
import { artifactFiles, type AgentsConfig, type ArtifactFiles } from '../lib/config.js';
import { isImplementAgent, reviewersFor } from './roster.js';

/** One dispatch: the brief that went out, the report that came back, and what the conductor added. */
export interface LedgerEntry {
  n: number; agent: string; description: string; status: string;
  startedAt: number; endedAt: number;
  brief: string; report: string; facts: string;
}

const BODY_INDENT = '    ';
const ENTRY_HEADER = /^## (\d+) · (\S+) · (.*)$/;
const TIMES_LINE = /^(\S+) → (\S+) · (.*)$/;
const SECTION_HEADER = /^### (Brief|Report|Facts)$/;
const DEFAULT_ROUTING_LINES = 20;
const ROUTING_LINE = /^(?:(?:wrote|assumed|could not|verdict|evidence|migrations|commit|lint|tests|cases|pass|fail|pre-existing|mr):|step \d+ \||\[(?:BLOCKER|SUGGESTION|NITPICK)\])/i;
/** A reviewer's finding, by the severity tag that opens its line. */
export const FINDING_LINE = /^\[(BLOCKER|SUGGESTION|NITPICK)\]/i;
/** The one line a reviewer with nothing to report answers with. */
export const CLEAN_VERDICT = /^Clean [—-]/;
const NO_ROUTING_LINES = '(no routing lines in its report)';

const oneLine = (text: string): string => text.replace(/\s*[\r\n]\s*/g, ' ');

const isoOrEpoch = (ms: number): string => new Date(Number.isFinite(ms) ? ms : 0).toISOString();

const indented = (body: string): string => body.split('\n').map((line) => BODY_INDENT + line).join('\n');

const section = (title: string, body: string): string => `### ${title}\n${indented(body)}\n\n`;

/**
 * One ledger section. The header fields come from a model, so a line break in
 * the description or status becomes one space and whitespace in the agent name
 * becomes `-`: no field can start a line of its own or split the header. A time
 * that is not a number is written as the epoch rather than thrown on.
 */
export function renderEntry(e: LedgerEntry): string {
  const times = `${isoOrEpoch(e.startedAt)} → ${isoOrEpoch(e.endedAt)} · ${oneLine(e.status)}`;
  return `## ${e.n} · ${e.agent.trim().replace(/\s+/g, '-') || 'unknown'} · ${oneLine(e.description)}\n${times}\n\n`
    + section('Brief', e.brief) + section('Report', e.report) + (e.facts ? section('Facts', e.facts) : '');
}

type Body = 'brief' | 'report' | 'facts';

/** The entries of a ledger file, in file order. Lines outside an entry's indented bodies are ignored. */
export function parseLedger(text: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  const bodies = new Map<LedgerEntry, Record<Body, string[]>>();
  let current: LedgerEntry | undefined;
  let open: Body | undefined;
  let expectTimes = false;
  for (const line of text.split('\n')) {
    if (line.startsWith(BODY_INDENT)) {
      if (current && open) bodies.get(current)![open].push(line.slice(BODY_INDENT.length));
      continue;
    }
    const header = ENTRY_HEADER.exec(line);
    if (header) {
      current = { n: Number(header[1]), agent: header[2]!, description: header[3]!, status: '', startedAt: 0, endedAt: 0, brief: '', report: '', facts: '' };
      entries.push(current);
      bodies.set(current, { brief: [], report: [], facts: [] });
      open = undefined;
      expectTimes = true;
      continue;
    }
    if (!current) continue;
    if (expectTimes) {
      expectTimes = false;
      const times = TIMES_LINE.exec(line);
      if (times) {
        current.startedAt = Date.parse(times[1]!);
        current.endedAt = Date.parse(times[2]!);
        current.status = times[3]!;
      }
      continue;
    }
    const heading = SECTION_HEADER.exec(line);
    if (heading) open = heading[1]!.toLowerCase() as Body;
  }
  for (const entry of entries) {
    const lines = bodies.get(entry)!;
    entry.brief = lines.brief.join('\n');
    entry.report = lines.report.join('\n');
    entry.facts = lines.facts.join('\n');
  }
  return entries;
}

const STEP_LINE = /^step \d+ \|/i;

/**
 * The routing lines a digest keeps, and how many it left out. Only the first
 * `max` are kept, so a digest stays short however much an agent wrote — except
 * a plan's `step <n> |` lines, which are kept wherever they fall: a session
 * that starts from the digest implements exactly the steps it lists, and a
 * step cut off the end would simply never be built.
 */
function routed(report: string, max: number): { kept: string[]; dropped: number } {
  const all = report.split('\n').map((line) => line.trim()).filter((line) => ROUTING_LINE.test(line) || CLEAN_VERDICT.test(line));
  const kept = all.filter((line, at) => at < max || STEP_LINE.test(line));
  return { kept, dropped: all.length - kept.length };
}

/**
 * The lines of a report the orchestrator's rules act on (artifact paths,
 * commits, findings, verdicts, a reviewer's clean verdict, case results), trimmed and in order. Prose is
 * left out; so is anything past the first `max` lines that is not a plan step.
 */
export function routingLines(report: string, max = DEFAULT_ROUTING_LINES): string[] {
  return routed(report, max).kept;
}

const ENDED_CLEANLY = 'finished';

/** The run a ticket came back from: how it ended (`finished`, or why it stopped) and how many of the ledger's entries are its. */
export interface EarlierRun { how: string; entries: number }

/** The line a digest puts where the earlier run's entries end. */
function earlierMark(earlier: EarlierRun): string {
  const how = oneLine(earlier.how).trim();
  return how === ENDED_CLEANLY ? '— the earlier run finished here; its MR is open —' : `— the earlier run ended here: ${how} —`;
}

/**
 * The text a later session starts from: each handoff with the lines that
 * matter, then what is on disk and on the branch. Empty when there is no
 * handoff to report, so a fresh ticket gets no preamble.
 *
 * When the ticket came back from an earlier run, one line marks where that
 * run's entries end — after the last of them, or before the first entry when
 * none was carried. The mark sits in place rather than at the end because the
 * digest is rebuilt for every attempt: once this run has made handoffs of its
 * own, a session has to see that they come after the earlier run's end, or it
 * would start the comeback over.
 */
export function digestOf(entries: LedgerEntry[], disk: { artifacts: string[]; commits: string[] }, earlier?: EarlierRun): string {
  if (entries.length === 0) return '';
  const mark = earlier ? earlierMark(earlier) : undefined;
  const carried = earlier && Number.isFinite(earlier.entries) ? Math.min(Math.max(0, earlier.entries), entries.length) : 0;
  const lines = ['## Handoffs so far'];
  entries.forEach((e, at) => {
    if (mark !== undefined && at === carried) lines.push(mark);
    lines.push(`${e.n}. ${e.agent} — ${oneLine(e.description)} — ${e.status}`);
    const { kept, dropped } = routed(e.report, DEFAULT_ROUTING_LINES);
    const detail = [
      ...(kept.length > 0 ? kept : [NO_ROUTING_LINES]),
      ...(dropped > 0 ? [`… ${dropped} more line(s) in the ledger`] : []),
      ...e.facts.split('\n').filter(Boolean),
    ];
    for (const line of detail) lines.push(`   ${line}`);
  });
  if (mark !== undefined && carried === entries.length) lines.push(mark);
  lines.push(`On disk: ${disk.artifacts.length > 0 ? disk.artifacts.join(', ') : 'nothing yet'}`);
  lines.push(`Commits on the branch: ${disk.commits.length > 0 ? disk.commits.join(', ') : 'none'}`);
  lines.push('Carry on from here by your rules.');
  return lines.join('\n');
}

/** The entries of the ledger at `file`; none when it is missing or cannot be read. */
export function readLedger(file: string): LedgerEntry[] {
  try { return parseLedger(readFileSync(file, 'utf8')); } catch { return []; }
}

/** The run's artifacts in the order the digest lists them; the ticket file is always there and says nothing. */
const DIGEST_ARTIFACTS: Array<keyof ArtifactFiles> = ['repro', 'design', 'plan', 'cases', 'verify', 'result', 'ledger'];

/** Where a run's digest is read from, and the earlier run of the ticket when this run carries on from one. */
export interface DigestSource { artifactsDir: string; iid: number; worktree: string; base: string; earlier?: EarlierRun }

/**
 * The digest of a run as its files stand at the moment of the call: the
 * ledger, the artifacts on disk and the commits on the branch ahead of base.
 * Read fresh every time, because its two callers ask at different moments —
 * the run loop before an attempt starts, and a session whose context was
 * compacted part-way through, which needs the handoffs it has made since.
 */
export function runDigest(source: DigestSource): string {
  const files = artifactFiles(source.artifactsDir, source.iid);
  const entries = readLedger(files.ledger);
  // digestOf is empty without a handoff; git is not asked for a digest nobody will read.
  if (entries.length === 0) return '';
  const artifacts = DIGEST_ARTIFACTS.map((k) => files[k]).filter((f) => existsSync(f)).map((f) => basename(f));
  const commits = gitFacts(source.worktree, source.base).commitsSince(`origin/${source.base}`);
  return digestOf(entries, { artifacts, commits }, source.earlier);
}

/** What git says about the worktree. Every answer is empty when git cannot give it. */
export interface GitFacts {
  head(): string;
  commitsSince(rev: string): string[];
  filesChangedSince(rev: string): number;
  changedAgainstBase(): string[];
}

/** Git facts for a worktree, read by running git; a failed call logs and answers empty. */
export function gitFacts(worktree: string, base: string): GitFacts {
  const run = (...args: string[]): string => {
    try {
      return execFileSync('git', ['-C', worktree, ...args], { stdio: 'pipe' }).toString().trim();
    } catch (err) {
      log.warn('git could not answer', { worktree, args, error: err instanceof Error ? err.message : String(err) });
      return '';
    }
  };
  const lines = (text: string): string[] => text.split('\n').filter(Boolean);
  return {
    head: () => run('rev-parse', '--short', 'HEAD'),
    commitsSince: (rev) => lines(run('log', '--reverse', '--format=%h %s', `${rev}..HEAD`)),
    filesChangedSince: (rev) => lines(run('diff', '--name-only', `${rev}..HEAD`)).length,
    changedAgainstBase: () => lines(run('diff', '--name-only', `origin/${base}...HEAD`)),
  };
}

const NO_NEW_COMMIT = 'git: no new commit';

/**
 * The facts git adds to an agent's report: for an implement agent the commits
 * it made and how many files they touched, and whenever the branch differs from
 * its base, the reviewers that change calls for.
 */
export function afterFacts(agent: string, before: string | undefined, git: GitFacts, cfg: AgentsConfig): string {
  const lines: string[] = [];
  if (isImplementAgent(agent, cfg)) {
    const commits = before ? git.commitsSince(before) : [];
    if (commits.length === 0) lines.push(NO_NEW_COMMIT);
    else lines.push(...commits.map((commit) => `git: ${commit}`), `git: ${git.filesChangedSince(before!)} files changed`);
  }
  const changed = git.changedAgainstBase();
  if (changed.length > 0) lines.push(`reviewers: ${reviewersFor(changed, cfg).join(', ')}`);
  return lines.join('\n');
}

export interface HandoffDeps {
  facts: (agentType: string) => string;
  digest: () => string;
  cfg: AgentsConfig;
  git: GitFacts;
  ledgerPath: string;
  tee: (frame: Record<string, unknown>) => void;
  now?: () => number;
  /**
   * The stage eval (src/ticket/evals.ts): given the entry as it will be
   * written — numbered, with its git facts — answers the `eval:` lines to append
   * to the facts, recording the round as its side effect. Optional: with none,
   * nothing is graded.
   */
  grade?: (entry: LedgerEntry, toolUseId: string) => string[];
}

export interface HandoffHooks {
  onDispatch(toolUseId: string, input: Record<string, unknown>): void;
  onReport(toolUseId: string, response: unknown): string;
  /** The dispatch's tool call errored: it goes on record as `failed`, the error as its report. Answers with its facts. */
  onFailure(toolUseId: string, error: string): string;
  /** Every dispatch that never came back goes on record as `interrupted`. Called once, when the session's stream has ended. */
  flush(): void;
  onAgentStart(agentType: string): string;
  onAgentStop(agentId: string, agentType: string, transcriptPath: string): void;
  onSessionStart(source: string): string;
  noteTranscript(path: string | undefined): void;
}

const STATUS_FAILED = 'failed';
const STATUS_INTERRUPTED = 'interrupted';

interface Dispatched { agent: string; implement: boolean; description: string; brief: string; startedAt: number; head: string | undefined }

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const reportOf = (response: unknown): { report: string; status: string } => {
  if (typeof response === 'string') return { report: stripHandback(response), status: 'unknown' };
  const body = (response ?? {}) as { status?: unknown; content?: unknown };
  const blocks = Array.isArray(body.content) ? (body.content as Array<{ type?: unknown; text?: unknown }>) : [];
  const joined = blocks.filter((block) => block?.type === 'text').map((block) => text(block.text)).join('\n');
  return { report: stripHandback(joined), status: text(body.status) || 'unknown' };
};

const nextNumber = (ledgerPath: string): number => {
  try {
    return Math.max(0, ...parseLedger(readFileSync(ledgerPath, 'utf8')).map((e) => e.n)) + 1;
  } catch {
    return 1;
  }
};

/**
 * The conductor's side of a handoff, with no model involved: remember the brief
 * and the git head at dispatch; at return work out what git says happened,
 * append the handoff to the ledger and hand the facts back to be read with the
 * report. A callback never throws — a failed write or git call is logged and
 * the callback carries on with what it has.
 *
 * Every dispatch that started ends up on record, however it ended: `completed`
 * (or whatever status its response carried) when a report came back, `failed`
 * when the tool call errored, `interrupted` when the session ended first. An
 * agent cut off after it committed has still committed, and the session that
 * picks the run up can only know that from the entry's `git:` lines.
 *
 * One answer is never left empty: when the facts for an implement agent cannot
 * be computed they read `git: no new commit`. The orchestrator moves on from a
 * step when it sees a commit, so "unknown" has to read as the step not being
 * done, which it retries, rather than as nothing at all.
 */
export function handoffHooks(deps: HandoffDeps): HandoffHooks {
  const now = deps.now ?? Date.now;
  const dispatched = new Map<string, Dispatched>();
  const sessionTranscripts = new Set<string>();
  const tee = (frame: Record<string, unknown>): void => {
    try { deps.tee(frame); } catch (err) { log.warn('could not tee a transcript path', { error: String(err) }); }
  };
  const headAt = (agent: string): string | undefined => {
    try { return deps.git.head(); } catch (err) { log.warn('could not read the head at dispatch', { agent, error: String(err) }); return undefined; }
  };
  const factsAfter = (sent: Dispatched): string => {
    try {
      return afterFacts(sent.agent, sent.head, deps.git, deps.cfg);
    } catch (err) {
      log.warn('could not work out the facts after a handoff', { agent: sent.agent, error: String(err) });
      return sent.implement ? NO_NEW_COMMIT : '';
    }
  };
  /** Appends the handoff to the ledger and answers with its facts, whether or not the append worked. */
  const record = (sent: Dispatched, status: string, report: string, toolUseId = ''): string => {
    const entry: LedgerEntry = { n: nextNumber(deps.ledgerPath), agent: sent.agent, description: sent.description, status,
      startedAt: sent.startedAt, endedAt: now(), brief: sent.brief, report, facts: factsAfter(sent) };
    let graded: string[] = [];
    try { graded = deps.grade?.(entry, toolUseId) ?? []; } catch (err) { log.warn('could not grade a handoff', { agent: sent.agent, error: String(err) }); }
    const facts = [entry.facts, ...graded].filter(Boolean).join('\n');
    try {
      appendFileSync(deps.ledgerPath, renderEntry({ ...entry, facts }));
    } catch (err) {
      log.warn('could not record a handoff', { agent: sent.agent, error: String(err) });
    }
    return facts;
  };
  return {
    onDispatch(toolUseId, input) {
      try {
        const agent = text(input.subagent_type);
        const implement = isImplementAgent(agent, deps.cfg);
        dispatched.set(toolUseId, {
          agent, implement, description: text(input.description), brief: text(input.prompt), startedAt: now(),
          head: implement ? headAt(agent) : undefined,
        });
      } catch (err) {
        log.warn('could not note a dispatch', { toolUseId, error: String(err) });
      }
    },
    onReport(toolUseId, response) {
      const sent = dispatched.get(toolUseId);
      if (!sent) return '';
      dispatched.delete(toolUseId);
      let back = { report: '', status: 'unknown' };
      try { back = reportOf(response); } catch (err) { log.warn('could not read a handoff\'s report', { toolUseId, error: String(err) }); }
      return record(sent, back.status, back.report, toolUseId);
    },
    onFailure(toolUseId, error) {
      const sent = dispatched.get(toolUseId);
      if (!sent) return '';
      dispatched.delete(toolUseId);
      return record(sent, STATUS_FAILED, text(error).trimEnd(), toolUseId);
    },
    flush() {
      const open = [...dispatched.values()];
      dispatched.clear();
      for (const sent of open) record(sent, STATUS_INTERRUPTED, '');
    },
    onAgentStart(agentType) {
      try { return deps.facts(agentType); } catch (err) { log.warn('could not read agent facts', { agentType, error: String(err) }); return ''; }
    },
    onAgentStop(agentId, agentType, transcriptPath) {
      tee({ type: 'oneshot', subtype: 'agent_transcript', agent_id: agentId, agent_type: agentType, path: transcriptPath });
    },
    onSessionStart(source) {
      if (source !== 'compact') return '';
      try { return deps.digest(); } catch (err) { log.warn('could not render the digest', { error: String(err) }); return ''; }
    },
    noteTranscript(path) {
      if (!path || sessionTranscripts.has(path)) return;
      sessionTranscripts.add(path);
      tee({ type: 'oneshot', subtype: 'session_transcript', path });
    },
  };
}
