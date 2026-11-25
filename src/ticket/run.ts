/**
 * One ticket, end to end: claim → prepare → session → outcome → finish
 * (spec §5.2–§5.4).
 *
 * The claim is run.json `{status:'claimed', pid}` and nothing else; a ticket
 * whose conductor died is resumed from that journal, keeping its run id, its
 * branch, its worktree and its attempt history. The session runs at most
 * MAX_INFRA_ATTEMPTS times per invocation, and only an infra death (the
 * machinery, not the work) earns another attempt — resumed from the dead
 * attempt's session when it left an id.
 *
 * The orchestrator never sees the ticket; its agents read it from the run's
 * artifacts dir, so the ticket file is rewritten before every attempt. Every
 * attempt also starts from a digest of the handoff ledger — what was dispatched,
 * what came back, what is on disk and on the branch — so an infra retry, or a
 * session with nothing to resume, knows what already happened.
 *
 * Every new run starts from scratch. A ticket that comes back after an earlier
 * run ended — blocked, or handed off and re-labelled — gets a fresh branch cut
 * from base and empty artifacts; the earlier run's branch and MR are left as
 * they are, and whatever the ticket says about them is background for the
 * agents to read (prompt.ts FRESH_START_RULE). Only the same run, interrupted
 * (aborted, or its conductor died), resumes where it was.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  PROJECT_TARGET, operatorName, appPort, artifactDir, artifactFiles, projectConfig, sessionModel,
} from '../lib/config.js';
import { addIssueNote, deleteIssueNote, getIssue, issueUrl, resolvedProjectId } from '../lib/gitlab.js';
import { claimNoteBody, foreignOwner, settleMs, type Claim } from '../lib/claims.js';
import {
  archiveRun, ensureRunDirs, pidAlive, readJournal, recordPhase, transcriptPath, updateJournal, writeJournal,
  type HandoffRecord, type OrchestratorUsage, type RunJournal, type TokenCount,
} from '../lib/journal.js';
import { attemptTelemetry, fmtDuration, fmtTokens } from '../lib/telemetry.js';
import { branchExists, detachTrackedClaude, leaseWorktree, reapWorktree, type Lease } from '../lib/worktrees.js';
import { assertComposed, ensureClaudeDir } from '../lib/claudedir.js';
import { startRunApp } from '../lib/appserver.js';
import { syncDrive } from '../lib/drivesync.js';
import { fetchTicket } from '../lib/ticket.js';
import { branchFor, newRunId, worktreeName } from '../lib/ids.js';
import { log } from '../lib/log.js';
import { runSession, type SessionInput, type SessionOutput } from './session.js';
import { runDigest, type DigestSource } from './handoffs.js';
import { ticketFileText } from './prompt.js';
import { classify, type Outcome } from './outcome.js';
import { finish } from './finish.js';

/** Attempts per invocation; only an infra death is re-attempted. */
export const MAX_INFRA_ATTEMPTS = 2;

/**
 * How long a blocked ticket is left alone. A human who re-labels it right away
 * has usually not changed anything yet, and a re-run would reproduce the block.
 */
export const CLAIM_COOLDOWN_MS = 30 * 60_000;

/** classify()'s reason when GitLab could not be asked about the MR — a blip, not a verdict. */
const LOOKUP_FAILED = 'could not look up the merge request';
const LOOKUP_RETRIES = 3;
const LOOKUP_RETRY_MS = 20_000;

/**
 * Everything an attempt needs except which attempt it is and its digest, which
 * is rebuilt per attempt.
 */
export type AttemptContext = Omit<SessionInput, 'lap' | 'previousAttempt' | 'digest'>;

/** What happens around each attempt: the ticket on disk and the digest before it, the telemetry after. */
export interface AttemptPrep {
  writeTicket(ctx: AttemptContext): void;
  digest(ctx: AttemptContext): string;
  telemetry(iid: number, lap: number): { orchestrator: OrchestratorUsage; handoffs: HandoffRecord[] };
}

const digestSource = (ctx: AttemptContext): DigestSource =>
  ({ artifactsDir: artifactDir(ctx.iid), iid: ctx.iid, worktree: ctx.worktree, base: projectConfig().branches.base });

