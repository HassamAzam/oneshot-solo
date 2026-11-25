/**
 * The run journal: `state/runs/<iid>/`.
 *
 * The whole of the conductor's state. There is no database: a run is its
 * `run.json` plus the pid written into it, and a claim is that pid still being
 * alive. Everything the dashboard, `npm run status` and the report show is read
 * back from this directory.
 *
 * Layout:
 *   state/runs/<iid>/run.json                     the journal (attempts, outcome)
 *   state/runs/<iid>/transcripts/ticket-lap<n>.jsonl   every SDK frame of attempt n
 *   state/runs/<iid>/artifacts/                   design, plan, cases.json, screenshots
 *
 * A ticket has ONE run directory, keyed by iid rather than by run id, because
 * that is what makes resumption a lookup instead of a search. A ticket that
 * comes back for a second run therefore has its finished directory moved aside
 * (`archiveRun`) rather than merged into — two runs' attempt records in one
 * journal would make every lap counter and every resume check lie.
 */
import {
  cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { RUNS_ARCHIVE, runDir, transcriptDir } from './config.js';

/** The four token counts of an API call, as the transcript's `usage` carries them. */
export interface TokenCount { input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * One dispatch the orchestrator made in an attempt, and what the agent it
 * started spent. Computed from the attempt's tee when the attempt ends.
 */
export interface HandoffRecord {
  /** Order of dispatch within the attempt, from 1. */
  n: number;
  toolUseId: string;
  /** The CLI's task id for the agent; '' when the dispatch was refused before it started. */
  agentId: string;
  /** The dispatch's `subagent_type`. */
  agent: string;
  /** The dispatch's short description. */
  description: string;
  /** The model the agent actually ran on. */
  model: string;
  status: 'completed' | 'failed' | 'stopped' | 'running';
  /** `ts` of the frame that carried the dispatch. */
  startedAt: number;
  /** `ts` of the dispatch's tool result; null while it has none. */
  endedAt: number | null;
  /** The agent's own clock from its notification; wall clock (to the last frame seen, if it never ended) when that is missing. */
  durationMs: number;
  /** API messages in the agent's transcript. */
  turns: number;
  toolUses: number;
  /** Summed from the agent's own transcript: the last usage snapshot per message id. */
  tokens: TokenCount;
  /** False when the tokens were summed from the tee's frames instead — complete on input, short on output. */
  exact: boolean;
  /** The CLI's `total_tokens`: the agent's context size at its last call. Not a spend. */
  contextTokens: number;
  /** Length of the dispatch prompt. */
  briefChars: number;
  /** Length of the agent's report, unwrapped from the CLI's hand-back text. */
  reportChars: number;
}

/** What the orchestrator's own main thread spent in an attempt. */
export interface OrchestratorUsage {
  /** Main-thread API messages in this attempt's tee. */
  turns: number;
  /** Summed from the main transcript, restricted to this attempt's message ids. */
  tokens: TokenCount;
  /** False when the main transcript could not be read and the tee's frames were summed instead. */
  exact: boolean;
  model: string;
}

/** One attempt at the ticket's single session. `lap` is the attempt number. */
export interface PhaseRecord {
  phase: 'ticket';
  lap: number;
  /**
   * 'infra' is a failure of the MACHINERY, not a verdict about the work: a
   * stalled stream, a session killed by a signal, a wall-clock timeout. It is
   * kept apart from 'failed' because it wants the opposite response — the
   * attempt never got to say anything, so it is simply re-attempted.
   */
  status: 'running' | 'ok' | 'failed' | 'infra' | 'parked' | 'aborted';
  startedAt: number;
  endedAt?: number;
  model?: string;
  turns?: number;
  sessionId?: string;
  error?: string;
  durationMs?: number;
  apiDurationMs?: number;
  costUsd?: number;
  /** Per-model tokens including subagents — the only complete usage figure. */
  modelUsage?: Record<string, unknown>;
  /** oneshot's pre-Solo journals carried one weighted token count per phase; read, never written. */
  weighted?: number;
  /** True when the attempt resumed the previous attempt's session. */
  resumed?: boolean;
  resultSubtype?: string;
  /** The orchestrator's own spend in this attempt (attemptTelemetry). */
  orchestrator?: OrchestratorUsage;
  /** Every dispatch of this attempt, in order (attemptTelemetry). */
  handoffs?: HandoffRecord[];
}

/** What a run's Google Drive folder holds (src/lib/drivesync.ts): the folder, and per file the id and the hash last uploaded. */
export interface DriveLedger {
  folderId?: string;
  folderName?: string;
  folderUrl?: string;
  shotsFolderId?: string;
  filesFolderId?: string;
  files: Record<string, { id: string; hash: string }>;
}

export interface RunJournal {
  runId: string;
  iid: number;
  /** repoKey(GITLAB_REPO_URL): iids are unique only within a project. */
  project: string;
  title: string;
  url: string;
  createdAt: number;
  status: 'claimed' | 'running' | 'done' | 'blocked' | 'aborted';
  /** The conductor that holds the claim — see isClaimed(). */
  pid?: number;
  branch?: string;
  worktree?: string;
  port?: number;
  mrIid?: number;
  mrUrl?: string;
  merged?: boolean;
  blockedWhy?: string;
  /** When the run reached its terminal status, whatever that status was. */
  stoppedAt?: number;
  /** The run ended at the open MR, handed to the team (src/ticket/finish.ts). Solo never merges. */
  handedOff?: boolean;
  /** Whether the hand-off's label swap (entry off, In Review on) went through; 'failed' keeps the watcher off the ticket. */
  handoffLabels?: 'ok' | 'failed';
  /** What the readiness check found at the hand-off — said in the note under "Look at this before merging". */
  handoffFindings?: string[];
  /** Set when the run was blocked because the API refused the session (src/ticket/session.ts classifyApiError). */
  stoppedBy?: 'api-error';
  /** Old runs only (comebacks were retired 2026-11-24): the run id this run carried on from. Read, never written. */
  continues?: string;
  /** Old runs only: how the earlier run ended. Read, never written. */
  earlier?: string;
  /** Old runs only: how many ledger entries were carried from the earlier run. Read, never written. */
  earlierEntries?: number;
  phases: PhaseRecord[];
  /** The ticket's Drive folder as last synced; absent until the first pass. */
  drive?: DriveLedger;
}

function journalPath(iid: number): string {
  return join(runDir(iid), 'run.json');
}

export function ensureRunDirs(iid: number): void {
  for (const d of ['', 'artifacts', 'transcripts']) {
    mkdirSync(d ? join(runDir(iid), d) : runDir(iid), { recursive: true });
  }
}

/** The journal in any run directory — a live one or an archived one. */
export function readJournalFrom(dir: string): RunJournal | null {
  const p = join(dir, 'run.json');
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')) as RunJournal; } catch { return null; }
}

export function readJournal(iid: number): RunJournal | null {
  return readJournalFrom(runDir(iid));
}

export function writeJournal(j: RunJournal): void {
  ensureRunDirs(j.iid);
  writeFileSync(journalPath(j.iid), `${JSON.stringify(j, null, 2)}\n`);
}

export function updateJournal(iid: number, patch: Partial<RunJournal>): RunJournal | null {
  const j = readJournal(iid);
  if (!j) return null;
  Object.assign(j, patch);
  writeJournal(j);
  return j;
}

/**
 * Record an attempt, replacing the record of the same (phase, lap) in place.
 *
 * An attempt is written twice — 'running' when it starts, its outcome when it
 * ends — so a conductor that dies mid-attempt still leaves a record behind,
 * and one that finishes leaves exactly one.
 */
export function recordPhase(iid: number, rec: PhaseRecord): void {
  const j = readJournal(iid);
  if (!j) return;
  const at = j.phases.findIndex((p) => p.phase === rec.phase && p.lap === rec.lap);
  if (at >= 0) j.phases[at] = rec;
  else j.phases.push(rec);
  writeJournal(j);
}

/** Where attempt `lap`'s SDK frames are teed. The name is what report.ts joins on. */
export function transcriptPath(iid: number, lap: number): string {
  return join(transcriptDir(iid), `ticket-lap${lap}.jsonl`);
}

/**
 * Whether a process with this pid exists. EPERM means it exists and belongs to
 * someone else, which still counts — a claim is about liveness, not ownership.
 */
export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A ticket is claimed while its journal says claimed/running AND that conductor is alive. */
export function isClaimed(iid: number): boolean {
  const j = readJournal(iid);
  return !!j && (j.status === 'claimed' || j.status === 'running') && pidAlive(j.pid);
}

/**
 * Move a finished run's whole directory — journal, transcripts, artifacts — to
 * state/runs-archive/<iid>-<runId>.
 *
 * Called when a ticket carrying a COMPLETED journal is claimed again — a
 * re-labelled ticket is a new run, not a continuation of the one that already
 * shipped. Nothing is deleted: the previous run is the record of what was
 * delivered last time, and the dashboard still renders it from there.
 */
export function archiveRun(iid: number, runId: string): string | null {
  const from = runDir(iid);
  if (!existsSync(from)) return null;
  mkdirSync(RUNS_ARCHIVE, { recursive: true });

  let to = join(RUNS_ARCHIVE, `${iid}-${runId}`);
  if (existsSync(to)) to = `${to}-${Date.now().toString(36)}`;

  try {
    renameSync(from, to);
  } catch {
    // Rename fails across filesystems, which state/ on an external volume is.
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
  return to;
}