const REAL_PREP: AttemptPrep = {
  writeTicket: (ctx) => {
    const dir = artifactDir(ctx.iid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(artifactFiles(dir, ctx.iid).ticket, ticketFileText(ctx.ticket));
  },
  digest: (ctx) => runDigest(digestSource(ctx)),
  telemetry: (iid, lap) => attemptTelemetry(transcriptPath(iid, lap)),
};

const zeroTokens = (): TokenCount => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** Preparing or measuring an attempt never fails it: a step that throws is a warning and its empty answer. */
function safely<T>(iid: number, what: string, step: () => T, empty: T): T {
  try {
    return step();
  } catch (err) {
    log.warn(`#${iid} could not ${what} — carrying on without it`, { error: (err as Error)?.message ?? String(err) });
    return empty;
  }
}

function tokensLine(t: TokenCount, exact: boolean): string {
  const counts = `in ${fmtTokens(t.input)} · out ${fmtTokens(t.output)} · cache read ${fmtTokens(t.cacheRead)} · cache write ${fmtTokens(t.cacheWrite)}`;
  return exact ? counts : `${counts} (estimated)`;
}

/** One console line per session of the attempt: the orchestrator, then each handoff in order. */
function logTelemetry(iid: number, lap: number, orchestratorMs: number, tel: { orchestrator: OrchestratorUsage; handoffs: HandoffRecord[] }): void {
  const o = tel.orchestrator;
  log.info(`#${iid} attempt ${lap} orchestrator ${o.model || '?'} ${fmtDuration(orchestratorMs)} ${tokensLine(o.tokens, o.exact)}`);
  for (const h of tel.handoffs) {
    log.info(`#${iid} attempt ${lap} handoff ${h.n} ${h.agent} ${h.model || '?'} ${fmtDuration(h.durationMs)} ${tokensLine(h.tokens, h.exact)}`);
  }
}

export type ClaimDecision = 'fresh' | 'resume' | 'refuse';

/**
 * What an existing journal means for a new claim.
 *
 * A live conductor's claim, and a block younger than the cooldown, are
 * refused. A run that stopped without finishing — aborted (Ctrl-C, a quota
 * park), or claimed/running under a conductor that is gone — is resumed. A
 * finished run (done, or blocked past the cooldown) makes way for a fresh one.
 *
 * `force` is an operator naming the ticket (`--ticket <iid>`): the cooldown
 * exists to stop the scan re-claiming a block nobody has looked at, and an
 * explicit run is somebody having looked. It bypasses the cooldown only — a
 * claim held by a live conductor is refused regardless.
 */
export function decideClaim(existing: RunJournal | null, opts: { force?: boolean } = {}): ClaimDecision {
  if (!existing) return 'fresh';
  if (existing.status === 'claimed' || existing.status === 'running') return pidAlive(existing.pid) ? 'refuse' : 'resume';
  if (existing.status === 'aborted') return 'resume';
  if (existing.status === 'blocked' && !opts.force && Date.now() - (existing.stoppedAt ?? 0) < CLAIM_COOLDOWN_MS) return 'refuse';
  return 'fresh';
}

function refusal(j: RunJournal): string {
  if (j.status === 'blocked') {
    const left = Math.ceil((CLAIM_COOLDOWN_MS - (Date.now() - (j.stoppedAt ?? 0))) / 60_000);
    return `blocked ${Math.round((Date.now() - (j.stoppedAt ?? 0)) / 60_000)} min ago — re-claimable in ${left} min`;
  }
  return `${j.status} by live pid ${j.pid}`;
}

/**
 * The worktree's `.claude` must be the composed one when a session starts in
 * it. A session runs for hours, and one `git checkout -- .` or `git clean`
 * puts the work repo's committed `.claude` back (or none at all) — so this is
 * asserted before every attempt, not only at the lease. A worktree that does
 * not exist is left to the spawn to report.
 */
function recompose(iid: number, worktree: string): void {
  if (!existsSync(worktree)) return;
  const foreign = assertComposed(worktree);
  if (!foreign.length) return;
  log.warn(`#${iid} .claude drifted from the composition (${foreign.slice(0, 5).join(', ')}) — recomposing`);
  detachTrackedClaude(worktree);
  ensureClaudeDir(worktree);
}

/**
 * Run the session, re-attempting an infra death once per invocation. Every
 * attempt is recorded twice — 'running' at the start, its outcome at the end —
 * so a conductor that dies mid-attempt still leaves the attempt on record.
 * `startLap` continues a resumed run's numbering; `ctx.resume` is the session
 * the first attempt continues. Before each attempt the ticket file is
 * rewritten and the ledger's digest rebuilt; after it, the attempt's
 * per-session telemetry goes into its record and onto the console.
 */
export async function attemptLoop(
  ctx: AttemptContext, run: typeof runSession = runSession, startLap = 0, prep: AttemptPrep = REAL_PREP,
): Promise<SessionOutput> {
  let lap = startLap;
  let resume = ctx.resume;
  for (;;) {
    recompose(ctx.iid, ctx.worktree);
    safely(ctx.iid, 'write the ticket file', () => prep.writeTicket(ctx), undefined);
    const digest = safely(ctx.iid, 'build the handoff digest', () => prep.digest(ctx), '');
    const startedAt = Date.now();
    const resumed = !!resume;
    recordPhase(ctx.iid, { phase: 'ticket', lap, status: 'running', startedAt, model: sessionModel(), resumed });
    const out = await run({ ...ctx, lap, resume, previousAttempt: lap > 0, digest });
    const endedAt = Date.now();
    const tel = safely(ctx.iid, 'read the attempt\'s telemetry', () => prep.telemetry(ctx.iid, lap), {
      orchestrator: { turns: 0, tokens: zeroTokens(), exact: false, model: '' }, handoffs: [],
    });
    recordPhase(ctx.iid, {
      phase: 'ticket', lap, status: out.status, startedAt, endedAt, model: sessionModel(),
      turns: out.turns, sessionId: out.sessionId, error: out.error, durationMs: out.durationMs, apiDurationMs: out.apiDurationMs,
      costUsd: out.costUsd, modelUsage: out.modelUsage, resumed, resultSubtype: out.resultSubtype,
      orchestrator: tel.orchestrator, handoffs: tel.handoffs,
    });
    safely(ctx.iid, 'log the attempt\'s telemetry', () => logTelemetry(ctx.iid, lap, out.durationMs ?? endedAt - startedAt, tel), undefined);
    // A refused request fails the same way every time: never another attempt.
    if (out.apiError || out.status !== 'infra' || lap + 1 - startLap >= MAX_INFRA_ATTEMPTS) return out;
    resume = out.sessionId;
    lap += 1;
    log.warn(`#${ctx.iid} attempt ${lap - 1} died (${out.error ?? 'infra'}) — retrying as attempt ${lap}${resume ? ' with resume' : ''}`);
  }
}

export interface OutcomeDeps {
  classify: typeof classify;
  sleep: (ms: number) => Promise<void>;
}

const REAL_OUTCOME: OutcomeDeps = { classify, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * The session's outcome, with two things classify() cannot know.
 *
 * A `parked` session hit the subscription limit and has already parked the
 * conductor: that is a pause, not a verdict, so it ends `aborted` — no label,
 * no note — and the ticket resumes once the park lifts. And a failed MR lookup
 * after a finished session is GitLab being briefly unreachable, so it is asked
 * again before it is allowed to put the ticket in front of a human.
 */
export async function outcomeOf(
  out: SessionOutput, branch: string, iid: number, deps: OutcomeDeps = REAL_OUTCOME, signal?: AbortSignal,
): Promise<Outcome> {
  if (out.status === 'parked') {
    log.warn(`#${iid} parked for quota — resumes when the park lifts`);
    return { kind: 'aborted' };
  }
  // The API refused the session. The machine's problem pauses the worker and
  // leaves the ticket resumable; the ticket's own blocks it.
  if (out.apiError) {
    const why = `the API refused the session: ${out.apiError.message}`;
    return out.apiError.scope === 'machine' ? { kind: 'aborted', pause: why } : { kind: 'blocked', why, apiError: true };
  }
  let o = await deps.classify(out, branch, iid);
  for (let i = 1; i <= LOOKUP_RETRIES && o.kind === 'blocked' && o.why.startsWith(LOOKUP_FAILED); i += 1) {
    // Shutting down mid-wait: stop asking, and leave the run resumable rather
    // than in front of a human over a blip.
    if (signal?.aborted) return { kind: 'aborted' };
    log.warn(`#${iid} ${o.why.slice(0, 120)} — asking again in ${LOOKUP_RETRY_MS / 1000}s (${i}/${LOOKUP_RETRIES})`);
    await deps.sleep(LOOKUP_RETRY_MS);
    o = await deps.classify(out, branch, iid);
  }
  return o;
}

/** One line for the journal and the note: git's own `fatal:` line when there is one, else the first. */
function oneLine(err: unknown): string {
  const lines = String((err as Error)?.message ?? err).split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? 'unknown error').slice(0, 300);
}

export interface LeaseDeps {
  leaseWorktree: typeof leaseWorktree;
  reapWorktree: typeof reapWorktree;
  exists: (path: string) => boolean;
  /** Whether a branch of that name exists locally or on GitLab. */
  branchExists: (branch: string) => boolean;
}

const REAL_LEASE: LeaseDeps = { leaseWorktree, reapWorktree, exists: existsSync, branchExists };

/** `<branch>-<the run id's first 6 after "r-">`: a name no earlier run of the ticket used. */
function suffixed(branch: string, runId: string): string {
  return `${branch}-${runId.replace(/^r-/, '').slice(0, 6)}`;
}

/**
 * The worktree and branch a claim runs in.
 *
 * - A resumed run is the same run, interrupted: it re-attaches through
 *   leaseWorktree under its recorded branch and worktree name, so it is
 *   re-seeded and its identity re-pinned like any lease.
 * - Any other claim starts from scratch. The earlier run's worktree, if it is
 *   still on disk, is reaped (its branch is kept, locally and on GitLab — it is
 *   pushed work under an MR the team may still be reading), and a fresh lease
 *   is cut from base on the title's branch — run-stamped whenever an earlier
 *   run exists or a branch of that name already exists here or on GitLab, so a
 *   new run never lands on old commits and a push is never refused as
 *   non-fast-forward.
 */
export async function leaseFor(
  iid: number, runId: string, title: string, existing: RunJournal | null, resuming: boolean, deps: LeaseDeps = REAL_LEASE,
): Promise<Lease> {
  if (resuming && existing?.branch) {
    return deps.leaseWorktree(runId, existing.branch, existing.worktree ? basename(existing.worktree) : worktreeName(iid, runId));
  }
  if (existing?.worktree && deps.exists(existing.worktree)) deps.reapWorktree(existing.worktree, existing.runId);
  const titled = branchFor(projectConfig().branches.prefix, iid, title);
  const branch = existing || deps.branchExists(titled) ? suffixed(titled, runId) : titled;
  if (branch !== titled) log.info(`#${iid} starts from scratch on ${branch}, cut from base`);
  return deps.leaseWorktree(runId, branch, worktreeName(iid, runId));
}

/** The latest session id the journal recorded, for resuming its conversation. */
function lastSessionId(j: RunJournal): string | undefined {
  return [...j.phases].reverse().find((p) => p.sessionId)?.sessionId;
}

export interface ClaimDeps {
  foreignOwner: (iid: number, mine: string | null) => Promise<{ claim: Claim | null; unknown: boolean }>;
  addIssueNote: (iid: number, body: string) => Promise<{ ok: boolean; data?: { id: number } | null }>;
  deleteIssueNote: (iid: number, noteId: number) => Promise<{ ok: boolean }>;
  /** The settle wait after posting a claim, before the re-read. */
  sleep: (ms: number) => Promise<void>;
}
const REAL_CLAIM: ClaimDeps = {
  foreignOwner, addIssueNote, deleteIssueNote,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export type ClaimResult =
  | { refused: string }
  | { runId: string; resuming: true; existing: RunJournal }
  | { runId: string; resuming: false; existing: RunJournal | null };

/**
 * The claim: this desk's journal, then the ticket's own notes.
 *
 * The journal decides fresh / resume / refuse (decideClaim). Then the ticket's
 * comments are read for another conductor's live claim — the one state every
 * conductor on the project shares — and notes that cannot be read are "cannot
 * tell", not "nobody's": the ticket is left alone until the next tick. A
 * fresh claim posts the claim note in oneshot's format so the other conductor
 * sees it, then waits a settle interval and reads again: two conductors that
 * ticked within the same seconds both saw nobody and both posted, and the rule
 * is that the OLDER note owns the ticket. The loser deletes its note, marks its
 * journal aborted and stands down. A resume is the same run and posts nothing.
 */
export async function claimTicket(
  iid: number, title: string, opts: { force?: boolean } = {}, deps: ClaimDeps = REAL_CLAIM,
): Promise<ClaimResult> {
  const existing = readJournal(iid);
  const decision = decideClaim(existing, { force: opts.force });
  if (decision === 'refuse') return { refused: refusal(existing!) };

  const owner = await deps.foreignOwner(iid, existing?.runId ?? null);
  if (owner.unknown) return { refused: 'claims unreadable — GitLab did not answer; will retry next tick' };
  if (owner.claim) return { refused: `claimed by run ${owner.claim.runId} (another conductor${owner.claim.author ? `, ${owner.claim.author}` : ''})` };

  ensureRunDirs(iid);
  if (decision === 'resume' && existing !== null) {
    writeJournal({
      ...existing, status: 'claimed', pid: process.pid, stoppedAt: undefined,
      // An attempt still 'running' belonged to the conductor that died.
      phases: existing.phases.map((p) => (p.status === 'running' ? { ...p, status: 'aborted' as const } : p)),
    });
    log.phase(`#${iid} resuming run ${existing.runId} at attempt ${existing.phases.length}  ${title.slice(0, 60)}`);
    return { runId: existing.runId, resuming: true, existing };
  }
  const runId = newRunId();
  if (existing) archiveRun(iid, existing.runId);
  writeJournal({ runId, iid, project: PROJECT_TARGET, title, url: issueUrl(iid), createdAt: Date.now(), status: 'claimed', pid: process.pid, phases: [] });
  log.phase(`#${iid} claimed as run ${runId}  ${title.slice(0, 60)}`);
  const posted = await deps.addIssueNote(iid, claimNoteBody(runId, operatorName()));
  if (!posted.ok) log.warn(`#${iid} claim note not posted — another conductor cannot see this claim`);
  await deps.sleep(settleMs());
  const settled = await deps.foreignOwner(iid, runId);
  if (settled.claim) {
    if (posted.data?.id) await deps.deleteIssueNote(iid, posted.data.id);
    updateJournal(iid, { status: 'aborted', stoppedAt: Date.now() });
    return { refused: `claimed by run ${settled.claim.runId} (another conductor) within the settle window — stood down` };
  }
  return { runId, resuming: false, existing };
}

/**
 * Claim, prepare, run and finish one ticket. Returns the journal's final
 * status — or, when the ticket was not claimed, the status that stopped it.
 * `opts.signal` is the conductor's shutdown: it reaches the session, which
 * then ends `aborted` and stays resumable. `opts.force` is `--ticket`: it
 * bypasses the blocked cooldown (decideClaim).
 *
 * A fresh claim archives the earlier run's directory and starts from scratch
 * (leaseFor); nothing of the earlier run is carried into this one.
 */
export async function runTicket(iid: number, opts: RunOpts = {}): Promise<RunTicketResult> {
  return runTicketWith(REAL_RUN, iid, opts);
}

export type RunOpts = { signal?: AbortSignal; force?: boolean };

/**
 * How a runTicket call ended. `claimed` says whether this call held the ticket
 * at all — a refused claim reports the old journal's status, which may well be
 * `aborted`, and must not be mistaken for this run's. `retry` marks a ticket
 * that could not even be read because GitLab did not answer (network, 5xx):
 * asked again later, it may run. A 404 or a refusal is no retry.
 */
export interface RunTicketResult { status: RunJournal['status']; claimed: boolean; retry?: true }

export interface RunDeps {
  getIssue: (iid: number) => Promise<{ ok: boolean; kind?: string; status?: number; data?: { title: string } | null }>;
  claimTicket: (iid: number, title: string, opts: { force?: boolean }) => Promise<ClaimResult>;
  /** Everything after the claim: prepare, run the session, finish; resolves to the journal's final status. */
  runClaimed: (iid: number, claimed: Exclude<ClaimResult, { refused: string }>, opts: RunOpts) => Promise<RunJournal['status']>;
}

const REAL_RUN: RunDeps = { getIssue, claimTicket: (iid, title, opts) => claimTicket(iid, title, opts), runClaimed };

export async function runTicketWith(deps: RunDeps, iid: number, opts: RunOpts = {}): Promise<RunTicketResult> {
  const issue = await deps.getIssue(iid);
  if (!issue.ok || !issue.data) {
    log.error(`cannot read #${iid} — not claiming`, { kind: issue.kind, status: issue.status });
    // GitLab out of reach is worth asking again; a ticket that does not exist,
    // or that this token may not read, is not — asking again only spins.
    const blip = issue.kind === 'network' || issue.kind === 'server';
    return blip ? { status: 'aborted', claimed: false, retry: true } : { status: 'aborted', claimed: false };
  }

  const claimed = await deps.claimTicket(iid, issue.data.title, opts);
  if ('refused' in claimed) {
    log.warn(`#${iid} not claimed: ${claimed.refused}`);
    return { status: readJournal(iid)?.status ?? 'aborted', claimed: false };
  }
  return { status: await deps.runClaimed(iid, claimed, opts), claimed: true };
}

/** The claimed part of a run: prepare, run the session, finish. Returns the journal's final status. */
async function runClaimed(iid: number, claimed: Exclude<ClaimResult, { refused: string }>, opts: RunOpts): Promise<RunJournal['status']> {
  const { runId, resuming, existing } = claimed;

  try {
    const ticket = await fetchTicket(iid);
    if (!ticket) {
      await finish(iid, runId, { kind: 'infra', why: 'could not fetch the ticket from GitLab' });
      return ended(iid);
    }

    let lease: Lease;
    try {
      lease = await leaseFor(iid, runId, ticket.title, existing, resuming);
    } catch (err) {
      await finish(iid, runId, { kind: 'blocked', why: `worktree: ${oneLine(err)}` });
      return ended(iid);
    }

    const { branch } = lease;
    const port = appPort();
    updateJournal(iid, { status: 'running', branch, worktree: lease.worktree, port });
    // Compiles while the model plans; a failure here is a slower run, not a broken one.
    startRunApp({ iid, runId, worktree: lease.worktree, port });

    // Asked once, for mr-gate and the GitLab server's one-entry allowlist. When GitLab cannot
    // answer, mr-gate holds the MR writes to the path and the server runs without an allowlist.
    const projectId = (await resolvedProjectId()) ?? undefined;
    const out = await attemptLoop(
      { iid, runId, ticket, worktree: lease.worktree, branch, port, signal: opts.signal, resume: resuming ? lastSessionId(existing) : undefined, projectId },
      runSession,
      resuming ? existing.phases.length : 0,
    );
    await finish(iid, runId, await outcomeOf(out, branch, iid, REAL_OUTCOME, opts.signal));
  } catch (err) {
    // The conductor's own failure. Left 'claimed' under this live pid, the
    // ticket would be skipped as in flight until the conductor restarts.
    const why = `the conductor failed mid-run: ${oneLine(err)}`;
    log.error(`#${iid} ${why}`);
    await finish(iid, runId, { kind: 'blocked', why }).catch((e: Error) => log.error(`#${iid} finish failed too`, { error: e.message }));
  }
  return ended(iid);
}

/**
 * The run's status once finish() has spoken — and, for a run that ended, its
 * Drive folder brought up to date (src/lib/drivesync.ts). Once per run, here,
 * because Solo has one session per ticket: there is no earlier moment at which
 * the artifacts are settled. An aborted run is resumable and syncs when it ends.
 */
async function ended(iid: number): Promise<RunJournal['status']> {
  const status = readJournal(iid)?.status ?? 'blocked';
  if (status === 'done' || status === 'blocked') await syncDrive(iid);
  return status;
}
